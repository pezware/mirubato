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
const { updatePreferences } = await import('../../src/utils/preferences')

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

    it('keeps the latest edit of each preset and never drops one', async () => {
      const p2 = { ...preset, id: 'p2' }
      const later = { ...preset, lastModified: '2026-01-01T11:00:00.000Z' }
      await put({ metronomePresets: { p1: later } })
      const { status, body } = await put({
        metronomePresets: { p1: { ...preset, bpm: 99 }, p2 },
      })

      expect(status).toBe(200)
      expect(body.preferences).toEqual({
        metronomePresets: { p1: later, p2 },
      })
      expect(await get()).toEqual(body.preferences)
    })

    it('loses nothing when devices save at the same time', async () => {
      const ids = Array.from({ length: 4 }, (_, index) => `device-${index}`)
      const save = (bpm: number, lastModified: string) =>
        Promise.all(
          ids.map(id =>
            put({
              metronomePresets: { [id]: { ...preset, id, bpm, lastModified } },
            })
          )
        )
      // The first time there is nothing stored yet
      await save(60, '2026-01-01T10:00:00.000Z')
      const answers = await save(99, '2026-01-01T11:00:00.000Z')

      expect(answers.map(({ status }) => status)).toEqual(ids.map(() => 200))
      const stored = (await get()).metronomePresets as Record<
        string,
        typeof preset
      >
      expect(Object.keys(stored).sort()).toEqual(ids)
      expect(Object.values(stored).map(({ bpm }) => bpm)).toEqual(
        ids.map(() => 99)
      )
    })

    describe('when another device saves between the read and the write', () => {
      const customPattern = {
        accent: [true],
        click: [],
        woodblock: [],
        shaker: [],
        triangle: [],
      }
      const old = { ...preset, customPattern }
      const edit = {
        ...preset,
        bpm: 99,
        lastModified: '2026-01-01T12:00:00.000Z',
      }

      const saveDuringEdit = async (sent: Record<string, typeof preset>) => {
        await put({ metronomePresets: { p1: old } })
        let hasRead = false
        const slowDb = new Proxy(database.db, {
          get(db, key) {
            if (key === 'batch') {
              return async (statements: D1PreparedStatement[]) => {
                if (!hasRead) {
                  hasRead = true
                  await put({ metronomePresets: { p1: edit } })
                }
                return db.batch(statements)
              }
            }
            const value = Reflect.get(db, key)
            return typeof value === 'function' ? value.bind(db) : value
          },
        })
        await updatePreferences(slowDb, 'user-1', { metronomePresets: sent })
        expect(hasRead).toBe(true)
        return (await get()).metronomePresets as Record<string, unknown>
      }

      it('an older deletion does not remove the newer edit', async () => {
        const deletedAt = '2026-01-01T11:00:00.000Z'
        const stored = await saveDuringEdit({
          p1: { ...old, lastModified: deletedAt, deletedAt } as typeof preset,
        })
        expect(stored.p1).toEqual(edit)
      })

      it('an old copy does not bring back a removed pattern', async () => {
        const stored = await saveDuringEdit({
          p1: old,
          p2: { ...old, id: 'p2' },
        })
        expect(stored.p1).toEqual(edit)
        expect(stored.p2).toBeDefined()
      })
    })

    it('shortens a long name instead of refusing all presets', async () => {
      const { status, body } = await put({
        metronomePresets: { p1: { ...preset, name: 'x'.repeat(300) } },
      })
      expect(status).toBe(200)
      expect(JSON.stringify(body)).toContain(`"${'x'.repeat(200)}"`)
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
    const adopt = async (timeZone?: string, timeOfDay?: string) => {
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
              ...(timeOfDay && { timeOfDay }),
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
      expect(await adopt('Asia/Taipei', '18:30')).toMatchObject({
        scheduledStart: '2026-01-10T10:30:00.000Z',
        scheduledEnd: '2026-01-10T10:50:00.000Z',
      })
    })

    it('without a time of day is the start of that day there', async () => {
      expect(await adopt('America/New_York')).toMatchObject({
        scheduledStart: '2026-01-10T05:00:00.000Z',
      })
    })

    it.each([undefined, 'Nowhere/Town'])(
      'is in UTC for the time zone %s',
      async timeZone => {
        expect(await adopt(timeZone, '18:30')).toMatchObject({
          scheduledStart: '2026-01-10T18:30:00.000Z',
        })
      }
    )
  })
})
