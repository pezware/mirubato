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
  /** When the server last wrote the record. */
  savedAt?: string | number | null
}

export type SyncDecision =
  /** Store this data. It can hold more than the incoming copy did. */
  | { action: 'write'; data: SyncRecordData }
  /** Mark the stored record as deleted at this time. */
  | { action: 'delete'; deletedAt: string }
  /** The stored record is already in this state. */
  | { action: 'unchanged' }
  /** The stored record has a newer edit. */
  | { action: 'stale' }
  /** The record was deleted, and this copy was not edited since. */
  | { action: 'deleted' }

const SQLITE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/

// How far ahead of the server a device's clock may run before its edit times
// are corrected. Without a limit, its edits would block everyone else's.
const MAX_CLOCK_LEAD = 60_000

// How much newer than a deletion an edit has to be to survive it. Below that,
// the clock of the deleting device was probably just a little behind.
export const DELETION_TOLERANCE = 5 * 60_000

// Kept in the stored data after a correction: the times that devices sent and
// the times that were used instead. The devices keep sending the first ones.
const CLOCK_FIXES = 'clockFixes'
const MAX_CLOCK_FIXES = 5

// Older versions of the app take the time twice for one edit: for the copy they
// keep, and a moment later for the copy they send first.
const SAME_EDIT_WINDOW = 10_000

interface ClockFix {
  sent: number
  used: number
}

const toIso = (time: number) => new Date(time).toISOString()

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
  return toIso(Math.max(now, (getEditTime(previous) ?? 0) + 1))
}

/**
 * The `updatedAt` for a change that the server makes to a stored record, such
 * as a rename. It replaces the copy it was made from, but no edit or deletion
 * that a device made since, even if that one arrives later.
 */
export function editTimeAfter(
  previous: SyncRecordData,
  savedAt?: string | number | null
): string {
  const saved = parseSyncTime(savedAt)
  const time = readClock(previous, saved).time ?? saved ?? 0
  return toIso(time + 1)
}

function readClockFixes(data: SyncRecordData): ClockFix[] {
  const fixes = data[CLOCK_FIXES]
  return Array.isArray(fixes) ? (fixes as ClockFix[]) : []
}

/** A stored record's edit time, without trusting one that was in the future. */
function readClock(
  data: SyncRecordData,
  savedAt: number | null
): { time: number | null; fixes: ClockFix[] } {
  const time = getEditTime(data)
  const fixes = readClockFixes(data)
  if (time !== null && savedAt !== null && time > savedAt + MAX_CLOCK_LEAD) {
    return { time: savedAt, fixes: [{ sent: time, used: savedAt }, ...fixes] }
  }
  return { time, fixes }
}

/** The time to use for a copy that was corrected before, or null. */
function findCorrectedTime(time: number, fixes: ClockFix[]): number | null {
  const [fix] = fixes
    .filter(({ sent }) => sent >= time && sent - time < SAME_EDIT_WINDOW)
    .sort((a, b) => a.sent - b.sent)
  return fix ? fix.used - (fix.sent - time) : null
}

/** The incoming copy as it should be stored. */
function withClock(
  data: SyncRecordData,
  time: number | null,
  fixes: ClockFix[]
): SyncRecordData {
  const copy = { ...data }
  delete copy[CLOCK_FIXES]
  if (time !== null && time !== getEditTime(data)) {
    const field =
      parseSyncTime(data.updatedAt) !== null ? 'updatedAt' : 'updated_at'
    copy[field] = typeof data[field] === 'number' ? time : toIso(time)
  }
  if (fixes.length > 0) copy[CLOCK_FIXES] = fixes.slice(0, MAX_CLOCK_FIXES)
  return copy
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
  incoming: SyncRecordData,
  now: number = Date.now()
): SyncDecision {
  const current = stored
    ? readClock(stored.data, parseSyncTime(stored.savedAt))
    : { time: null, fixes: [] }

  if (incoming.deletedAt) {
    if (!stored || stored.deletedAt) return { action: 'unchanged' }
    const sent = parseSyncTime(incoming.deletedAt) ?? now
    const deletedTime = sent > now + MAX_CLOCK_LEAD ? now : sent
    return (current.time ?? 0) > deletedTime + DELETION_TOLERANCE
      ? { action: 'stale' }
      : { action: 'delete', deletedAt: toIso(deletedTime) }
  }

  let time = getEditTime(incoming)
  let fixes = current.fixes
  if (time !== null) {
    const corrected = findCorrectedTime(time, fixes)
    if (corrected !== null) {
      time = corrected
    } else if (time > now + MAX_CLOCK_LEAD) {
      const used = Math.max(now, (current.time ?? 0) + 1)
      fixes = [{ sent: time, used }, ...fixes]
      time = used
    }
  }
  const data = withClock(incoming, time, fixes)

  if (!stored) return { action: 'write', data }

  if (stored.deletedAt) {
    // The deleting device's clock can run behind the last edit it deleted
    const deletedTime = Math.max(
      parseSyncTime(stored.deletedAt) ?? 0,
      current.time ?? 0
    )
    return time !== null && time > deletedTime
      ? { action: 'write', data }
      : { action: 'deleted' }
  }

  const isSame = (copy: unknown) =>
    JSON.stringify(copy) === JSON.stringify(stored.data)

  // Records without edit times, such as preferences: the last one sent wins
  if (current.time === null || time === null) {
    return isSame(data) ? { action: 'unchanged' } : { action: 'write', data }
  }

  if (time > current.time) return { action: 'write', data }
  if (time < current.time) return { action: 'stale' }

  // The same edit. Older versions of the api dropped some fields on the way in,
  // so take over what the stored copy lacks.
  const filled = fillMissing(
    stored.data,
    withClock(data, time, [])
  ) as SyncRecordData
  return isSame(filled)
    ? { action: 'unchanged' }
    : { action: 'write', data: withClock(filled, time, fixes) }
}
