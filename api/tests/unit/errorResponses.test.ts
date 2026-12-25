import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createTestDb, TEST_USER_ID } from '../helpers/testDb'
import type { Env } from '../../src/index'

// The test setup replaces crypto with a stub that can't sign tokens
const { webcrypto } =
  await vi.importActual<typeof import('node:crypto')>('node:crypto')

const { app } = await import('../../src/index')
const { generateAccessToken, generateMagicLinkToken, generateRefreshToken } =
  await import('../../src/utils/auth')
const { saveSyncRecords } = await import('../../src/utils/syncStore')

const OTHER_USER_ID = 'user-2'
const JWT_SECRET = 'jwt-secret-that-is-long-enough-for-hs256'
const MAGIC_LINK_SECRET = 'magic-secret-that-is-long-enough-for-hs256'

describe('error responses of the whole app', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>
  let env: Env
  let token: string

  beforeAll(async () => {
    database = await createTestDb()
  }, 30_000)
  afterAll(() => database.dispose())
  beforeEach(async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      configurable: true,
      writable: true,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await database.reset()
    await database.db
      .prepare('INSERT INTO users (id, email) VALUES (?, ?)')
      .bind(OTHER_USER_ID, 'two@example.com')
      .run()
    env = {
      DB: database.db,
      ENVIRONMENT: 'production',
      JWT_SECRET,
      MAGIC_LINK_SECRET,
      GOOGLE_CLIENT_ID: 'google-client',
    } as unknown as Env
    token = await generateAccessToken(
      TEST_USER_ID,
      'one@example.com',
      JWT_SECRET
    )
  })

  const request = async (
    method: string,
    path: string,
    body?: unknown,
    bindings: Env = env
  ) => {
    const response = await app.request(
      path,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      bindings
    )
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    }
  }

  const brokenDb = () =>
    ({
      ...env,
      DB: {
        prepare: () => {
          throw new Error('secret database detail')
        },
      },
    }) as unknown as Env

  it.each([
    ['DELETE', '/api/repertoire/etude-chopin', undefined],
    ['DELETE', '/api/repertoire/etude-chopin/dissociate', undefined],
    ['PUT', '/api/repertoire/etude-chopin', { status: 'learning' }],
    ['PUT', '/api/goals/missing', { title: 'Goal' }],
    ['DELETE', '/api/goals/missing', undefined],
  ])(
    'answers 404 to %s %s when it does not exist',
    async (method, path, payload) => {
      const { status, body } = await request(method, path, payload)

      expect(status).toBe(404)
      expect(body).toMatchObject({ success: false, code: 404 })
      expect(body.error).toMatch(/not found/i)
    }
  )

  it('answers 401 to a sign-in link that is not valid', async () => {
    const { status, body } = await request(
      'POST',
      '/api/auth/verify-magic-link',
      { token: 'not-a-token' }
    )

    expect(status).toBe(401)
    expect(body.error).toBe('Invalid or expired token')
  })

  it('does not blame a good sign-in link for a database fault', async () => {
    const link = await generateMagicLinkToken(
      'one@example.com',
      MAGIC_LINK_SECRET
    )
    const { status, body } = await request(
      'POST',
      '/api/auth/verify-magic-link',
      { token: link },
      brokenDb()
    )

    expect(status).toBe(500)
    expect(body.error).toBe('Failed to sign in')
  })

  describe('signing in with Google', () => {
    afterEach(() => vi.unstubAllGlobals())

    it.each([
      [400, 401, 'Invalid credentials'],
      [503, 500, 'Failed to sign in'],
      [429, 500, 'Failed to sign in'],
    ])(
      'when Google answers %i, answers %i',
      async (googleStatus, expected, message) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response('{}', { status: googleStatus }))
        )
        const { status, body } = await request('POST', '/api/auth/google', {
          credential: 'credential',
        })

        expect(status).toBe(expected)
        expect(body.error).toBe(message)
      }
    )
  })

  describe('refreshing a sign-in', () => {
    const refresh = async (refreshToken: string, bindings: Env = env) =>
      (
        await app.request(
          '/api/auth/refresh',
          {
            method: 'POST',
            headers: { Cookie: `refresh-token=${refreshToken}` },
          },
          bindings
        )
      ).status

    it('answers 200, 401 or 500 by what went wrong', async () => {
      const good = await generateRefreshToken(TEST_USER_ID, JWT_SECRET)
      const deleted = await generateRefreshToken('deleted-user', JWT_SECRET)

      expect(await refresh(good)).toBe(200)
      expect(await refresh('not-a-token')).toBe(401)
      expect(await refresh(deleted)).toBe(401)
      expect(await refresh(good, brokenDb())).toBe(500)
    })
  })

  it('logs a fault that a handler turned into an answer', async () => {
    const { status } = await request(
      'GET',
      '/api/sync/status',
      undefined,
      brokenDb()
    )

    expect(status).toBe(500)
    expect(
      JSON.stringify(vi.mocked(console.error).mock.calls.map(String))
    ).toContain('secret database detail')
  })

  it('keeps the details of an unexpected fault out of the answer', async () => {
    for (const [method, path, payload] of [
      ['GET', '/api/user/me'],
      ['GET', '/health'],
      ['GET', '/readyz'],
      ['POST', '/api/sync/push', { changes: {} }],
    ] as const) {
      const { status, body } = await request(method, path, payload, brokenDb())

      expect(status, path).toBeGreaterThanOrEqual(500)
      expect(JSON.stringify(body), path).not.toContain('database detail')
      expect(body, path).not.toHaveProperty('stack')
    }
  })

  it.each(['/health/detailed', '/metrics', '/debug/jwt-test'])(
    'no longer serves %s, not even outside production',
    async path => {
      const { status } = await request('GET', path, undefined, {
        ...env,
        ENVIRONMENT: 'staging',
      })
      expect(status).toBe(404)
    }
  )

  describe('adopting a template', () => {
    const now = '2026-01-01T10:00:00.000Z'
    // Adopting still writes to the template after it has answered, so a test
    // must not share its template with the next one
    let templateId: string
    let count = 0
    beforeEach(() => {
      templateId = `template-${++count}`
    })
    const saveTemplate = (visibility: string, sourcePlanId?: string) =>
      saveSyncRecords(database.db, OTHER_USER_ID, [
        {
          entityType: 'plan_template',
          entityId: templateId,
          data: {
            id: templateId,
            authorId: OTHER_USER_ID,
            title: 'Warm-up',
            type: 'custom',
            schedule: { kind: 'single', durationMinutes: 20 },
            visibility,
            ...(sourcePlanId ? { sourcePlanId } : {}),
            publishedAt: now,
            createdAt: now,
            updatedAt: now,
          },
        },
      ])
    const adopt = () => request('POST', '/api/templates/adopt', { templateId })

    it('refuses the private template of someone else', async () => {
      await saveTemplate('private')
      expect((await adopt()).status).toBe(404)
    })

    it('allows a public template', async () => {
      await saveTemplate('public')
      expect((await adopt()).status).toBe(200)
    })

    it('allows a private template to its owner', async () => {
      await saveTemplate('private')
      token = await generateAccessToken(
        OTHER_USER_ID,
        'two@example.com',
        JWT_SECRET
      )
      expect((await adopt()).status).toBe(200)
    })

    const saveSession = (userId: string) =>
      saveSyncRecords(database.db, userId, [
        {
          entityType: 'plan_occurrence',
          entityId: 'occurrence-1',
          data: {
            id: 'occurrence-1',
            planId: 'plan-1',
            segments: [{ label: 'Long tones' }],
            status: 'scheduled',
            createdAt: now,
            updatedAt: now,
          },
        },
      ])

    it("copies the sessions of the author's plan", async () => {
      await saveSession(OTHER_USER_ID)
      await saveTemplate('public', 'plan-1')

      const { status, body } = await adopt()
      expect(status).toBe(200)
      expect(JSON.stringify(body)).toContain('Long tones')
    })

    it("does not copy sessions from a plan that isn't the author's", async () => {
      await saveSession(TEST_USER_ID)
      await saveTemplate('public', 'plan-1')

      const { status, body } = await adopt()
      expect(status).toBe(200)
      expect(JSON.stringify(body)).not.toContain('Long tones')
    })
  })
})
