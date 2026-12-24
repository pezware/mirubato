import type { LogbookEntry, Goal } from '../api/logbook'

/**
 * What this device knows about the copies on the server, kept in localStorage.
 * It decides what still has to be sent, and to which account it belongs.
 */

const SYNCED_KEY = 'mirubato:logbook:synced'
const DELETIONS_KEY = 'mirubato:logbook:deletions'
/** Ids only, from earlier versions of the app. */
const OLD_DELETIONS_KEY = 'mirubato:logbook:deletedEntries'
const SET_ASIDE_KEY = 'mirubato:logbook:setAside:'
const USER_KEY = 'mirubato:user'

/**
 * The `updatedAt` of each copy that the server has. An empty string marks a
 * record that belongs to this account but has not reached the server yet.
 */
type SyncedCopies = Record<string, string>

export interface SyncedState {
  userId: string | null
  entries: SyncedCopies
  goals: SyncedCopies
}

/** Entry ids with the time of their deletion. */
export type DeletionQueue = Record<string, string>

interface SetAside {
  entries: LogbookEntry[]
  goals: Goal[]
  deletions: DeletionQueue
}

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

const writeJson = (key: string, value: unknown) =>
  localStorage.setItem(key, JSON.stringify(value))

export function readSynced(): SyncedState {
  const stored = readJson(SYNCED_KEY) as Partial<SyncedState> | null
  return {
    userId: stored?.userId ?? null,
    entries: stored?.entries ?? {},
    goals: stored?.goals ?? {},
  }
}

export function updateSynced(change: (synced: SyncedState) => void): void {
  const synced = readSynced()
  change(synced)
  try {
    writeJson(SYNCED_KEY, synced)
  } catch (error) {
    // Without this note, records are sent once more, which does no harm
    console.warn('Could not store what the server has:', error)
  }
}

export function readDeletions(): DeletionQueue {
  const deletions = (readJson(DELETIONS_KEY) as DeletionQueue | null) ?? {}
  const old = readJson(OLD_DELETIONS_KEY)
  if (!Array.isArray(old)) return deletions

  const now = new Date().toISOString()
  for (const id of old) deletions[String(id)] ??= now
  writeDeletions(deletions)
  localStorage.removeItem(OLD_DELETIONS_KEY)
  return deletions
}

export function writeDeletions(deletions: DeletionQueue): void {
  if (Object.keys(deletions).length === 0) {
    localStorage.removeItem(DELETIONS_KEY)
  } else {
    writeJson(DELETIONS_KEY, deletions)
  }
}

export function removeDeletions(ids: Iterable<string>): void {
  const deletions = readDeletions()
  for (const id of ids) delete deletions[id]
  writeDeletions(deletions)
}

export const readUserId = (): string | null =>
  (readJson(USER_KEY) as { id?: string } | null)?.id ?? null

/**
 * Keeps two accounts on one device apart. If another account was synced here
 * before, its records leave the logbook: the ones that reached its server copy
 * are safe there, and the others are set aside until it signs in again.
 * Records made while signed out belong to nobody yet, so they stay.
 *
 * Returns the logbook of the current account, or null if nothing changed.
 */
export function switchAccount(
  entries: Map<string, LogbookEntry>,
  goals: Map<string, Goal>
): { entries: Map<string, LogbookEntry>; goals: Map<string, Goal> } | null {
  const userId = readUserId()
  const synced = readSynced()
  if (!userId || synced.userId === userId) return null
  if (!synced.userId) {
    updateSynced(state => (state.userId = userId))
    return null
  }

  const deletions = readDeletions()
  const leaving: SetAside = { entries: [], goals: [], deletions: {} }
  const ownEntries = new Map(entries)
  const ownGoals = new Map(goals)
  for (const [id, updatedAt] of Object.entries(synced.entries)) {
    const entry = ownEntries.get(id)
    if (entry && entry.updatedAt !== updatedAt) leaving.entries.push(entry)
    ownEntries.delete(id)
    if (deletions[id]) {
      leaving.deletions[id] = deletions[id]
      delete deletions[id]
    }
  }
  for (const [id, updatedAt] of Object.entries(synced.goals)) {
    const goal = ownGoals.get(id)
    if (goal && goal.updatedAt !== updatedAt) leaving.goals.push(goal)
    ownGoals.delete(id)
  }

  const returning = readJson(SET_ASIDE_KEY + userId) as SetAside | null
  for (const entry of returning?.entries ?? []) ownEntries.set(entry.id, entry)
  for (const goal of returning?.goals ?? []) ownGoals.set(goal.id, goal)

  writeJson(SET_ASIDE_KEY + synced.userId, leaving)
  writeDeletions({ ...deletions, ...returning?.deletions })
  writeJson(SYNCED_KEY, { userId, entries: {}, goals: {} })
  localStorage.removeItem(SET_ASIDE_KEY + userId)
  return { entries: ownEntries, goals: ownGoals }
}
