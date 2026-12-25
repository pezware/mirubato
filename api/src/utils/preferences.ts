import type { D1Database } from '@cloudflare/workers-types'
import { editTimeAfter } from '@mirubato/utils'
import { saveSyncRecords } from './syncStore'

type Preferences = Record<string, unknown>
type Presets = Record<string, { lastModified: string }>

const MAX_ATTEMPTS = 10

async function readStored(db: D1Database, userId: string) {
  const row = await db
    .prepare(
      `SELECT data, updated_at, version FROM sync_data
       WHERE user_id = ?1 AND entity_type = 'user_preferences'
         AND entity_id = ?1 AND deleted_at IS NULL`
    )
    .bind(userId)
    .first<{ data: string; updated_at: string; version: number | null }>()
  const data = (row ? JSON.parse(row.data) : {}) as Preferences
  const { updatedAt, ...preferences } = data
  return {
    preferences,
    version: row?.version ?? null,
    nextEditTime: editTimeAfter({ updatedAt }, row?.updated_at),
  }
}

export const readPreferences = async (db: D1Database, userId: string) =>
  (await readStored(db, userId)).preferences

/** Keeps the latest edit of each preset, and the presets of other devices. */
function mergePresets(stored: Presets = {}, sent: Presets): Presets {
  const merged = { ...stored }
  for (const [id, preset] of Object.entries(sent)) {
    const edited = Date.parse(preset.lastModified)
    if (!merged[id] || edited > Date.parse(merged[id].lastModified)) {
      merged[id] = preset
    }
  }
  return merged
}

/**
 * Changes only the preferences that a request brings, and returns all of them.
 * If another device saves at the same time, this reads again and repeats it.
 */
export async function updatePreferences(
  db: D1Database,
  userId: string,
  changes: Preferences
): Promise<Preferences> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { preferences, version, nextEditTime } = await readStored(db, userId)
    const next = { ...preferences, ...changes }
    if (changes.metronomePresets) {
      next.metronomePresets = mergePresets(
        preferences.metronomePresets as Presets | undefined,
        changes.metronomePresets as Presets
      )
    }
    if (JSON.stringify(next) === JSON.stringify(preferences)) return next

    const [{ action }] = await saveSyncRecords(db, userId, [
      {
        entityType: 'user_preferences',
        entityId: userId,
        data: { ...next, updatedAt: nextEditTime },
        basedOnVersion: version,
      },
    ])
    if (action === 'created' || action === 'updated') return next
  }
  throw new Error('Could not save the preferences: they keep changing')
}
