import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler'
import {
  assessMigrationHistory,
  HISTORICAL_MIGRATIONS,
} from '../../scripts/migration-history'

const migrationsDir = path.resolve(__dirname, '../../migrations')
const files = readdirSync(migrationsDir)
  .filter(name => name.endsWith('.sql'))
  .sort()
const oldBackendSchema = readFileSync(
  path.resolve(__dirname, '../fixtures/old-backend-schema.sql'),
  'utf8'
)

const disposals: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map(dispose => dispose()))
})

/** An empty local D1 database that lives only in memory */
async function createDatabase() {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: path.resolve(__dirname, '../../wrangler.toml'),
    environment: 'local',
    persist: false,
  })
  disposals.push(proxy.dispose)
  return proxy.env.DB
}

/** Runs all statements in one transaction, as D1 does with a migration */
async function apply(db: D1Database, sql: string) {
  await db.batch(unstable_splitSqlQuery(sql).map(query => db.prepare(query)))
}

async function migrate(db: D1Database, names: readonly string[]) {
  for (const name of names) {
    try {
      await apply(db, readFileSync(path.join(migrationsDir, name), 'utf8'))
    } catch (error) {
      throw new Error(`${name}: ${String(error)}`)
    }
  }
}

async function rows(db: D1Database, sql: string) {
  const { results } = await db.prepare(sql).all<Record<string, unknown>>()
  return results
}

/** Every table, column, index, trigger and view, without SQL formatting */
async function describeSchema(db: D1Database) {
  const objects = await rows(
    db,
    `SELECT type, name, tbl_name, sql FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
     ORDER BY type, name`
  )
  const described = []
  for (const { type, name, tbl_name, sql } of objects) {
    const isTable = type === 'table'
    described.push({
      type,
      name,
      table: tbl_name,
      columns: isTable ? await rows(db, `PRAGMA table_xinfo("${name}")`) : [],
      foreignKeys: isTable
        ? await rows(db, `PRAGMA foreign_key_list("${name}")`)
        : [],
      uniqueKeys: isTable
        ? await rows(
            db,
            `SELECT il.name, il."unique", il.origin, ii.name AS col
            FROM pragma_index_list('${name}') il, pragma_index_info(il.name) ii
            ORDER BY il.name, ii.seqno`
          )
        : [],
      checks: isTable ? String(sql).match(/CHECK \(.*?\)+/g) : [],
      definition: isTable
        ? null
        : String(sql)
            .replace(/IF NOT EXISTS /g, '')
            .replace(/\s+/g, ' '),
    })
  }
  return described
}

async function seedUserData(db: D1Database) {
  await apply(
    db,
    `INSERT INTO users (id, email) VALUES ('u1', 'player@example.com');
     INSERT INTO sync_data (id, user_id, entity_type, entity_id, data, checksum)
     VALUES ('s1', 'u1', 'logbook_entry', 'e1', '{"type":"practice"}', 'c1');`
  )
}

async function countRows(db: D1Database, table: string) {
  const [{ count }] = await rows(db, `SELECT COUNT(*) AS count FROM ${table}`)
  return count
}

/** A database that the old backend started, as staging and production were */
async function createLiveLikeDatabase() {
  const db = await createDatabase()
  await apply(db, oldBackendSchema)
  await migrate(db, HISTORICAL_MIGRATIONS)
  return db
}

describe('database migrations', { timeout: 30_000 }, () => {
  it('build a working database from nothing', async () => {
    const db = await createDatabase()
    await migrate(db, files)
    await seedUserData(db)
    expect(await countRows(db, 'sync_data')).toBe(1)
    expect(await rows(db, 'PRAGMA foreign_key_check')).toEqual([])
  })

  it('give an empty database the same schema as one the old backend started', async () => {
    const fresh = await createDatabase()
    await migrate(fresh, HISTORICAL_MIGRATIONS)
    const liveLike = await createLiveLikeDatabase()
    expect(await describeSchema(fresh)).toEqual(await describeSchema(liveLike))
  })

  it('change nothing if the first migration runs on an old backend database', async () => {
    const db = await createDatabase()
    await apply(db, oldBackendSchema)
    const before = await describeSchema(db)
    await migrate(db, ['0001_initial_schema.sql'])
    expect(await describeSchema(db)).toEqual(before)
  })

  it('keep user data when newer migrations run on a live-like database', async () => {
    const db = await createLiveLikeDatabase()
    await seedUserData(db)
    const recorded: readonly string[] = HISTORICAL_MIGRATIONS
    await migrate(
      db,
      files.filter(name => !recorded.includes(name))
    )
    expect(await countRows(db, 'users')).toBe(1)
    expect(await countRows(db, 'sync_data')).toBe(1)
  })

  it('keep goals and their progress history when goals get new columns', async () => {
    const db = await createLiveLikeDatabase()
    await seedUserData(db)
    await apply(
      db,
      `INSERT INTO goals (id, user_id, title, status, created_at, updated_at)
       VALUES ('g1', 'u1', 'Old goal', 'COMPLETED', 1, 1);
       INSERT INTO goal_progress (id, goal_id, value) VALUES ('p1', 'g1', 30);`
    )

    await migrate(db, ['0012_add_goal_columns.sql'])

    expect(await rows(db, 'SELECT * FROM goals')).toEqual([
      expect.objectContaining({
        id: 'g1',
        status: 'COMPLETED',
        type: 'custom',
        target_value: null,
        current_value: 0,
      }),
    ])
    expect(await countRows(db, 'goal_progress')).toBe(1)
  })

  // The reason for the migration history check below
  it('would delete synced data if 0007 ran on a database in use', async () => {
    const db = await createDatabase()
    await migrate(db, HISTORICAL_MIGRATIONS.slice(0, 6))
    await seedUserData(db)
    await migrate(db, ['0007_migrate_data_to_lowercase.sql'])
    expect(await countRows(db, 'users')).toBe(1)
    expect(await countRows(db, 'sync_data')).toBe(0)
  })
})

describe('migration history check', () => {
  it('still has every historical migration under its recorded name', () => {
    expect(files).toEqual(expect.arrayContaining([...HISTORICAL_MIGRATIONS]))
  })

  it('lets an empty database run everything', () => {
    expect(assessMigrationHistory(files, ['_cf_KV'], [])).toEqual({
      pending: files,
      missing: [],
    })
  })

  it('lets a database with the full history run only new migrations', () => {
    const applied = ['0001_create_users.sql', ...HISTORICAL_MIGRATIONS]
    expect(
      assessMigrationHistory(
        [...HISTORICAL_MIGRATIONS, '0012_new.sql', 'list.json'],
        ['users', 'd1_migrations'],
        applied
      )
    ).toEqual({ pending: ['0012_new.sql'], missing: [] })
  })

  it('refuses a database whose history misses an old migration', () => {
    // 0011 was first committed, and may have been applied, as 0009
    const applied = [
      ...HISTORICAL_MIGRATIONS.slice(0, -1),
      '0009_add_sync_sequence.sql',
    ]
    expect(
      assessMigrationHistory(files, ['users', 'd1_migrations'], applied).missing
    ).toEqual(['0011_add_sync_sequence.sql'])
  })

  it('refuses a database with tables but no history at all', () => {
    expect(assessMigrationHistory(files, ['users'], []).missing).toEqual([
      ...HISTORICAL_MIGRATIONS,
    ])
  })
})
