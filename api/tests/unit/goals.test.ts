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

const signedIn = vi.hoisted(() => ({ userId: '' }))

vi.mock('../../src/api/middleware', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/api/middleware')>()),
  authMiddleware: (async (c, next) => {
    c.set('userId', signedIn.userId)
    await next()
  }) as MiddlewareHandler,
}))

const { app } = await import('../../src/index')

describe('goals on the real database schema', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>

  beforeAll(async () => {
    database = await createTestDb()
  }, 30_000)
  afterAll(() => database.dispose())
  beforeEach(async () => {
    signedIn.userId = TEST_USER_ID
    await database.reset()
    await database.db
      .prepare(
        "INSERT INTO users (id, email) VALUES ('user-2', 'two@example.com')"
      )
      .run()
  })

  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(
      `/api/goals${path}`,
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
  const list = async (query = '') =>
    (await send('GET', query)).body.goals as Record<string, unknown>[]

  it('creates a goal and lists it as it was sent', async () => {
    const goal = {
      title: 'Ten hours',
      type: 'practice_time',
      targetValue: 600,
      currentValue: 42,
      targetDate: '2027-01-01',
      scoreId: 'etude-chopin',
      practicePlan: { dailyMinutes: 20 },
      milestones: [{ id: 'm1', title: 'Half', completed: false }],
    }
    const created = await send('POST', '', goal)

    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ ...goal, status: 'active' })
    expect(await list()).toEqual([created.body])
  })

  it('creates a goal with only a title and type', async () => {
    const { status, body } = await send('POST', '', {
      title: 'Goal',
      type: 'custom',
    })
    expect(status).toBe(201)
    expect(body).toMatchObject({
      status: 'active',
      currentValue: 0,
      targetValue: null,
      milestones: [],
    })
  })

  it('keeps one goal when the same one is sent twice', async () => {
    const goal = { id: 'local-1', title: 'Goal', type: 'custom' }
    await send('POST', '', goal)
    expect((await send('POST', '', goal)).status).toBe(201)
    expect(await list()).toHaveLength(1)

    signedIn.userId = 'user-2'
    expect((await send('POST', '', goal)).status).toBe(409)
    expect(await list()).toEqual([])
  })

  it.each(['active', 'completed', 'abandoned'])(
    'stores, returns and filters the status "%s"',
    async status => {
      const { body } = await send('POST', '', { title: 'Goal', type: 'custom' })
      expect((await send('PUT', `/${body.id}`, { status })).status).toBe(200)

      const detail = (await send('GET', `/${body.id}`)).body
      expect(detail.goal).toMatchObject({ status })
      for (const other of ['active', 'completed', 'abandoned']) {
        expect(await list(`?status=${other}`)).toHaveLength(
          other === status ? 1 : 0
        )
      }
    }
  )

  it('adds progress and completes the goal at its target', async () => {
    const { body } = await send('POST', '', {
      title: 'Goal',
      type: 'practice_time',
      targetValue: 60,
      currentValue: 20,
    })
    const track = (value: number) =>
      send('POST', `/${body.id}/progress`, { value })

    expect((await track(30)).body).toMatchObject({
      currentValue: 50,
      status: 'active',
    })
    expect((await track(10)).body).toMatchObject({
      currentValue: 60,
      status: 'completed',
    })
    expect(await list('?status=completed')).toHaveLength(1)
  })
})
