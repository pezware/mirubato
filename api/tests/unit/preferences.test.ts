import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { MiddlewareHandler } from 'hono'
import { createTestDb, TEST_USER_ID } from '../helpers/testDb'

vi.mock('../../src/api/middleware', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/api/middleware')>()),
  authMiddleware: (async (c, next) => {
    c.set('userId', 'user-1')
    await next()
  }) as MiddlewareHandler,
}))

const { app } = await import('../../src/index')
const { saveSyncRecords } = await import('../../src/utils/syncStore')

describe('requests with the real database', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>

  beforeAll(async () => {
    database = await createTestDb()
  }, 30_000)
  afterAll(() => database.dispose())
  beforeEach(() => database.reset())

  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(
      path,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { DB: database.db } as never
    )
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    }
  }

  describe('preferences', () => {
    const preset = {
      id: 'p1',
      name: 'Slow',
      bpm: 60,
      beatsPerMeasure: 4,
      beatValue: 4,
      volume: 70,
      selectedPattern: 'basic',
      createdAt: '2026-01-01T10:00:00.000Z',
      lastModified: '2026-01-01T10:00:00.000Z',
    }
    const put = (body: unknown) => send('PUT', '/api/user/preferences', body)
    const get = async () => (await send('GET', '/api/user/preferences')).body

    it('stores metronome presets and removes deleted ones', async () => {
      const metronomePresets = { p1: preset, p2: { ...preset, id: 'p2' } }
      expect((await put({ metronomePresets })).status).toBe(200)
      expect(await get()).toMatchObject({ metronomePresets })

      await put({ metronomePresets: { p1: preset } })
      expect((await get()).metronomePresets).toEqual({ p1: preset })
    })

    it('changes only what a request brings', async () => {
      // As saved before edit times were added
      await saveSyncRecords(database.db, TEST_USER_ID, [
        {
          entityType: 'user_preferences',
          entityId: TEST_USER_ID,
          data: { theme: 'dark' },
        },
      ])
      await put({ metronomePresets: { p1: preset } })
      await put({ primaryInstrument: 'cello' })

      expect(await get()).toMatchObject({
        theme: 'dark',
        primaryInstrument: 'cello',
        metronomePresets: { p1: preset },
      })
    })
  })

  describe('the time of an adopted template', () => {
    const adopt = async (timeZone?: string) => {
      const now = '2026-01-01T10:00:00.000Z'
      await saveSyncRecords(database.db, TEST_USER_ID, [
        {
          entityType: 'plan_template',
          entityId: 'template',
          data: {
            id: 'template',
            authorId: TEST_USER_ID,
            title: 'Evening',
            type: 'custom',
            schedule: {
              kind: 'single',
              durationMinutes: 20,
              startDate: '2026-01-10',
              timeOfDay: '18:30',
            },
            visibility: 'private',
            publishedAt: now,
            createdAt: now,
            updatedAt: now,
          },
        },
      ])
      const { status, body } = await send('POST', '/api/templates/adopt', {
        templateId: 'template',
        timeZone,
      })
      expect(status).toBe(200)
      return (body.occurrences as Record<string, unknown>[])[0]
    }

    it("is on the person's own clock", async () => {
      expect(await adopt('Asia/Taipei')).toMatchObject({
        scheduledStart: '2026-01-10T10:30:00.000Z',
        scheduledEnd: '2026-01-10T10:50:00.000Z',
      })
    })

    it.each([undefined, 'Nowhere/Town'])(
      'is in UTC for the time zone %s',
      async timeZone => {
        expect(await adopt(timeZone)).toMatchObject({
          scheduledStart: '2026-01-10T18:30:00.000Z',
        })
      }
    )
  })
})
