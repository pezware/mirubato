import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler'
import type { D1Database } from '@cloudflare/workers-types'

export const TEST_USER_ID = 'user-1'

const migrationsDir = path.join(__dirname, '../../migrations')

/** A real, empty D1 database with every migration applied and one user. */
export async function createTestDb() {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: path.join(__dirname, 'wrangler.test.toml'),
    persist: false,
  })
  const db = proxy.env.DB

  const statements = readdirSync(migrationsDir)
    .filter(name => name.endsWith('.sql'))
    .sort()
    .flatMap(name =>
      unstable_splitSqlQuery(
        readFileSync(path.join(migrationsDir, name), 'utf8')
      )
    )
  await db.batch(statements.map(statement => db.prepare(statement)))

  return {
    db,
    dispose: proxy.dispose,
    /** Empty the tables between tests, which is faster than a new database. */
    reset: async () => {
      await db.batch([
        db.prepare('DELETE FROM users'),
        db.prepare('DELETE FROM sync_data'),
        db.prepare('DELETE FROM sync_metadata'),
        db.prepare('DELETE FROM idempotency_keys'),
        db.prepare('DELETE FROM user_repertoire'),
        db.prepare('UPDATE sync_sequence SET current_value = 0'),
        db
          .prepare('INSERT INTO users (id, email) VALUES (?, ?)')
          .bind(TEST_USER_ID, 'one@example.com'),
      ])
    },
  }
}

/** Counts the statements sent to D1, batched ones included. */
export function countStatements(db: D1Database) {
  const counter = { count: 0 }
  const counted = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          counter.count++
          return target.prepare(sql)
        }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: counted, counter }
}
