/**
 * Read-only check of a remote database's migration history. Prints what the
 * next apply would run, and fails if that includes an old migration that could
 * delete data. safe-migrate.sh runs this before it changes anything.
 *
 * Usage: tsx scripts/check-migration-history.ts <staging|production>
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assessMigrationHistory } from './migration-history'

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function queryNames(environment: string, sql: string): string[] {
  const output = execFileSync(
    'wrangler',
    [
      'd1',
      'execute',
      'DB',
      '--remote',
      '--env',
      environment,
      '--json',
      '--command',
      sql,
    ],
    { cwd: apiDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
  )
  const [result] = JSON.parse(output) as [{ results: { name: string }[] }]
  return result.results.map(row => row.name)
}

function main(): number {
  const environment = process.argv[2]
  if (environment !== 'staging' && environment !== 'production') {
    console.error('Usage: check-migration-history.ts <staging|production>')
    return 1
  }

  const tables = queryNames(
    environment,
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  )
  const applied = tables.includes('d1_migrations')
    ? queryNames(environment, 'SELECT name FROM d1_migrations ORDER BY id')
    : []
  const files = readdirSync(path.join(apiDir, 'migrations'))
  const { pending, missing } = assessMigrationHistory(files, tables, applied)

  process.stdout.write(
    [
      `Recorded on ${environment}: ${applied.length}`,
      ...applied.map(name => `  ${name}`),
      `Pending on ${environment}: ${pending.length}`,
      ...pending.map(name => `  ${name}`),
      '',
    ].join('\n')
  )

  if (missing.length > 0) {
    console.error(
      [
        '',
        `STOP: ${environment} has tables but no record of these old migrations:`,
        ...missing.map(name => `  ${name}`),
        'Applying them could delete user data. Compare the live schema with each',
        'file first. If its changes are already there, add its name to the',
        'd1_migrations table instead of running it.',
      ].join('\n')
    )
    return 1
  }
  return 0
}

process.exitCode = main()
