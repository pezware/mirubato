import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { MiddlewareHandler } from 'hono'

vi.mock('../../src/api/middleware', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/api/middleware')>()),
  authMiddleware: (async (c, next) => {
    c.set('userId', 'user-1')
    await next()
  }) as MiddlewareHandler,
}))

import { repertoireHandler } from '../../src/api/handlers/repertoire'

const EXCLUDES_STATUS_CHANGES =
  /LOWER\(COALESCE\(json_extract\(sd\.data, '\$\.type'\), 'practice'\)\) != 'status_change'/

describe('repertoire practice stats (issue #602)', () => {
  const queries: string[] = []
  const env = {
    DB: {
      prepare: (sql: string) => {
        queries.push(sql)
        const statement = {
          bind: () => statement,
          first: async () => ({ id: 'rep-1', score_id: 'sonata-mozart' }),
          all: async () => ({ results: [] }),
        }
        return statement
      },
    },
  }

  beforeEach(() => {
    queries.length = 0
  })

  it.each([
    ['list', '/'],
    ['piece stats', '/sonata-mozart/stats'],
  ])('excludes status changes from every %s query', async (_name, path) => {
    const response = await repertoireHandler.request(path, {}, env)

    expect(response.status).toBe(200)
    const logbookQueries = queries.filter(q => q.includes("'logbook_entry'"))
    expect(logbookQueries.length).toBeGreaterThan(0)
    for (const query of logbookQueries) {
      expect(query).toMatch(EXCLUDES_STATUS_CHANGES)
    }
  })
})
