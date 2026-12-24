import { readFileSync } from 'node:fs'
import path from 'node:path'
import { getPlatformProxy } from 'wrangler'
import type { D1Database } from '@cloudflare/workers-types'

export const TEST_USER_ID = 'user-1'

// The migrations that shape the sync tables. The whole chain can't run on an
// empty database, because 0007 expects tables that only the live ones have.
const SYNC_MIGRATIONS = [
  '0001_initial_schema.sql',
  '0008_duplicate_prevention.sql',
  '0011_add_sync_sequence.sql',
]

const REPERTOIRE_TABLE =
  /CREATE TABLE IF NOT EXISTS user_repertoire \([\s\S]*?\n\);/

const readMigration = (name: string) =>
  readFileSync(path.join(__dirname, '../../migrations', name), 'utf8')

function splitStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ''
  for (const line of sql.split('\n')) {
    const code = line.replace(/--.*$/, '')
    current += `${code}\n`
    const insideTrigger =
      /CREATE TRIGGER/i.test(current) && !/END;\s*$/.test(current)
    if (code.trimEnd().endsWith(';') && !insideTrigger) {
      statements.push(current.trim())
      current = ''
    }
  }
  if (current.trim()) statements.push(current.trim())
  return statements
}

/** A real, empty D1 database with the sync tables and one user. */
export async function createTestDb() {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: path.join(__dirname, 'wrangler.test.toml'),
    persist: false,
  })
  const db = proxy.env.DB

  const statements = SYNC_MIGRATIONS.flatMap(name =>
    splitStatements(readMigration(name))
  )
  const repertoire = readMigration('0008_repertoire_and_annotations.sql').match(
    REPERTOIRE_TABLE
  )
  if (!repertoire) throw new Error('user_repertoire not found in migrations')

  await db.batch(
    [...statements, repertoire[0]].map(statement => db.prepare(statement))
  )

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
