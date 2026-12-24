/**
 * Decides which copy of a synced record to keep.
 *
 * Copies are compared by the time of their last edit, never by arrival, because
 * a device can send an old copy long after another device made a newer edit.
 * The api and the sync service both write to `sync_data`, so both use this.
 */

export type SyncRecordData = Record<string, unknown>

export interface StoredSyncRecord {
  data: SyncRecordData
  deletedAt: string | number | null
}

export type SyncDecision =
  /** Store this data. It can hold more than the incoming copy did. */
  | { action: 'write'; data: SyncRecordData }
  /** Mark the stored record as deleted. */
  | { action: 'delete' }
  /** The stored record is already in this state. */
  | { action: 'unchanged' }
  /** The stored record has a newer edit. */
  | { action: 'stale' }
  /** The record was deleted, and this copy was not edited since. */
  | { action: 'deleted' }

const SQLITE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/

/** Milliseconds for an ISO date, SQLite's CURRENT_TIMESTAMP (UTC) or a number. */
export function parseSyncTime(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const time = Date.parse(
    SQLITE_DATETIME.test(value) ? `${value.replace(' ', 'T')}Z` : value
  )
  return Number.isNaN(time) ? null : time
}

/** When a record was last edited, by the clock of the device that edited it. */
export function getEditTime(data: SyncRecordData): number | null {
  return parseSyncTime(data.updatedAt) ?? parseSyncTime(data.updated_at)
}

/**
 * The `updatedAt` for a new edit of a record. It is always later than the edit
 * it builds on, also when that one came from a device whose clock runs ahead.
 */
export function nextEditTime(
  previous: SyncRecordData,
  now: number = Date.now()
): string {
  return new Date(Math.max(now, (getEditTime(previous) ?? 0) + 1)).toISOString()
}

const isObject = (value: unknown): value is SyncRecordData =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Adds what `stored` lacks from `incoming`, and changes nothing else. */
function fillMissing(stored: unknown, incoming: unknown): unknown {
  if (stored === null || stored === undefined) return incoming ?? stored
  if (Array.isArray(stored) && Array.isArray(incoming)) {
    return stored.length === incoming.length
      ? stored.map((item, index) => fillMissing(item, incoming[index]))
      : stored
  }
  if (isObject(stored) && isObject(incoming)) {
    const filled: SyncRecordData = { ...stored }
    for (const [key, value] of Object.entries(incoming)) {
      const merged = fillMissing(stored[key], value)
      if (merged !== null && merged !== undefined) filled[key] = merged
    }
    return filled
  }
  return stored
}

export function decideSync(
  stored: StoredSyncRecord | null,
  incoming: SyncRecordData
): SyncDecision {
  if (incoming.deletedAt) {
    return stored && !stored.deletedAt
      ? { action: 'delete' }
      : { action: 'unchanged' }
  }

  if (!stored) return { action: 'write', data: incoming }

  const storedTime = getEditTime(stored.data)
  const incomingTime = getEditTime(incoming)

  if (stored.deletedAt) {
    // The deleting device's clock can run behind the last edit it deleted
    const deletedTime = Math.max(
      parseSyncTime(stored.deletedAt) ?? 0,
      storedTime ?? 0
    )
    return incomingTime !== null && incomingTime > deletedTime
      ? { action: 'write', data: incoming }
      : { action: 'deleted' }
  }

  const isSame = (data: unknown) =>
    JSON.stringify(data) === JSON.stringify(stored.data)

  // Records without edit times, such as preferences: the last one sent wins
  if (storedTime === null || incomingTime === null) {
    return isSame(incoming)
      ? { action: 'unchanged' }
      : { action: 'write', data: incoming }
  }

  if (incomingTime > storedTime) return { action: 'write', data: incoming }
  if (incomingTime < storedTime) return { action: 'stale' }

  // The same edit. Older versions of the api dropped some fields on the way in,
  // so take over what the stored copy lacks.
  const filled = fillMissing(stored.data, incoming) as SyncRecordData
  return isSame(filled)
    ? { action: 'unchanged' }
    : { action: 'write', data: filled }
}
