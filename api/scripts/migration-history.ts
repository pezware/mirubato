/**
 * Migrations that every live database must already have on record.
 *
 * They are not safe to run on a database that holds data: 0007, for example,
 * rebuilds the users table, and dropping the old one deletes all sync_data rows
 * through ON DELETE CASCADE. Never rename one of these files, because D1 tracks
 * migrations by file name and would run a renamed one again.
 */
export const HISTORICAL_MIGRATIONS = [
  '0001_initial_schema.sql',
  '0002_add_backend_compatibility.sql',
  '0003_add_user_tracking_fields.sql',
  '0004_fix_sync_metadata_schema.sql',
  '0005_add_user_roles.sql',
  '0006_lowercase_enums.sql',
  '0007_migrate_data_to_lowercase.sql',
  '0008_duplicate_prevention.sql',
  '0008_repertoire_and_annotations.sql',
  '0009_add_goal_progress.sql',
  '0010_add_dropped_status.sql',
  '0011_add_sync_sequence.sql',
] as const

export interface MigrationHistory {
  /** Migrations that the next apply would run, in order */
  pending: string[]
  /** Historical migrations that a database with tables has no record of */
  missing: string[]
}

export function assessMigrationHistory(
  files: string[],
  tables: string[],
  applied: string[]
): MigrationHistory {
  const recorded = new Set(applied)
  const isEmpty =
    applied.length === 0 &&
    tables.every(
      name => name === 'd1_migrations' || /^(_cf_|sqlite_)/.test(name)
    )

  return {
    pending: files
      .filter(name => name.endsWith('.sql') && !recorded.has(name))
      .sort(),
    missing: isEmpty
      ? []
      : HISTORICAL_MIGRATIONS.filter(name => !recorded.has(name)),
  }
}
