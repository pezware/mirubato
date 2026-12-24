import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Hono } from 'hono'
import { syncHandler } from './sync'
import type { PlanningBroadcastEvent } from '../../services/syncWorkerBroadcaster'
import type { Env } from '../../index'
import type { Variables } from '../middleware'
import type { D1Database } from '@cloudflare/workers-types'

// Mock database instance
const mockDbInstance = {
  getSyncData: vi.fn(),
  getSyncMetadata: vi.fn(),
  getLastSeq: vi.fn(),
  updateSyncMetadata: vi.fn(),
}

const { mockBroadcastPlanningEvents, mockSaveSyncRecords } = vi.hoisted(() => ({
  mockBroadcastPlanningEvents: vi.fn(),
  mockSaveSyncRecords: vi.fn(),
}))

// Mock dependencies (use function keyword for Vitest 4.0 constructor mocks)
vi.mock('../../utils/database', () => ({
  DatabaseHelpers: vi.fn(function () {
    return mockDbInstance
  }),
  generateId: vi.fn(() => 'test-id-123'),
}))

// The rules for saving are tested on a real database in syncSafety.test.ts
vi.mock('../../utils/syncStore', () => ({
  saveSyncRecords: mockSaveSyncRecords,
}))

vi.mock('../../services/syncWorkerBroadcaster', () => ({
  broadcastPlanningEvents: mockBroadcastPlanningEvents,
}))

vi.mock('../middleware', () => ({
  authMiddleware: (c: unknown, next: () => Promise<void>) => {
    const context = c as { set: (key: string, value: unknown) => void }
    context.set('userId', 'test-user-123')
    return next()
  },
  validateBody:
    (_schema: unknown) => async (c: unknown, next: () => Promise<void>) => {
      try {
        const context = c as {
          req: { json: () => Promise<unknown> }
          set: (key: string, value: unknown) => void
          json: (body: unknown, status?: number) => Response
        }
        const body = await context.req.json()
        context.set('validatedBody', body)
        return next()
      } catch {
        return (
          c as { json: (body: unknown, status?: number) => Response }
        ).json({ error: 'Invalid body' }, 400)
      }
    },
}))

describe('Sync Handlers', () => {
  let app: Hono<{ Bindings: Env; Variables: Variables }>

  beforeEach(() => {
    vi.clearAllMocks()
    app = new Hono<{ Bindings: Env; Variables: Variables }>()
    app.route('/api/sync', syncHandler)
  })

  afterEach(() => {
    // Clear all mocks and reset mock implementations
    vi.clearAllMocks()
    mockDbInstance.getSyncData.mockReset()
    mockDbInstance.getSyncMetadata.mockReset()
    mockDbInstance.getLastSeq.mockReset()
    mockSaveSyncRecords.mockReset()
    mockDbInstance.updateSyncMetadata.mockReset()

    // Clear app instance
    app = null as unknown as Hono<{ Bindings: Env; Variables: Variables }>
  })

  describe('POST /api/sync/pull', () => {
    it('should return user sync data successfully', async () => {
      // Mock sync data response
      mockDbInstance.getSyncData.mockResolvedValue({
        results: [
          {
            entity_type: 'logbook_entry',
            entity_id: 'entry-1',
            data: JSON.stringify({
              id: 'entry-1',
              type: 'practice',
              duration: 30,
            }),
          },
          {
            entity_type: 'goal',
            entity_id: 'goal-1',
            data: JSON.stringify({
              id: 'goal-1',
              title: 'Test Goal',
            }),
          },
        ],
      })

      mockDbInstance.getSyncMetadata.mockResolvedValue({
        last_sync_token: 'existing-token',
      })

      const req = new Request('http://localhost/api/sync/pull', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)

      const data = (await res.json()) as Record<string, unknown>
      expect(data).toHaveProperty('entries')
      expect(data).toHaveProperty('goals')
      expect(data).toHaveProperty('syncToken')
      expect(data).toHaveProperty('timestamp')
      expect(data.entries).toHaveLength(1)
      expect(data.goals).toHaveLength(1)
    })

    it('should handle empty sync data', async () => {
      mockDbInstance.getSyncData.mockResolvedValue({ results: [] })
      mockDbInstance.getSyncMetadata.mockResolvedValue(null)

      const req = new Request('http://localhost/api/sync/pull', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)

      const data = (await res.json()) as Record<string, unknown>
      expect(data.entries).toHaveLength(0)
      expect(data.goals).toHaveLength(0)
      expect(data.syncToken).toBeTruthy()
    })
  })

  describe('POST /api/sync/push', () => {
    it('should successfully push entries', async () => {
      mockSaveSyncRecords.mockResolvedValue([{ action: 'created', seq: 1 }])
      mockDbInstance.updateSyncMetadata.mockResolvedValue(undefined)

      const testEntry = {
        id: 'entry_1750717972797_0suwq20o8',
        timestamp: '2025-06-23T22:32:52.797Z',
        duration: 30,
        type: 'practice',
        instrument: 'piano',
        pieces: [],
        techniques: [],
        goalIds: [],
        notes: '',
        tags: [],
        metadata: { source: 'manual' },
        createdAt: '2025-06-23T22:32:52.797Z',
        updatedAt: '2025-06-23T22:32:52.797Z',
      }

      const req = new Request('http://localhost/api/sync/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          changes: {
            entries: [testEntry],
          },
        }),
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)

      const data = (await res.json()) as Record<string, unknown>
      expect(data.success).toBe(true)
      expect(data.syncToken).toBeTruthy()
      expect(data.conflicts).toEqual([])

      // Fields are transformed and normalized before they are saved
      expect(mockSaveSyncRecords).toHaveBeenCalledWith(
        expect.anything(),
        'test-user-123',
        [
          {
            entityType: 'logbook_entry',
            entityId: testEntry.id,
            data: expect.objectContaining({
              goal_ids: [],
              user_id: 'test-user-123',
              instrument: 'piano',
              createdAt: testEntry.createdAt,
              updatedAt: testEntry.updatedAt,
              created_at: testEntry.createdAt,
              updated_at: testEntry.updatedAt,
            }),
          },
        ],
        undefined
      )
    })

    it('should handle multiple entries and goals', async () => {
      mockSaveSyncRecords.mockResolvedValue([
        { action: 'created', seq: 1 },
        { action: 'created', seq: 2 },
        { action: 'created', seq: 3 },
      ])
      mockDbInstance.updateSyncMetadata.mockResolvedValue(undefined)

      const testGoal = {
        id: 'goal-123',
        title: 'Practice 30 minutes daily',
        progress: 50,
      }

      const req = new Request('http://localhost/api/sync/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          changes: {
            entries: [{ id: 'entry-1' }, { id: 'entry-2' }],
            goals: [testGoal],
          },
        }),
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)
      // One call saves everything
      expect(mockSaveSyncRecords).toHaveBeenCalledOnce()
      expect(mockSaveSyncRecords.mock.calls[0][2]).toHaveLength(3)
      expect(mockDbInstance.updateSyncMetadata).toHaveBeenCalledOnce()
    })

    it('should include plan identifiers when broadcasting planning occurrences', async () => {
      mockSaveSyncRecords.mockResolvedValue([
        { action: 'created', seq: 41 },
        { action: 'created', seq: 42 },
      ])

      mockDbInstance.updateSyncMetadata.mockResolvedValue(undefined)

      const req = new Request('http://localhost/api/sync/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          changes: {
            practicePlans: [
              {
                id: 'plan-123',
                title: 'Morning warmup',
                type: 'custom',
                visibility: 'private',
                status: 'active',
                schedule: {
                  kind: 'single',
                  metadata: {},
                  target: '2024-01-01T08:00:00.000Z',
                },
                focusAreas: [],
                techniques: [],
                pieceRefs: [],
                tags: [],
                metadata: {},
                createdAt: '2024-01-01T00:00:00.000Z',
                updatedAt: '2024-01-01T00:00:00.000Z',
              },
            ],
            planOccurrences: [
              {
                id: 'occurrence-456',
                plan_id: 'plan-123',
                status: 'completed',
                reflectionPrompts: [],
                segments: [],
                targets: {},
                checkIn: {},
                createdAt: '2024-01-01T08:00:00.000Z',
                updatedAt: '2024-01-01T09:00:00.000Z',
              },
            ],
          },
        }),
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)
      expect(mockBroadcastPlanningEvents).toHaveBeenCalledOnce()

      const [, , events] = mockBroadcastPlanningEvents.mock.calls[0] as [
        unknown,
        unknown,
        PlanningBroadcastEvent[],
      ]
      const planEvent = events.find(
        (evt): evt is PlanningBroadcastEvent & { type: 'PLAN_CREATED' } =>
          evt.type === 'PLAN_CREATED'
      )
      expect(planEvent).toBeDefined()
      if (!planEvent) {
        throw new Error('Expected PLAN_CREATED event to be present')
      }
      expect(planEvent).toMatchObject({
        type: 'PLAN_CREATED',
        plan: expect.objectContaining({ id: 'plan-123' }),
        seq: 42,
      })
      expect(planEvent.occurrences).toEqual([
        expect.objectContaining({
          id: 'occurrence-456',
          planId: 'plan-123',
          plan_id: 'plan-123',
        }),
      ])

      const completionEvent = events.find(
        (
          evt
        ): evt is PlanningBroadcastEvent & {
          type: 'PLAN_OCCURRENCE_COMPLETED'
        } => evt.type === 'PLAN_OCCURRENCE_COMPLETED'
      )
      expect(completionEvent).toBeDefined()
      if (!completionEvent) {
        throw new Error(
          'Expected PLAN_OCCURRENCE_COMPLETED event to be present'
        )
      }
      expect(completionEvent).toMatchObject({
        type: 'PLAN_OCCURRENCE_COMPLETED',
        occurrence: expect.objectContaining({
          id: 'occurrence-456',
          planId: 'plan-123',
          plan_id: 'plan-123',
        }),
        seq: 42,
      })
    })

    it('should accept both goalIds and goal_ids field names', async () => {
      mockSaveSyncRecords.mockResolvedValue([{ action: 'created', seq: 1 }])
      mockDbInstance.updateSyncMetadata.mockResolvedValue(undefined)

      const testEntry = {
        id: 'entry-test',
        timestamp: 1724115660000, // Also test number timestamp
        duration: 45,
        type: 'practice',
        instrument: 'guitar',
        pieces: [],
        techniques: [],
        goal_ids: ['goal-1', 'goal-2'], // Using snake_case
        notes: 'Test with goal_ids',
        tags: [],
        metadata: { source: 'manual' },
        created_at: 1724115660000,
        updated_at: 1724115660000,
      }

      const req = new Request('http://localhost/api/sync/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          changes: {
            entries: [testEntry],
          },
        }),
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)
      const data = (await res.json()) as Record<string, unknown>
      expect(data.success).toBe(true)

      // Verify it processes correctly
      expect(mockSaveSyncRecords.mock.calls[0][2]).toEqual([
        {
          entityType: 'logbook_entry',
          entityId: testEntry.id,
          data: expect.objectContaining({
            goal_ids: ['goal-1', 'goal-2'],
            user_id: 'test-user-123',
          }),
        },
      ])
    })

    it('should fail the push on a database error, so that it is sent again', async () => {
      mockSaveSyncRecords.mockRejectedValue(new Error('Database error'))

      const req = new Request('http://localhost/api/sync/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          changes: {
            entries: [{ id: 'entry-1' }],
          },
        }),
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
        ENVIRONMENT: 'development',
      } as Env)

      expect(res.status).toBe(500)
      expect(await res.json()).toMatchObject({
        success: false,
        error: 'Database error',
      })
    })
  })

  describe('POST /api/sync/batch', () => {
    it('should handle batch sync operations', async () => {
      mockDbInstance.getSyncData.mockResolvedValue({
        results: [
          {
            entity_type: 'logbook_entry',
            entity_id: 'entry-1',
            data: '{"id":"entry-1"}',
            checksum: 'checksum-1',
            version: 1,
          },
        ],
      })
      mockSaveSyncRecords.mockResolvedValue([{ action: 'created', seq: 2 }])
      mockDbInstance.updateSyncMetadata.mockResolvedValue(undefined)

      const req = new Request('http://localhost/api/sync/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          entities: [
            {
              type: 'logbook_entry',
              id: 'entry-2',
              data: { id: 'entry-2' },
              checksum: 'checksum-2',
              version: 1,
            },
          ],
        }),
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)

      const data = (await res.json()) as Record<string, unknown>
      expect(data.uploaded).toBe(1)
      expect(data.downloaded).toBe(1)
      expect(data.conflicts).toEqual([])
      expect(data.newSyncToken).toBeTruthy()
    })
  })

  describe('GET /api/sync/status', () => {
    it('should return sync status', async () => {
      mockDbInstance.getSyncMetadata.mockResolvedValue({
        last_sync_time: '2025-06-23T22:32:52.797Z',
        last_sync_token: 'token-123',
        device_count: 2,
      })
      mockDbInstance.getSyncData.mockResolvedValue({
        results: new Array(5),
      })

      const req = new Request('http://localhost/api/sync/status', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer test-token',
        },
      })

      const res = await app.fetch(req, {
        DB: { prepare: vi.fn() } as unknown as D1Database,
      } as Env)

      expect(res.status).toBe(200)

      const data = (await res.json()) as Record<string, unknown>
      expect(data.lastSyncTime).toBe('2025-06-23T22:32:52.797Z')
      expect(data.syncToken).toBe('token-123')
      expect(data.deviceCount).toBe(2)
      expect(data.entityCount).toBe(5)
    })
  })
})
