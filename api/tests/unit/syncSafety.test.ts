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
import { countStatements, createTestDb, TEST_USER_ID } from '../helpers/testDb'

vi.mock('../../src/api/middleware', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/api/middleware')>()),
  authMiddleware: (async (c, next) => {
    c.set('userId', TEST_USER_ID)
    c.set('user', { id: TEST_USER_ID, email: 'one@example.com' })
    await next()
  }) as MiddlewareHandler,
}))

import { syncHandler } from '../../src/api/handlers/sync'
import { piecesHandler } from '../../src/api/handlers/pieces'
import { saveSyncRecords } from '../../src/utils/syncStore'
import { repertoireHandler } from '../../src/api/handlers/repertoire'

type Json = Record<string, unknown>
interface Row {
  entity_id: string
  data: string
  version: number
  seq: number
  deleted_at: string | null
}
interface PushResponse {
  success: boolean
  conflicts: unknown[]
  rejected: Array<{ entityId: string; entityType: string; reason: string }>
}

const T0 = '2026-01-01T10:00:00.000Z'
const T1 = '2026-01-01T11:00:00.000Z'
const T2 = '2026-01-01T12:00:00.000Z'
const T3 = '2026-01-01T13:00:00.000Z'

// What frontendv2's sanitizeEntryForSync sends
const entry = (id: string, updatedAt: string, extra: Json = {}): Json => ({
  id,
  timestamp: T0,
  duration: 30,
  type: 'practice',
  instrument: 'piano',
  pieces: [
    {
      id: 'nocturne-chopin',
      title: 'Nocturne',
      composer: null,
      measures: '1-16',
      tempo: 72,
    },
  ],
  techniques: [],
  goalIds: ['goal-1'],
  tags: [],
  notes: `notes at ${updatedAt}`,
  mood: null,
  metadata: { source: 'manual' },
  createdAt: T0,
  updatedAt,
  ...extra,
})

describe('sync safety on a real D1 database', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>

  beforeAll(async () => {
    database = await createTestDb()
  }, 30_000)
  afterAll(() => database.dispose())
  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await database.reset()
  })

  const request = async <T>(
    handler: typeof syncHandler,
    path: string,
    body: unknown,
    { method = 'POST', db = database.db } = {}
  ): Promise<T> => {
    const response = await handler.request(
      path,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      { DB: db, ENVIRONMENT: 'test' }
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as T
  }
  const push = (changes: Json, db = database.db) =>
    request<PushResponse>(syncHandler, '/push', { changes }, { db })
  const pull = () =>
    request<{ entries: Json[]; practicePlans: Json[] }>(
      syncHandler,
      '/pull',
      {}
    )
  const rows = async () =>
    (
      await database.db
        .prepare('SELECT * FROM sync_data ORDER BY entity_id')
        .all<Row>()
    ).results

  describe('newer copies win', () => {
    it('keeps a newer edit when a stale copy arrives later', async () => {
      await push({ entries: [entry('e1', T2)] })
      const result = await push({ entries: [entry('e1', T1)] })

      expect((await pull()).entries[0].notes).toBe(`notes at ${T2}`)
      expect(result.success).toBe(true)
      expect(result.rejected).toEqual([
        { entityId: 'e1', entityType: 'logbook_entry', reason: 'stale' },
      ])
    })

    it('accepts a newer edit', async () => {
      await push({ entries: [entry('e1', T1)] })
      const result = await push({ entries: [entry('e1', T2)] })

      expect((await pull()).entries[0].notes).toBe(`notes at ${T2}`)
      expect(result.rejected).toEqual([])
    })

    it('compares moments, not text, when time zones differ', async () => {
      await push({
        entries: [entry('e1', T1)],
        practicePlans: [{ id: 'p1', title: 'old', updatedAt: T2 }],
      })
      // 13:30+02:00 is 11:30Z, which is before T2 although it sorts after it
      await push({
        practicePlans: [
          { id: 'p1', title: 'stale', updatedAt: '2026-01-01T13:30:00+02:00' },
        ],
      })

      expect((await pull()).practicePlans[0].title).toBe('old')
    })

    it('applies the same rule to plans, occurrences, templates and goals', async () => {
      const changes = (title: string, updatedAt: string) => ({
        practicePlans: [{ id: 'x', title, updatedAt }],
        planOccurrences: [{ id: 'x', planId: 'p', notes: title, updatedAt }],
        planTemplates: [{ id: 'x', title, updatedAt }],
        goals: [{ id: 'x', title, updatedAt, status: 'paused' }],
      })
      await push(changes('new', T2))
      const result = await push(changes('stale', T1))

      expect(result.rejected).toHaveLength(4)
      for (const row of await rows()) {
        const data = JSON.parse(row.data)
        expect(data.title ?? data.notes).toBe('new')
      }
    })

    it('resolves two copies of one entry within a single push', async () => {
      await push({ entries: [entry('e1', T2), entry('e1', T1)] })

      expect(await rows()).toHaveLength(1)
      expect((await pull()).entries[0].notes).toBe(`notes at ${T2}`)
    })
  })

  describe('deletions', () => {
    const remove = (id: string, deletedAt: string) =>
      push({ entries: [{ id, deletedAt }] })

    it('does not restore a deleted entry from a stale copy', async () => {
      await push({ entries: [entry('e1', T1)] })
      await remove('e1', T2)
      const result = await push({ entries: [entry('e1', T1)] })

      expect((await pull()).entries).toEqual([])
      expect(result.rejected).toEqual([
        { entityId: 'e1', entityType: 'logbook_entry', reason: 'deleted' },
      ])
    })

    it('restores an entry that was edited after the deletion', async () => {
      await push({ entries: [entry('e1', T1)] })
      await remove('e1', T2)
      await push({ entries: [entry('e1', T3)] })

      expect((await pull()).entries).toHaveLength(1)
    })

    it('holds when the clock of the deleting device is a little slow', async () => {
      await push({ entries: [entry('e1', T2)] })
      await remove('e1', '2026-01-01T11:58:00.000Z')
      await push({ entries: [entry('e1', T2)] })

      expect((await pull()).entries).toEqual([])
    })

    it('does not delete an entry that was edited well after the deletion', async () => {
      await push({ entries: [entry('e1', T3)] })
      const result = await remove('e1', T1)

      expect((await pull()).entries).toHaveLength(1)
      expect(result.rejected).toEqual([
        { entityId: 'e1', entityType: 'logbook_entry', reason: 'stale' },
      ])
    })

    it('reads the date format of deletions made by the sync service', async () => {
      await push({ entries: [entry('e1', T1)] })
      await database.db
        .prepare('UPDATE sync_data SET deleted_at = ?')
        .bind('2026-01-01 12:00:00')
        .run()

      await push({ entries: [entry('e1', '2026-01-01T11:59:59.000Z')] })
      expect((await pull()).entries).toEqual([])

      await push({ entries: [entry('e1', '2026-01-01T12:00:01.000Z')] })
      expect((await pull()).entries).toHaveLength(1)
    })

    it('gives a deletion a new sequence number, so other devices hear of it', async () => {
      await push({ entries: [entry('e1', T1), entry('e2', T1)] })
      const before = Math.max(...(await rows()).map(row => row.seq))
      await remove('e1', T2)

      const [deleted] = await rows()
      expect(deleted.deleted_at).toBe(T2)
      expect(deleted.seq).toBeGreaterThan(before)
    })

    it('ignores a repeated deletion', async () => {
      await push({ entries: [entry('e1', T1)] })
      await remove('e1', T2)
      const [before] = await rows()
      await remove('e1', T3)

      expect(await rows()).toEqual([before])
    })
  })

  it('lets others edit an entry from a device whose clock runs ahead', async () => {
    const fast = entry('e1', new Date(Date.now() + 86_400_000).toISOString())
    const now = () => new Date().toISOString()
    await push({ entries: [fast] })
    await push({ entries: [entry('e1', now(), { notes: 'correct clock' })] })
    // The device sends its own copy again
    await push({ entries: [fast] })
    expect((await pull()).entries[0].notes).toBe('correct clock')

    await push({ entries: [{ id: 'e1', deletedAt: now() }] })
    await push({ entries: [fast] })
    expect((await pull()).entries).toEqual([])
  })

  describe('content', () => {
    it('accepts entries without an instrument, such as status changes', async () => {
      const change = entry('e1', T1, { type: 'status_change' })
      delete change.instrument
      await push({
        entries: [change, { ...change, id: 'e2', instrument: null }],
      })
      expect((await pull()).entries).toHaveLength(2)
    })

    it('does not refuse a whole push for one bad optional field', async () => {
      await push({
        entries: [
          entry('e1', T1, { scoreId: 5, autoTracked: 'yes' }),
          entry('e2', T1),
        ],
      })
      expect((await pull()).entries).toHaveLength(2)
    })

    it('stores every field the app sends', async () => {
      const sent = entry('e1', T1, {
        scoreId: 'score_abc',
        scoreTitle: 'Nocturne',
        scoreComposer: 'Chopin',
        autoTracked: true,
      })
      await push({ entries: [sent] })

      const [stored] = (await pull()).entries
      expect(stored).toMatchObject({
        pieces: sent.pieces as unknown[],
        goalIds: ['goal-1'],
        scoreId: 'score_abc',
        scoreTitle: 'Nocturne',
        scoreComposer: 'Chopin',
        autoTracked: true,
      })
    })

    it('accepts its own stored copy of a piece without an id', async () => {
      const pieces = [{ title: '' }]
      await push({ entries: [entry('e1', T1, { pieces })] })
      const [pulled] = (await pull()).entries
      await push({ entries: [entry('e1', T2, { pieces: pulled.pieces })] })
      expect((await pull()).entries[0].notes).toBe(`notes at ${T2}`)
    })

    it('completes a copy that an earlier version stored without some fields', async () => {
      await push({ entries: [entry('e1', T1)] })
      const [row] = await rows()
      const stripped = JSON.parse(row.data)
      stripped.pieces = [{ id: 'nocturne-chopin', title: 'Nocturne' }]
      await database.db
        .prepare('UPDATE sync_data SET data = ?')
        .bind(JSON.stringify(stripped))
        .run()

      await push({ entries: [entry('e1', T1, { scoreId: 'score_abc' })] })

      const [stored] = (await pull()).entries
      expect(stored.scoreId).toBe('score_abc')
      expect(stored.pieces).toMatchObject([{ measures: '1-16', tempo: 72 }])
    })
  })

  it('stores fields without a value as null', async () => {
    const data = { ...entry('e1', T1), notes: undefined, mood: undefined }
    await saveSyncRecords(database.db, TEST_USER_ID, [
      { entityType: 'logbook_entry', entityId: 'e1', data },
    ])

    const [row] = await rows()
    expect(JSON.parse(row.data)).toMatchObject({ notes: null, mood: null })
  })

  describe('work per push', () => {
    const logbook = Array.from({ length: 500 }, (_, i) => entry(`e${i}`, T1))

    it('writes nothing when nothing changed', async () => {
      await push({ entries: logbook })
      const before = await rows()
      const { db, counter } = countStatements(database.db)
      await push({ entries: logbook }, db)

      expect(await rows()).toEqual(before)
      expect(counter.count).toBeLessThan(10)
    })

    it('writes only the entry that changed', async () => {
      await push({ entries: logbook })
      const before = new Map((await rows()).map(r => [r.entity_id, r.seq]))
      const { db, counter } = countStatements(database.db)
      await push({ entries: [entry('e7', T2), ...logbook.slice(8)] }, db)

      const changed = (await rows()).filter(
        row => before.get(row.entity_id) !== row.seq
      )
      expect(changed.map(row => row.entity_id)).toEqual(['e7'])
      expect(counter.count).toBeLessThan(10)
    })

    it('stores a first upload of 500 entries in a few statements', async () => {
      const { db, counter } = countStatements(database.db)
      await push({ entries: logbook }, db)

      const stored = await rows()
      expect(stored).toHaveLength(500)
      expect(new Set(stored.map(row => row.seq)).size).toBe(500)
      expect(counter.count).toBeLessThan(30)
    })
  })

  it('does not lose an edit when two devices push at the same moment', async () => {
    await push({ entries: [entry('e1', T0)] })
    await Promise.all([
      push({ entries: [entry('e1', T1), entry('a', T1)] }),
      push({ entries: [entry('e1', T3), entry('b', T1)] }),
      push({ entries: [entry('e1', T2), entry('c', T1)] }),
    ])

    const { entries } = await pull()
    expect(entries.map(e => e.id).sort()).toEqual(['a', 'b', 'c', 'e1'])
    expect(entries.find(e => e.id === 'e1')?.notes).toBe(`notes at ${T3}`)
  })

  it('lists pieces with the practice of entries that still exist', async () => {
    const played = (id: string, scoreId: string, extra: Json = {}) =>
      entry(id, T1, { scoreId, ...extra })
    await push({
      entries: [
        played('e1', 'nocturne-chopin'),
        played('e2', 'nocturne-chopin', { duration: 15, timestamp: T2 }),
        played('e3', 'nocturne-chopin'),
        played('e4', 'nocturne-chopin', { type: 'status_change' }),
        played('e5', 'gigue-bach'),
      ],
    })
    await push({ entries: [{ id: 'e3', deletedAt: T2 }] })
    await database.db.batch(
      ['nocturne-chopin', 'etude-czerny'].map((scoreId, index) =>
        database.db
          .prepare(
            `INSERT INTO user_repertoire (id, user_id, score_id, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?)`
          )
          .bind(`r${index}`, TEST_USER_ID, scoreId, index)
      )
    )

    const response = await repertoireHandler.request(
      '/',
      {},
      { DB: database.db, ENVIRONMENT: 'test' }
    )
    const { items } = (await response.json()) as { items: Json[] }
    expect(items).toMatchObject([
      { scoreId: 'etude-czerny', practiceCount: 0, totalPracticeTime: 0 },
      {
        scoreId: 'nocturne-chopin',
        practiceCount: 2,
        totalPracticeTime: 45,
        lastPracticed: Date.parse(T2),
      },
    ])
  })

  describe('edits made on the server', () => {
    it('renames a piece, and a stale copy does not undo it', async () => {
      await push({ entries: [entry('e1', T1)] })
      const result = await request<{ updatedCount: number }>(
        piecesHandler as unknown as typeof syncHandler,
        '/update-name',
        { oldPiece: { title: 'Nocturne' }, newPiece: { title: 'Ballade' } },
        { method: 'PUT' }
      )
      expect(result.updatedCount).toBe(1)

      await push({ entries: [entry('e1', T1)] })
      expect((await pull()).entries[0].pieces).toMatchObject([
        { title: 'Ballade' },
      ])
    })

    it('unlinks a piece from its entries, and a stale copy does not undo it', async () => {
      const linked = entry('e1', T1, {
        scoreId: 'nocturne-chopin',
        scoreTitle: 'Nocturne',
      })
      await push({ entries: [linked] })
      await database.db
        .prepare(
          `INSERT INTO user_repertoire (id, user_id, score_id, created_at, updated_at)
           VALUES ('r1', ?, 'nocturne-chopin', 0, 0)`
        )
        .bind(TEST_USER_ID)
        .run()

      await request(
        repertoireHandler as unknown as typeof syncHandler,
        '/nocturne-chopin/dissociate',
        undefined,
        { method: 'DELETE' }
      )
      await push({ entries: [linked] })

      const [stored] = (await pull()).entries
      expect(stored.scoreId).toBeUndefined()
      expect(stored.scoreTitle).toBe('Nocturne')
    })

    /** Runs `change` after the handler read the entries, before it saves. */
    const interleave = (change: () => Promise<unknown>) => {
      let done = false
      return new Proxy(database.db, {
        get(target, property) {
          if (property === 'batch') {
            return async (statements: Parameters<typeof target.batch>[0]) => {
              if (!done) {
                done = true
                await change()
              }
              return target.batch(statements)
            }
          }
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    const rename = (db = database.db) =>
      request<{ updatedCount: number }>(
        piecesHandler as unknown as typeof syncHandler,
        '/update-name',
        { oldPiece: { title: 'Nocturne' }, newPiece: { title: 'Ballade' } },
        { method: 'PUT', db }
      )

    it('renames the newer copy if an edit arrives during a rename', async () => {
      await push({ entries: [entry('e1', T1)] })
      const result = await rename(
        interleave(() => push({ entries: [entry('e1', T2)] }))
      )

      expect((await pull()).entries[0]).toMatchObject({
        notes: `notes at ${T2}`,
        pieces: [{ title: 'Ballade' }],
      })
      expect(result.updatedCount).toBe(1)
    })

    it('does not restore an entry that is deleted during a rename', async () => {
      await push({ entries: [entry('e1', T1)] })
      await rename(
        interleave(() => push({ entries: [{ id: 'e1', deletedAt: T2 }] }))
      )

      expect((await pull()).entries).toEqual([])
    })

    it('does not make a later edit from a slow clock look old', async () => {
      await push({ entries: [entry('e1', T1)] })
      await rename()
      await push({ entries: [entry('e1', T2)] })

      expect((await pull()).entries[0].notes).toBe(`notes at ${T2}`)
    })
  })

  it('stores a session whose check-in was undone', async () => {
    const response = await push({
      planOccurrences: [
        {
          id: 'occurrence-1',
          planId: 'plan-1',
          status: 'scheduled',
          metrics: { previousCheckIn: { uncheckedAt: T1, reason: 'mistake' } },
          updatedAt: T1,
        },
      ],
    })
    expect(response.success).toBe(true)
  })
})
