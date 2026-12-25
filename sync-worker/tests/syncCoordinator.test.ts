import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createTestDb, TEST_USER_ID } from '../../api/tests/helpers/testDb'
import { SyncCoordinator } from '../src/syncCoordinator'

type Json = Record<string, unknown>

const T0 = '2026-01-01T10:00:00.000Z'
const T1 = '2026-01-01T11:00:00.000Z'
const T2 = '2026-01-01T12:00:00.000Z'
const T3 = '2026-01-01T13:00:00.000Z'

const entry = (id: string, updatedAt: string, extra: Json = {}): Json => ({
  id,
  timestamp: T0,
  duration: 30,
  type: 'practice',
  instrument: 'piano',
  pieces: [],
  techniques: [],
  goalIds: [],
  tags: [],
  notes: `notes at ${updatedAt}`,
  mood: null,
  createdAt: T0,
  updatedAt,
  ...extra,
})

const piece = (title: string, updated_at?: string): Json => ({
  id: 'nocturne-chopin',
  scoreId: 'nocturne-chopin',
  title,
  status: 'learning',
  tags: [],
  updated_at,
})

const plan = (title: string, updatedAt: string): Json => ({
  id: 'p1',
  title,
  type: 'custom',
  schedule: { kind: 'single' },
  visibility: 'private',
  status: 'active',
  createdAt: T0,
  updatedAt,
})

describe('SyncCoordinator on a real D1 database', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>
  let coordinator: SyncCoordinator

  beforeAll(async () => {
    database = await createTestDb()
  }, 30_000)
  afterAll(() => database.dispose())

  beforeEach(async () => {
    vi.stubGlobal('WebSocket', { OPEN: 1 })
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(() => {})
    }
    await database.reset()
    coordinator = new SyncCoordinator(
      { storage: {} } as unknown as DurableObjectState,
      { DB: database.db } as never
    )
  })

  /** A connected device. The WebSocket upgrade itself needs the Workers runtime. */
  const connect = (id: string) => {
    const received: Json[] = []
    const internals = coordinator as unknown as {
      clients: Map<string, unknown>
      handleMessage: (clientId: string, message: string) => Promise<void>
    }
    internals.clients.set(id, {
      websocket: {
        readyState: 1,
        send: (message: string) => received.push(JSON.parse(message)),
      },
      userId: TEST_USER_ID,
      connectedAt: new Date(),
      lastPing: new Date(),
    })
    return {
      received,
      disconnect: () => internals.clients.delete(id),
      send: (event: Json) =>
        internals.handleMessage(
          id,
          JSON.stringify({ timestamp: T0, ...event })
        ),
    }
  }
  const stored = async () => {
    const { results } = await database.db
      .prepare('SELECT * FROM sync_data ORDER BY entity_id')
      .all<{ data: string; deleted_at: string | null; seq: number }>()
    return results.map(row => ({ ...row, data: JSON.parse(row.data) }))
  }

  it('saves a new entry and passes it to the other device', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })

    const [row] = await stored()
    expect(row.data.notes).toBe(`notes at ${T1}`)
    expect(laptop.received).toMatchObject([
      { type: 'ENTRY_CREATED', entry: { id: 'e1' }, seq: row.seq },
    ])
    expect(phone.received).toMatchObject([
      { type: 'SYNC_RESPONSE', lastSeq: row.seq },
    ])
  })

  it('refuses a stale copy and answers with the newer one', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T2) })
    phone.received.length = 0
    await laptop.send({ type: 'ENTRY_UPDATED', entry: entry('e1', T1) })

    expect((await stored())[0].data.notes).toBe(`notes at ${T2}`)
    expect(phone.received).toEqual([])
    expect(laptop.received.at(-1)).toMatchObject({
      type: 'ENTRY_UPDATED',
      entry: { id: 'e1', notes: `notes at ${T2}` },
    })
  })

  it('does not restore a deleted entry from a stale copy', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })
    await phone.send({ type: 'ENTRY_DELETED', entryId: 'e1', timestamp: T2 })
    phone.received.length = 0
    await laptop.send({ type: 'ENTRY_UPDATED', entry: entry('e1', T1) })

    expect((await stored())[0].deleted_at).not.toBeNull()
    expect(phone.received).toEqual([])
    expect(laptop.received.at(-1)).toMatchObject({
      type: 'ENTRY_DELETED',
      entryId: 'e1',
    })
  })

  it('restores an entry that was edited after the deletion', async () => {
    const phone = connect('phone')
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })
    await phone.send({ type: 'ENTRY_DELETED', entryId: 'e1', timestamp: T2 })
    await phone.send({ type: 'ENTRY_UPDATED', entry: entry('e1', T3) })

    expect((await stored())[0].deleted_at).toBeNull()
  })

  it('passes on an entry that the api saved first, without writing it again', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })
    const before = await stored()
    laptop.received.length = 0
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })

    expect(await stored()).toEqual(before)
    expect(laptop.received).toMatchObject([{ type: 'ENTRY_CREATED' }])
  })

  it('keeps an entry that was edited well after the deletion', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T3) })
    phone.received.length = 0
    await laptop.send({ type: 'ENTRY_DELETED', entryId: 'e1', timestamp: T1 })

    expect((await stored())[0].deleted_at).toBeNull()
    expect(phone.received).toEqual([])
    expect(laptop.received.at(-1)).toMatchObject({
      type: 'ENTRY_UPDATED',
      entry: { id: 'e1' },
    })
  })

  it('passes on the corrected time of an edit from a fast clock', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    const future = new Date(Date.now() + 86_400_000).toISOString()
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', future) })

    const [event] = laptop.received as Array<{ entry: Json }>
    expect(event.entry.updatedAt).toBe((await stored())[0].data.updatedAt)
    expect(Date.parse(event.entry.updatedAt as string)).toBeLessThanOrEqual(
      Date.now()
    )
    expect(event.entry).not.toHaveProperty('clockFixes')
  })

  it('handles messages in the order in which they were sent', async () => {
    const phone = connect('phone')
    await Promise.all([
      phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) }),
      phone.send({ type: 'ENTRY_DELETED', entryId: 'e1', timestamp: T2 }),
    ])

    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0].deleted_at).toBe(T2)
  })

  it('saves everything that a device sent before it disconnected', async () => {
    const phone = connect('phone')
    const sent = ['e1', 'e2', 'e3'].map(id =>
      phone.send({ type: 'ENTRY_CREATED', entry: entry(id, T1) })
    )
    phone.disconnect()
    await Promise.all(sent)

    expect(await stored()).toHaveLength(3)
  })

  it('lets a removed piece be added again, but not from an older copy', async () => {
    const phone = connect('phone')
    await phone.send({ type: 'PIECE_ADDED', piece: piece('first', T1) })
    await phone.send({
      type: 'PIECE_REMOVED',
      scoreId: 'nocturne-chopin',
      timestamp: T2,
    })
    await phone.send({ type: 'PIECE_UPDATED', piece: piece('old', T1) })
    expect((await stored())[0].deleted_at).not.toBeNull()

    // Without an edit time, the time of the event counts
    await phone.send({
      type: 'PIECE_ADDED',
      piece: piece('again'),
      timestamp: T3,
    })
    const [row] = await stored()
    expect(row.deleted_at).toBeNull()
    expect(row.data.title).toBe('again')
  })

  it('refuses a stale plan', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'PLAN_CREATED', plan: plan('new', T2) })
    phone.received.length = 0
    await laptop.send({ type: 'PLAN_UPDATED', plan: plan('old', T1) })

    expect((await stored())[0].data.title).toBe('new')
    expect(phone.received).toEqual([])
  })

  it('passes on new occurrences of a plan that has a newer edit', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'PLAN_CREATED', plan: plan('new', T2) })
    phone.received.length = 0
    await laptop.send({
      type: 'PLAN_UPDATED',
      plan: plan('old', T1),
      occurrences: [
        { id: 'o1', planId: 'p1', status: 'scheduled', updatedAt: T1 },
      ],
    })

    const [event] = phone.received
    expect(event).toMatchObject({ occurrences: [{ id: 'o1' }] })
    expect(event).not.toHaveProperty('plan')
  })

  it('keeps the newest edit when two arrive at the same moment', async () => {
    const [phone, laptop] = [connect('phone'), connect('laptop')]
    await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T0) })
    await Promise.all([
      phone.send({ type: 'ENTRY_UPDATED', entry: entry('e1', T3) }),
      laptop.send({ type: 'ENTRY_UPDATED', entry: entry('e1', T2) }),
      phone.send({ type: 'ENTRY_UPDATED', entry: entry('e1', T1) }),
    ])

    expect((await stored())[0].data.notes).toBe(`notes at ${T3}`)
  })

  describe('catching up', () => {
    const sync = async (lastSeq?: number) => {
      const tablet = connect('tablet')
      await tablet.send({ type: 'SYNC_REQUEST', lastSeq })
      return tablet.received
    }

    it('has a device ask again for what was saved during a catch-up', async () => {
      const phone = connect('phone')
      const internals = coordinator as unknown as {
        streamSyncData: (options: { entityType: string }) => Promise<unknown>
      }
      const stream = internals.streamSyncData.bind(coordinator)
      vi.spyOn(internals, 'streamSyncData').mockImplementation(
        async options => {
          const result = await stream(options)
          if (options.entityType === 'logbook_entry') {
            await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })
            await phone.send({
              type: 'PIECE_ADDED',
              piece: piece('Nocturne', T1),
            })
          }
          return result
        }
      )

      const { lastSeq } = (await sync()).at(-1) as { lastSeq: number }
      expect(lastSeq).toBeLessThan((await stored())[0].seq)
    })

    it('sends entries, deletions and pieces, whatever order they were saved in', async () => {
      const phone = connect('phone')
      await phone.send({ type: 'PIECE_ADDED', piece: piece('Nocturne', T1) })
      await phone.send({ type: 'ENTRY_CREATED', entry: entry('e1', T1) })
      await phone.send({ type: 'ENTRY_CREATED', entry: entry('e2', T1) })
      await phone.send({ type: 'ENTRY_DELETED', entryId: 'e2', timestamp: T2 })

      const received = await sync()
      expect(received).toContainEqual(
        expect.objectContaining({ type: 'ENTRY_DELETED', entryId: 'e2' })
      )
      expect(received).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'BULK_SYNC',
            entries: [expect.objectContaining({ id: 'e1' })],
          }),
          expect.objectContaining({
            type: 'REPERTOIRE_BULK_SYNC',
            pieces: [expect.objectContaining({ title: 'Nocturne' })],
          }),
        ])
      )
    })

    it('sends entries without an instrument, such as status changes', async () => {
      const phone = connect('phone')
      const change = entry('e1', T1, { type: 'status_change' })
      delete change.instrument
      await phone.send({ type: 'ENTRY_CREATED', entry: change })

      expect(await sync()).toContainEqual(
        expect.objectContaining({
          type: 'BULK_SYNC',
          entries: [expect.objectContaining({ id: 'e1' })],
        })
      )
    })

    it('sends entries that the api stored with empty fields', async () => {
      const data = entry('e1', T1, {
        instrument: null,
        scoreId: null,
        scoreTitle: null,
        scoreComposer: null,
        autoTracked: null,
        pieces: [{ id: null, title: 'Nocturne', composer: null }],
      })
      await database.db
        .prepare(
          `INSERT INTO sync_data (id, user_id, entity_type, entity_id, data, checksum, seq)
           VALUES ('r1', ?, 'logbook_entry', 'e1', ?, 'x', 1)`
        )
        .bind(TEST_USER_ID, JSON.stringify(data))
        .run()

      expect(await sync()).toContainEqual(
        expect.objectContaining({
          type: 'BULK_SYNC',
          entries: [expect.objectContaining({ id: 'e1' })],
        })
      )
    })
  })
})
