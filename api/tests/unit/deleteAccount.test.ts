import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler'
import type { D1Database } from '@cloudflare/workers-types'
import type { MiddlewareHandler } from 'hono'
import { createTestDb, TEST_USER_ID } from '../helpers/testDb'

vi.mock('../../src/api/middleware', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/api/middleware')>()),
  authMiddleware: (async (c, next) => {
    c.set('userId', 'user-1')
    await next()
  }) as MiddlewareHandler,
}))

import { userHandler } from '../../src/api/handlers/user'
import { saveSyncRecords } from '../../src/utils/syncStore'

const OTHER_USER_ID = 'user-2'

/** Tables that say whose a row is, but don't lose it along with the user. */
async function tablesThatKeepRows(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT m.name FROM sqlite_master m
       JOIN pragma_table_info(m.name) c ON c.name = 'user_id'
       WHERE m.type = 'table' AND NOT EXISTS (
         SELECT 1 FROM pragma_foreign_key_list(m.name) f
         WHERE f."table" = 'users' AND f."from" = 'user_id'
           AND f.on_delete = 'CASCADE'
       )`
    )
    .all<{ name: string }>()
  return results.map(row => row.name)
}

describe('deleting an account', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>

  beforeAll(async () => {
    database = await createTestDb()
    await database.reset()
  }, 30_000)
  afterAll(() => database.dispose())

  const seed = (userId: string) => {
    const run = (sql: string, ...values: unknown[]) =>
      database.db.prepare(sql).bind(...values)
    return [
      run(
        `INSERT INTO sync_data (id, user_id, entity_type, entity_id, data, checksum)
         VALUES (?, ?, 'logbook_entry', 'entry', '{}', 'c')`,
        `data-${userId}`,
        userId
      ),
      run('INSERT INTO sync_metadata (user_id) VALUES (?)', userId),
      run(
        `INSERT INTO user_repertoire
           (id, user_id, score_id, status, created_at, updated_at)
         VALUES (?, ?, 'etude-chopin', 'learning', 1, 1)`,
        `piece-${userId}`,
        userId
      ),
      run(
        `INSERT INTO goals (id, user_id, title, created_at, updated_at)
         VALUES (?, ?, 'Goal', 1, 1)`,
        `goal-${userId}`,
        userId
      ),
    ]
  }

  const owners = async (table: string) => {
    const { results } = await database.db
      .prepare(`SELECT user_id FROM ${table}`)
      .all<{ user_id: string }>()
    return results.map(row => row.user_id)
  }

  it("removes that person's rows and nobody else's", async () => {
    await database.db.batch([
      database.db
        .prepare('INSERT INTO users (id, email) VALUES (?, ?)')
        .bind(OTHER_USER_ID, 'two@example.com'),
      ...seed(TEST_USER_ID),
      ...seed(OTHER_USER_ID),
    ])

    const refused = await userHandler.request(
      `/me?userId=${OTHER_USER_ID}`,
      { method: 'DELETE' },
      { DB: database.db }
    )
    expect(refused.status).not.toBe(200)
    expect(await owners('goals')).toHaveLength(2)

    const response = await userHandler.request(
      `/me?userId=${TEST_USER_ID}`,
      { method: 'DELETE' },
      { DB: database.db }
    )

    expect(response.status).toBe(200)
    for (const table of [
      'sync_data',
      'sync_metadata',
      'user_repertoire',
      'goals',
    ]) {
      expect(await owners(table), table).toEqual([OTHER_USER_ID])
    }
    const { results } = await database.db.prepare('SELECT id FROM users').all()
    expect(results).toEqual([{ id: OTHER_USER_ID }])

    // The access token stays valid for a while; it must not bring data back
    await expect(
      saveSyncRecords(database.db, TEST_USER_ID, [
        {
          entityType: 'logbook_entry',
          entityId: 'late',
          data: { id: 'late', updatedAt: '2026-01-01T10:00:00.000Z' },
        },
      ])
    ).rejects.toThrow()
    expect(await owners('sync_data')).toEqual([OTHER_USER_ID])
  })

  it('leaves no table out in a new database', async () => {
    expect(await tablesThatKeepRows(database.db)).toEqual([])
  })

  it('leaves no table of the old backend out', async () => {
    const proxy = await getPlatformProxy<{ DB: D1Database }>({
      configPath: path.join(__dirname, '../helpers/wrangler.test.toml'),
      persist: false,
    })
    try {
      const { DB } = proxy.env
      const schema = readFileSync(
        path.join(__dirname, '../fixtures/old-backend-schema.sql'),
        'utf8'
      )
      await DB.batch(unstable_splitSqlQuery(schema).map(sql => DB.prepare(sql)))
      expect(await tablesThatKeepRows(DB)).toEqual([])
    } finally {
      await proxy.dispose()
    }
  }, 30_000)
})
