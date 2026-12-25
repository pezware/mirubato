import { create } from 'zustand'
import {
  logbookApi,
  type LogbookEntry,
  type Goal,
  type LogEntryMetadata,
} from '../api/logbook'
import { nanoid } from 'nanoid'
import {
  removeDuplicates,
  getDuplicateReport,
  type DuplicateEntry,
} from '../utils/duplicateCleanup'
import { getWebSocketSync, type SyncEvent } from '../services/webSocketSync'
import { localEventBus, type LocalEventData } from '../services/localEventBus'
import {
  generateNormalizedScoreId,
  isSameScore,
  normalizeExistingScoreId,
} from '../utils/scoreIdNormalizer'
import { DELETION_TOLERANCE, nextEditTime } from '@mirubato/utils'
import type { EntryDeletion, SyncData, SyncResult } from '../api/sync'
import { usePlanningStore } from './planningStore'
import {
  claim,
  readDeletions,
  readSynced,
  readUserId,
  removeDeletions,
  switchAccount,
  updateSynced,
  writeDeletions,
} from './logbookSyncState'

export interface SyncCounts {
  pushed: number
  failed: number
}

interface LogbookState {
  // Data - Using Maps for O(1) access
  entriesMap: Map<string, LogbookEntry>
  goalsMap: Map<string, Goal>
  scoreMetadata: Record<string, { title: string; composer?: string }> // Cache score info

  // UI State
  isLoading: boolean
  error: string | null
  searchQuery: string

  // Local Storage Management (for anonymous users)
  isLocalMode: boolean

  // Sync state (used by WebSocket sync)
  isSyncing: boolean
  lastSyncTime: Date | null

  // WebSocket real-time sync state
  isRealtimeSyncEnabled: boolean
  realtimeSyncStatus:
    | 'connected'
    | 'connecting'
    | 'disconnected'
    | 'reconnecting'
  realtimeSyncError: string | null

  // WebSocket sync initialization status
  webSocketInitialized: boolean

  // Internal handler tracking (not exposed to consumers)
  _wsHandlers?: {
    entryCreated?: (event: SyncEvent) => void
    entryUpdated?: (event: SyncEvent) => void
    entryDeleted?: (event: SyncEvent) => void
    bulkSync?: (event: SyncEvent) => void
  }
  _windowHandlers?: {
    focus?: () => void
    beforeunload?: () => void
  }
  _initTimer?: NodeJS.Timeout

  // Computed getters
  entries: LogbookEntry[]
  goals: Goal[]

  // Actions - Entries
  loadEntries: () => Promise<void>
  createEntry: (
    entry: Omit<LogbookEntry, 'id' | 'createdAt' | 'updatedAt'>
  ) => Promise<LogbookEntry>
  updateEntry: (id: string, updates: Partial<LogbookEntry>) => Promise<void>
  deleteEntry: (id: string) => Promise<void>
  /** Adds entries of an export file that this logbook does not have. */
  importEntries: (entries: LogbookEntry[]) => Promise<void>
  importGoals: (goals: Goal[]) => void

  // Actions - Goals
  loadGoals: () => Promise<void>
  createGoal: (
    goal: Omit<
      Goal,
      'id' | 'createdAt' | 'updatedAt' | 'progress' | 'linkedEntries'
    >
  ) => Promise<void>
  updateGoal: (id: string, updates: Partial<Goal>) => Promise<void>
  deleteGoal: (id: string) => Promise<void>

  // Actions - UI
  setSearchQuery: (query: string) => void
  setLocalMode: (isLocal: boolean) => void
  clearError: () => void

  // Actions - WebSocket Sync
  initializeWebSocketSync: () => Promise<void>
  /** Fetch from the server first, then send what it doesn't have yet. */
  syncWithServer: () => Promise<SyncCounts>
  /** Send only what the server doesn't have yet. Without changes, do nothing. */
  pushLocalEntriesToServer: () => Promise<SyncCounts>

  // Actions - Real-time Sync
  enableRealtimeSync: () => Promise<boolean>
  disableRealtimeSync: () => void
  addEntryFromSync: (entry: LogbookEntry) => void
  updateEntryFromSync: (entry: LogbookEntry) => void
  removeEntryFromSync: (entryId: string) => void
  mergeEntriesFromSync: (entries: LogbookEntry[]) => void

  // Actions - Piece Management
  updatePieceName: (
    oldPiece: { title: string; composer?: string },
    newPiece: { title: string; composer?: string }
  ) => Promise<number>

  // Actions - Duplicate Management
  cleanupDuplicates: () => Promise<{
    duplicatesRemoved: number
    report: {
      duplicates: DuplicateEntry[]
      summary: {
        totalEntries: number
        duplicatesFound: number
        highConfidence: number
        mediumConfidence: number
        lowConfidence: number
      }
    }
  }>
  getDuplicateReport: () => {
    duplicates: DuplicateEntry[]
    summary: {
      totalEntries: number
      duplicatesFound: number
      highConfidence: number
      mediumConfidence: number
      lowConfidence: number
    }
  }
}

// Local storage keys
const ENTRIES_KEY = 'mirubato:logbook:entries'
const GOALS_KEY = 'mirubato:logbook:goals'
const SCORE_METADATA_KEY = 'mirubato:logbook:scoreMetadata'
const DAMAGED_KEY = 'mirubato:logbook:damaged'

/**
 * Stands in for the confirmed `updatedAt` of an entry that another device
 * deleted while there was an unsent edit here. The server has to be asked.
 */
const DELETED_ELSEWHERE = 'deleted elsewhere'

const immediateLocalStorageWrite = (key: string, value: string) => {
  localStorage.setItem(key, value)
}

const LEGACY_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/i

/** Reads the forms in which any version of the app has stored a time. */
export function normalizeToIsoString(
  value?: string | number | null
): string | undefined {
  if (value === null || value === undefined) return undefined

  if (typeof value === 'number') {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
    return undefined
  }

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined

    let candidate = trimmed

    // Normalize strings that include a space before the timezone offset
    candidate = candidate.replace(/\s+([+-]\d{2}:?\d{2})$/, '$1')
    if (LEGACY_DATETIME_REGEX.test(trimmed)) {
      candidate = `${trimmed.replace(' ', 'T')}Z`
    }

    let date = new Date(candidate)
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString()
    }

    if (!trimmed.includes('T')) {
      date = new Date(trimmed.replace(' ', 'T'))
      if (!Number.isNaN(date.getTime())) {
        return date.toISOString()
      }
    }

    if (/^\d+$/.test(trimmed)) {
      // Legacy builds sometimes stored raw epoch milliseconds as strings
      const millis = Number(trimmed)
      if (!Number.isNaN(millis)) {
        const epochDate = new Date(millis)
        if (!Number.isNaN(epochDate.getTime())) {
          return epochDate.toISOString()
        }
      }
    }
  }

  return undefined
}

function sanitizeMetadata(
  metadata?: LogbookEntry['metadata']
): LogbookEntry['metadata'] {
  if (!metadata || typeof metadata !== 'object') {
    return { source: 'manual' }
  }

  const sanitized = Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value !== undefined)
  ) as LogEntryMetadata

  if (sanitized.planId && sanitized.planOccurrenceId) {
    sanitized.source = 'practice_plan'
  } else if (!sanitized.source) {
    sanitized.source = 'manual'
  }

  return sanitized
}

function sanitizeEntryForSync(entry: LogbookEntry): LogbookEntry {
  const cleanEntry = Object.fromEntries(
    Object.entries(entry).filter(([_, value]) => value !== undefined)
  ) as LogbookEntry

  const normalizedTimestamp =
    normalizeToIsoString(cleanEntry.timestamp) || cleanEntry.timestamp
  const normalizedCreatedAt =
    normalizeToIsoString(cleanEntry.createdAt) ||
    cleanEntry.createdAt ||
    normalizedTimestamp
  const normalizedUpdatedAt =
    normalizeToIsoString(cleanEntry.updatedAt) ||
    cleanEntry.updatedAt ||
    normalizedTimestamp

  // Normalize pieces with scoreIds
  const normalizedPieces =
    cleanEntry.pieces?.map(p => {
      if (!p) {
        return p
      }

      let scoreId: string | undefined
      if (typeof p.id === 'string' && p.id.trim()) {
        scoreId = normalizeExistingScoreId(p.id)
      } else if (p.title) {
        scoreId = generateNormalizedScoreId(p.title, p.composer)
      }

      return {
        ...p,
        id: scoreId,
        composer: p.composer || null,
        measures: p.measures || null,
        tempo: p.tempo || null,
      }
    }) || []

  // Normalize standalone scoreId if present
  let normalizedScoreId = cleanEntry.scoreId
  if (typeof normalizedScoreId === 'string' && normalizedScoreId.trim()) {
    const sanitized = normalizeExistingScoreId(normalizedScoreId)
    normalizedScoreId = sanitized || undefined
  }

  // Normalize scoreTitle/scoreComposer if present (backward compatibility)
  if (
    !normalizedScoreId &&
    cleanEntry.scoreTitle &&
    typeof cleanEntry.scoreTitle === 'string'
  ) {
    const scoreComposer =
      typeof cleanEntry.scoreComposer === 'string'
        ? cleanEntry.scoreComposer
        : ''
    normalizedScoreId = generateNormalizedScoreId(
      cleanEntry.scoreTitle,
      scoreComposer
    )
  }

  return {
    ...cleanEntry,
    timestamp: normalizedTimestamp,
    createdAt: normalizedCreatedAt,
    updatedAt: normalizedUpdatedAt,
    notes: cleanEntry.notes || null,
    mood: cleanEntry.mood || null,
    scoreId: normalizedScoreId || undefined,
    scoreTitle: cleanEntry.scoreTitle || undefined,
    scoreComposer: cleanEntry.scoreComposer || undefined,
    autoTracked: cleanEntry.autoTracked || undefined,
    pieces: normalizedPieces,
    techniques: cleanEntry.techniques || [],
    goalIds: cleanEntry.goalIds || [],
    tags: cleanEntry.tags || [],
    metadata: sanitizeMetadata(cleanEntry.metadata),
  }
}

// Helper to convert Map to sorted array
const mapToSortedArray = <T extends { createdAt: string }>(
  map: Map<string, T>
): T[] => {
  return Array.from(map.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  )
}

/** One entry that cannot be cleaned must not cost the others. */
const clean = (entry: LogbookEntry): LogbookEntry => {
  try {
    return sanitizeEntryForSync(entry)
  } catch (error) {
    console.error(`Could not clean entry ${entry.id}:`, error)
    return entry
  }
}

// Safe localStorage helpers for sync operations
const readEntriesFromDisk = (): Map<string, LogbookEntry> => {
  const raw = localStorage.getItem(ENTRIES_KEY)
  if (!raw) return new Map()
  try {
    const entries: LogbookEntry[] = JSON.parse(raw)
    return new Map(
      entries.filter(entry => entry?.id).map(entry => [entry.id, clean(entry)])
    )
  } catch (error) {
    // The next change writes over it, so keep it for a repair
    console.error('Failed to read entries from disk:', error)
    try {
      localStorage.setItem(DAMAGED_KEY, raw)
    } catch {
      // No room for it
    }
    return new Map(useLogbookStore.getState().entriesMap)
  }
}

const writeEntriesMapToDisk = (map: Map<string, LogbookEntry>): void => {
  immediateLocalStorageWrite(
    ENTRIES_KEY,
    JSON.stringify(Array.from(map.values()))
  )
}

// Helper specifically for sorting logbook entries by practice time
const sortEntriesByTimestamp = (entries: LogbookEntry[]): LogbookEntry[] => {
  return entries.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  )
}

const isOnline = (state: LogbookState): boolean =>
  !state.isLocalMode && Boolean(localStorage.getItem('auth-token'))

// Syncs run one after the other, so that each one knows what the last one sent
let lastSync: Promise<unknown> = Promise.resolve()
function afterLastSync<T>(sync: () => Promise<T>): Promise<T> {
  const result = lastSync.then(sync)
  lastSync = result.catch(() => {})
  return result
}

/** Requests use the token of whoever is signed in when they start. */
const checkAccount = (userId: string | null): void => {
  if (readUserId() !== userId) {
    throw new Error('Another account signed in during the sync')
  }
}

/**
 * Sends records. If the server refuses them as invalid, it refused all of them
 * for one, so the halves are sent separately to let the others through.
 */
async function sendRecords(
  userId: string | null,
  entries: Array<LogbookEntry | EntryDeletion>,
  goals: Goal[]
): Promise<{ rejected: SyncResult['rejected']; failed: Set<string> }> {
  const { syncApi } = await import('../api/sync')
  checkAccount(userId)
  try {
    const result = await syncApi.push({ changes: { entries, goals } })
    if (!result.success) throw new Error('The server did not save the changes')
    return { rejected: result.rejected ?? [], failed: new Set() }
  } catch (error) {
    const { response } = error as { response?: { status?: number } }
    if (response?.status !== 400) throw error
    if (entries.length + goals.length === 1) {
      const [{ id }] = [...entries, ...goals]
      console.error(`❌ The server refused ${id}:`, error)
      return { rejected: [], failed: new Set([id]) }
    }
    const middle = Math.ceil(entries.length / 2)
    const parts =
      entries.length > 1
        ? [
            await sendRecords(userId, entries.slice(0, middle), []),
            await sendRecords(userId, entries.slice(middle), goals),
          ]
        : entries.length === 1
          ? [
              await sendRecords(userId, entries, []),
              await sendRecords(userId, [], goals),
            ]
          : [
              await sendRecords(userId, [], goals.slice(0, 1)),
              await sendRecords(userId, [], goals.slice(1)),
            ]
    return {
      rejected: parts.flatMap(part => part.rejected ?? []),
      failed: new Set(parts.flatMap(part => [...part.failed])),
    }
  }
}

const get = () => useLogbookStore.getState()
const set = (state: Partial<LogbookState>) => useLogbookStore.setState(state)

/**
 * The stored logbook. What this page has in memory can be older, because
 * other tabs write to the same storage.
 */
const currentEntries = (): Map<string, LogbookEntry> =>
  localStorage.getItem(ENTRIES_KEY) === null
    ? new Map(get().entriesMap)
    : readEntriesFromDisk()

const currentGoals = (): Map<string, Goal> => {
  const stored = localStorage.getItem(GOALS_KEY)
  if (stored === null) return new Map(get().goalsMap)
  try {
    const goals: Goal[] = JSON.parse(stored)
    return new Map(goals.map(goal => [goal.id, goal]))
  } catch (error) {
    console.error('Failed to read goals from disk:', error)
    return new Map()
  }
}

const showEntries = (entriesMap: Map<string, LogbookEntry>): void =>
  set({
    entriesMap,
    entries: sortEntriesByTimestamp(Array.from(entriesMap.values())),
  })

const showGoals = (goalsMap: Map<string, Goal>): void =>
  set({ goalsMap, goals: mapToSortedArray(goalsMap) })

const saveEntries = (entriesMap: Map<string, LogbookEntry>): void => {
  // First, because this fails when the storage is full
  writeEntriesMapToDisk(entriesMap)
  showEntries(entriesMap)
}

/** Shows what another tab stored. */
export const showChangesOfOtherTab = ({ key }: Pick<StorageEvent, 'key'>) => {
  if (key === ENTRIES_KEY || key === null) showEntries(readEntriesFromDisk())
  if (key === GOALS_KEY || key === null) {
    showGoals(key === null ? new Map() : currentGoals())
  }
}

const pushInBackground = (): void => {
  if (!isOnline(get())) return
  get()
    .pushLocalEntriesToServer()
    .catch(error => {
      // The change is saved here, and is sent again later
      console.warn('⚠️ Could not send changes to the server yet:', error)
    })
}

// Whose events the live connection carries. It can outlive a sign-in.
let connectedAs: string | null = null
const isConnectionCurrent = (): boolean =>
  connectedAs === null || connectedAs === readUserId()

const sendEvent = (
  event: Omit<SyncEvent, 'timestamp'> & { timestamp?: string }
): void => {
  if (!get().isRealtimeSyncEnabled || !isConnectionCurrent()) return
  getWebSocketSync().send({ timestamp: new Date().toISOString(), ...event })
}

/** Takes over copies from the server that are newer, and returns those. */
const takeOver = (
  incoming: LogbookEntry[],
  { evenIfOlder = false } = {}
): LogbookEntry[] => {
  const entriesMap = currentEntries()
  const deletions = readDeletions()
  const time = (entry: LogbookEntry) => new Date(entry.updatedAt).getTime()

  const taken = incoming.map(clean).filter(entry => {
    // The server decides about a deletion that it doesn't know yet, unless
    // the edit is so much newer that it stays in any case
    const deletedAt = Date.parse(deletions[entry.id])
    if (!evenIfOlder && time(entry) <= deletedAt + DELETION_TOLERANCE) {
      return false
    }
    const existing = entriesMap.get(entry.id)
    return evenIfOlder || !existing || time(entry) > time(existing)
  })
  if (taken.length === 0) return []

  for (const entry of taken) entriesMap.set(entry.id, entry)
  saveEntries(entriesMap)
  removeDeletions(taken.map(entry => entry.id))
  updateSynced(synced => {
    for (const entry of taken) synced.entries[entry.id] = entry.updatedAt
  })
  return taken
}

const pullAndPush = async (userId: string | null): Promise<SyncCounts> => {
  const { syncApi } = await import('../api/sync')
  checkAccount(userId)
  const before = currentEntries()
  const pulled: SyncData = await syncApi.pull()
  checkAccount(userId)
  const copies = new Map(
    (pulled.entries ?? []).map(entry => [entry.id, clean(entry)])
  )
  // Deleted during the fetch, so this copy may be out of date
  const now = currentEntries()
  for (const id of before.keys()) if (!now.has(id)) copies.delete(id)
  try {
    takeOver([...copies.values()])
  } catch (error) {
    // The storage is full, but what is here can still reach the server
    console.error('Could not store the entries from the server:', error)
  }
  updateSynced(synced => {
    // What the server no longer has is sent again. It was deleted elsewhere
    // if the server refuses it, and it was lost there if not.
    for (const id of Object.keys(synced.entries)) synced.entries[id] = ''
    for (const [id, entry] of copies) synced.entries[id] = entry.updatedAt
  })
  set({ lastSyncTime: new Date() })
  return pushChanges(userId, copies)
}

const pushChanges = async (
  userId: string | null,
  serverCopies?: Map<string, LogbookEntry>
): Promise<SyncCounts> => {
  const entriesMap = currentEntries()
  const deletions = readDeletions()
  for (const [id, deletedAt] of Object.entries(deletions)) {
    const entry = entriesMap.get(id)
    if (!entry) continue
    if (Date.parse(entry.updatedAt) > Date.parse(deletedAt)) {
      // Imported again after its deletion
      delete deletions[id]
      removeDeletions([id])
    } else {
      entriesMap.delete(id)
      saveEntries(entriesMap)
    }
  }
  // Only goals that this page loaded; the stored ones may be out of date
  const goalsMap = new Map(
    [...currentGoals()].filter(([id]) => get().goalsMap.has(id))
  )
  const synced = readSynced()

  const entries = [...entriesMap.values()].filter(
    entry => synced.entries[entry.id] !== entry.updatedAt
  )
  const goals = [...goalsMap.values()].filter(
    goal => synced.goals[goal.id] !== goal.updatedAt
  )
  const deleted = Object.entries(deletions).map(([id, deletedAt]) => ({
    id,
    deletedAt,
  }))
  const count = entries.length + deleted.length + goals.length
  if (count === 0) return { pushed: 0, failed: 0 }
  updateSynced(synced => {
    for (const { id } of entries) {
      if (synced.entries[id] === DELETED_ELSEWHERE) synced.entries[id] = ''
    }
  })

  try {
    // In the form in which they are sent
    if (entries.length > 0) saveEntries(entriesMap)
  } catch (error) {
    console.error('Could not store the entries before sending them:', error)
  }
  console.log(
    `📤 Sending ${entries.length} entries, ${deleted.length} deletions, ${goals.length} goals`
  )
  const { rejected = [], failed } = await sendRecords(
    userId,
    [...entries, ...deleted],
    goals
  )
  const refused = new Map(
    rejected
      .filter(({ entityType }) => entityType === 'logbook_entry')
      .map(({ entityId, reason }) => [entityId, reason])
  )
  // Another tab may have switched the stored logbook to another account
  if ((readSynced().userId ?? userId) !== userId) {
    return { pushed: count - failed.size, failed: failed.size }
  }
  const latest = currentEntries()
  const isUnchanged = (entry: LogbookEntry) =>
    latest.get(entry.id)?.updatedAt === entry.updatedAt

  updateSynced(synced => {
    for (const entry of entries) {
      if (failed.has(entry.id)) continue
      if (refused.get(entry.id) === 'deleted') delete synced.entries[entry.id]
      else if (
        !refused.has(entry.id) &&
        synced.entries[entry.id] !== DELETED_ELSEWHERE
      ) {
        synced.entries[entry.id] = entry.updatedAt
      }
    }
    for (const goal of goals) {
      if (!failed.has(goal.id)) synced.goals[goal.id] = goal.updatedAt
    }
    for (const { id } of deleted) {
      if (!failed.has(id) && !refused.has(id)) delete synced.entries[id]
    }
  })

  const sentDeletions = readDeletions()
  for (const { id, deletedAt } of deleted) {
    if (!failed.has(id) && sentDeletions[id] === deletedAt) {
      delete sentDeletions[id]
    }
  }
  writeDeletions(sentDeletions)

  // Deleted on another device
  const gone = entries.filter(
    entry => refused.get(entry.id) === 'deleted' && isUnchanged(entry)
  )
  if (gone.length > 0) {
    for (const { id } of gone) latest.delete(id)
    saveEntries(latest)
  }

  // The server has a newer edit, of an entry or of one deleted here
  const outdated = [
    ...entries.filter(entry => isUnchanged(entry)),
    ...deleted.filter(({ id }) => !latest.has(id)),
  ].filter(({ id }) => refused.get(id) === 'stale')
  if (outdated.length > 0) {
    if (serverCopies) {
      takeOver(
        outdated.flatMap(({ id }) => serverCopies.get(id) ?? []),
        { evenIfOlder: true }
      )
    } else {
      await pullAndPush(userId)
    }
  }

  return { pushed: count - failed.size, failed: failed.size }
}

/** Runs a sync for the signed-in account, on that account's records only. */
const syncAccount = (
  sync: (userId: string | null) => Promise<SyncCounts>
): Promise<SyncCounts> =>
  afterLastSync(async () => {
    if (!isOnline(get())) return { pushed: 0, failed: 0 }
    const userId = readUserId()
    const switched = switchAccount(
      currentEntries(),
      currentGoals(),
      (entries, goals) => {
        saveEntries(entries)
        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(goals.values()))
        )
        showGoals(goals)
      }
    )
    if (switched) {
      // The live connection starts over for this account
      localStorage.removeItem('mirubato:lastSeq')
      localStorage.removeItem('mirubato:lastSyncTime')
    }
    if (get().isRealtimeSyncEnabled && !isConnectionCurrent()) {
      // What waits there belongs to the account before
      getWebSocketSync().resetOfflineQueue()
      get().disableRealtimeSync()
    }
    // Before anything can fail, so that they never go to the next account
    claim('entries', currentEntries().keys())
    claim('goals', currentGoals().keys())
    return switched ? pullAndPush(userId) : sync(userId)
  })

export const useLogbookStore = create<LogbookState>((set, get) => ({
  entriesMap: new Map(),
  goalsMap: new Map(),
  scoreMetadata: {},
  isLoading: false,
  error: null,
  searchQuery: '',
  isLocalMode: true, // Always start in local mode

  // Sync state (used by WebSocket sync)
  isSyncing: false,
  lastSyncTime: null,

  // Real-time sync state
  isRealtimeSyncEnabled: false,
  realtimeSyncStatus: 'disconnected',
  realtimeSyncError: null,
  webSocketInitialized: false,

  // Computed properties - these need to be regular properties that get updated
  entries: [],
  goals: [],

  loadEntries: async () => {
    set({ isLoading: true, error: null })

    try {
      // Always load from localStorage first
      const stored = localStorage.getItem(ENTRIES_KEY)
      const entries: LogbookEntry[] = stored ? JSON.parse(stored) : []

      // Load score metadata
      const storedMetadata = localStorage.getItem(SCORE_METADATA_KEY)
      const scoreMetadata = storedMetadata ? JSON.parse(storedMetadata) : {}

      // Convert array to Map for O(1) access
      const entriesMap = new Map(entries.map(entry => [entry.id, entry]))
      set({
        entriesMap,
        entries: sortEntriesByTimestamp(Array.from(entriesMap.values())),
        scoreMetadata,
        isLoading: false,
      })

      // No automatic sync - user controls when to sync
    } catch (error: unknown) {
      console.error('Failed to load entries:', error as Error)
      set({
        entriesMap: new Map(),
        error: 'Failed to load entries',
        isLoading: false,
      })
    }
  },

  createEntry: async entryData => {
    set({ error: null })

    try {
      // Always create locally first
      const entry: LogbookEntry = {
        ...entryData,
        id: nanoid(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        metadata: sanitizeMetadata(entryData.metadata),
      }

      // Cache score metadata if present
      let updatedScoreMetadata = get().scoreMetadata
      if (entry.scoreId && entry.scoreTitle) {
        updatedScoreMetadata = {
          ...updatedScoreMetadata,
          [entry.scoreId]: {
            title: entry.scoreTitle,
            composer: entry.scoreComposer,
          },
        }
        immediateLocalStorageWrite(
          SCORE_METADATA_KEY,
          JSON.stringify(updatedScoreMetadata)
        )
      }

      saveEntries(currentEntries().set(entry.id, entry))
      claim('entries', [entry.id])
      set({ scoreMetadata: updatedScoreMetadata })

      // Emit event for repertoire to handle goal linking
      // This avoids circular dependency between stores
      localEventBus.emit('PRACTICE_CREATED', { entry })

      pushInBackground()
      sendEvent({ type: 'ENTRY_CREATED', entry: sanitizeEntryForSync(entry) })

      return entry
    } catch (error: unknown) {
      set({ error: 'Failed to create entry' })
      throw error
    }
  },

  updateEntry: async (id, updates) => {
    set({ error: null })

    try {
      const entriesMap = currentEntries()
      const currentEntry = entriesMap.get(id)
      if (!currentEntry) {
        throw new Error('Entry not found')
      }

      const updatedEntry = {
        ...currentEntry,
        ...updates,
        updatedAt: nextEditTime({ ...currentEntry }),
      }
      saveEntries(entriesMap.set(id, updatedEntry))

      pushInBackground()
      sendEvent({
        type: 'ENTRY_UPDATED',
        entry: sanitizeEntryForSync(updatedEntry),
      })
    } catch (error: unknown) {
      const err = error as Error & {
        response?: { data?: { error?: string } }
      }
      set({ error: err.response?.data?.error || 'Failed to update entry' })
      throw error
    }
  },

  deleteEntry: async id => {
    set({ error: null })

    try {
      const entriesMap = currentEntries()
      const deletedAt = nextEditTime({ ...entriesMap.get(id) })
      entriesMap.delete(id)
      // First, so that a deletion is never saved without the note to send it
      writeDeletions({ ...readDeletions(), [id]: deletedAt })
      saveEntries(entriesMap)

      pushInBackground()
      sendEvent({
        type: 'ENTRY_DELETED',
        entryId: id,
        timestamp: deletedAt,
      })
    } catch (error: unknown) {
      const err = error as Error & {
        response?: { data?: { error?: string } }
      }
      set({ error: err.response?.data?.error || 'Failed to delete entry' })
      throw error
    }
  },

  importEntries: async imported => {
    // After a sync, an entry that is missing here was deleted and is wanted
    // back, so it gets a new time. Without one, the server may have a newer
    // copy or a deletion that this device does not know, so it keeps its own.
    let isInSync = false
    if (isOnline(get())) {
      try {
        await get().syncWithServer()
        isInSync = true
      } catch (error) {
        console.warn('Could not sync before the import:', error)
      }
    }
    const entriesMap = currentEntries()
    const deletions = readDeletions()
    for (const entry of imported) {
      if (!entry?.id || entriesMap.has(entry.id)) continue
      const updatedAt =
        isInSync || deletions[entry.id]
          ? nextEditTime({ updatedAt: deletions[entry.id] ?? entry.updatedAt })
          : entry.updatedAt
      entriesMap.set(entry.id, { ...clean(entry), updatedAt })
    }
    saveEntries(entriesMap)
    claim('entries', entriesMap.keys())
  },

  importGoals: imported => {
    const goalsMap = currentGoals()
    for (const goal of imported) {
      if (!goalsMap.has(goal.id)) goalsMap.set(goal.id, goal)
    }
    immediateLocalStorageWrite(
      GOALS_KEY,
      JSON.stringify([...goalsMap.values()])
    )
    showGoals(goalsMap)
    claim('goals', goalsMap.keys())
  },

  loadGoals: async () => {
    set({ error: null })

    try {
      if (get().isLocalMode) {
        // Load from localStorage
        const stored = localStorage.getItem(GOALS_KEY)
        const goals: Goal[] = stored ? JSON.parse(stored) : []
        const goalsMap = new Map(goals.map(goal => [goal.id, goal]))
        set({
          goalsMap,
          goals: mapToSortedArray(goalsMap),
        })
      } else {
        // Load from API
        const goals = await logbookApi.getGoals()
        const goalsMap = new Map(goals.map(goal => [goal.id, goal]))
        set({
          goalsMap,
          goals: mapToSortedArray(goalsMap),
        })

        immediateLocalStorageWrite(GOALS_KEY, JSON.stringify(goals))
        claim('goals', goalsMap.keys())
      }
    } catch (error: unknown) {
      const err = error as Error & {
        response?: { data?: { error?: string } }
      }
      set({ error: err.response?.data?.error || 'Failed to load goals' })
    }
  },

  createGoal: async goalData => {
    set({ error: null })

    try {
      if (get().isLocalMode) {
        // Create locally
        const goal: Goal = {
          ...goalData,
          id: nanoid(),
          progress: 0,
          linkedEntries: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }

        const newGoalsMap = new Map(get().goalsMap)
        newGoalsMap.set(goal.id, goal)
        set({
          goalsMap: newGoalsMap,
          goals: mapToSortedArray(newGoalsMap),
        })

        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(newGoalsMap.values()))
        )
      } else {
        // Create via API
        const goal = await logbookApi.createGoal(goalData)
        claim('goals', [goal.id])

        const newGoalsMap = new Map(get().goalsMap)
        newGoalsMap.set(goal.id, goal)
        set({
          goalsMap: newGoalsMap,
          goals: mapToSortedArray(newGoalsMap),
        })

        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(newGoalsMap.values()))
        )
      }
    } catch (error: unknown) {
      const err = error as Error & {
        response?: { data?: { error?: string } }
      }
      set({ error: err.response?.data?.error || 'Failed to create goal' })
      throw error
    }
  },

  updateGoal: async (id, updates) => {
    set({ error: null })

    try {
      const currentGoal = get().goalsMap.get(id)
      if (!currentGoal) {
        throw new Error('Goal not found')
      }

      if (get().isLocalMode) {
        // Update locally
        const updatedGoal = {
          ...currentGoal,
          ...updates,
          updatedAt: new Date().toISOString(),
        }

        const newGoalsMap = new Map(get().goalsMap)
        newGoalsMap.set(id, updatedGoal)
        set({
          goalsMap: newGoalsMap,
          goals: mapToSortedArray(newGoalsMap),
        })

        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(newGoalsMap.values()))
        )
      } else {
        // Update via API
        const updated = await logbookApi.updateGoal(id, updates)

        const newGoalsMap = new Map(get().goalsMap)
        newGoalsMap.set(id, updated)
        set({
          goalsMap: newGoalsMap,
          goals: mapToSortedArray(newGoalsMap),
        })

        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(newGoalsMap.values()))
        )
      }
    } catch (error: unknown) {
      const err = error as Error & {
        response?: { data?: { error?: string } }
      }
      set({ error: err.response?.data?.error || 'Failed to update goal' })
      throw error
    }
  },

  deleteGoal: async id => {
    set({ error: null })

    try {
      if (get().isLocalMode) {
        // Delete locally
        const newGoalsMap = new Map(get().goalsMap)
        newGoalsMap.delete(id)
        set({
          goalsMap: newGoalsMap,
          goals: mapToSortedArray(newGoalsMap),
        })

        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(newGoalsMap.values()))
        )
      } else {
        // Delete via API
        await logbookApi.deleteGoal(id)

        const newGoalsMap = new Map(get().goalsMap)
        newGoalsMap.delete(id)
        set({
          goalsMap: newGoalsMap,
          goals: mapToSortedArray(newGoalsMap),
        })

        immediateLocalStorageWrite(
          GOALS_KEY,
          JSON.stringify(Array.from(newGoalsMap.values()))
        )
      }
    } catch (error: unknown) {
      const err = error as Error & {
        response?: { data?: { error?: string } }
      }
      set({ error: err.response?.data?.error || 'Failed to delete goal' })
      throw error
    }
  },

  setSearchQuery: query => set({ searchQuery: query }),
  setLocalMode: isLocal => set({ isLocalMode: isLocal }),
  clearError: () => set({ error: null }),

  // Real-time sync methods
  enableRealtimeSync: async () => {
    try {
      set({ realtimeSyncError: null, realtimeSyncStatus: 'connecting' })

      const webSocketSync = getWebSocketSync()
      const state = get()

      // Only set up handlers if they don't already exist
      if (!state._wsHandlers) {
        const handlers = {
          entryCreated: (event: SyncEvent) => {
            if (event.entry && isConnectionCurrent()) {
              get().addEntryFromSync(event.entry)
            }
          },
          entryUpdated: (event: SyncEvent) => {
            if (event.entry && isConnectionCurrent()) {
              get().updateEntryFromSync(event.entry)
            }
          },
          entryDeleted: (event: SyncEvent) => {
            if (event.entryId && isConnectionCurrent()) {
              get().removeEntryFromSync(event.entryId)
            }
          },
          bulkSync: (event: SyncEvent) => {
            if (event.entries && isConnectionCurrent()) {
              get().mergeEntriesFromSync(event.entries)
              // Update last sync time after successful bulk sync
              set({ lastSyncTime: new Date() })
            }
          },
        }

        // Register handlers
        webSocketSync.on('ENTRY_CREATED', handlers.entryCreated)
        webSocketSync.on('ENTRY_UPDATED', handlers.entryUpdated)
        webSocketSync.on('ENTRY_DELETED', handlers.entryDeleted)
        webSocketSync.on('BULK_SYNC', handlers.bulkSync)

        // Store handler references
        set({ _wsHandlers: handlers })
      }

      usePlanningStore.getState().attachRealtimeHandlers(webSocketSync)

      // Get auth token and user info
      const authToken = localStorage.getItem('auth-token')
      const userStr = localStorage.getItem('mirubato:user')

      if (!authToken || !userStr) {
        throw new Error('Authentication required for real-time sync')
      }

      const user = JSON.parse(userStr)
      connectedAs = user.id
      const success = await webSocketSync.connect(user.id, authToken)

      if (success) {
        set({
          isRealtimeSyncEnabled: true,
          realtimeSyncStatus: 'connected',
          realtimeSyncError: null,
        })
        return true
      } else {
        throw new Error('Failed to connect to real-time sync')
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : 'Real-time sync failed'
      set({
        isRealtimeSyncEnabled: false,
        realtimeSyncStatus: 'disconnected',
        realtimeSyncError: errorMessage,
      })
      console.error('Failed to enable real-time sync:', error)
      return false
    }
  },

  disableRealtimeSync: () => {
    const webSocketSync = getWebSocketSync()
    const state = get()

    // Remove WebSocket event handlers if they exist
    if (state._wsHandlers) {
      webSocketSync.off('ENTRY_CREATED', state._wsHandlers.entryCreated!)
      webSocketSync.off('ENTRY_UPDATED', state._wsHandlers.entryUpdated!)
      webSocketSync.off('ENTRY_DELETED', state._wsHandlers.entryDeleted!)
      webSocketSync.off('BULK_SYNC', state._wsHandlers.bulkSync!)
      set({ _wsHandlers: undefined })
    }

    usePlanningStore.getState().detachRealtimeHandlers(webSocketSync)

    webSocketSync.disconnect()
    connectedAs = null
    set({
      isRealtimeSyncEnabled: false,
      realtimeSyncStatus: 'disconnected',
      realtimeSyncError: null,
      webSocketInitialized: false,
    })
  },

  addEntryFromSync: entry => {
    takeOver([entry])
  },

  updateEntryFromSync: entry => {
    takeOver([entry])
  },

  removeEntryFromSync: entryId => {
    const entriesMap = currentEntries()
    const entry = entriesMap.get(entryId)
    if (entry && entry.updatedAt !== readSynced().entries[entryId]) {
      // Edited here since. The server decides which of the two was later.
      updateSynced(synced => (synced.entries[entryId] = DELETED_ELSEWHERE))
      pushInBackground()
      return
    }
    if (entriesMap.delete(entryId)) saveEntries(entriesMap)
    removeDeletions([entryId])
    updateSynced(synced => delete synced.entries[entryId])
  },

  mergeEntriesFromSync: entries => {
    const taken = takeOver(entries)
    console.log(`📊 Took over ${taken.length} entries from sync`)
  },

  updatePieceName: async (oldPiece, newPiece) => {
    set({ error: null })

    try {
      console.log('[updatePieceName] Starting update:', {
        oldPiece,
        newPiece,
      })

      // Generate normalized scoreId for the old piece
      const oldScoreId = generateNormalizedScoreId(
        oldPiece.title,
        oldPiece.composer
      )

      // Update all entries locally first
      const updatedEntriesMap = currentEntries()
      const affectedEntryIds: string[] = []

      updatedEntriesMap.forEach((entry, id) => {
        let wasUpdated = false
        const updatedPieces = entry.pieces.map(piece => {
          // Generate normalized scoreId for each piece in the entry
          const pieceScoreId = generateNormalizedScoreId(
            piece.title,
            piece.composer
          )

          // Use normalized comparison
          if (isSameScore(oldScoreId, pieceScoreId)) {
            wasUpdated = true
            console.log(`[updatePieceName] Found matching piece in entry ${id}`)
            return {
              ...piece,
              title: newPiece.title,
              composer: newPiece.composer || null,
            }
          }
          return piece
        })

        if (wasUpdated) {
          affectedEntryIds.push(id)
          updatedEntriesMap.set(id, {
            ...entry,
            pieces: updatedPieces,
            updatedAt: nextEditTime({ ...entry }),
          })
        }
      })

      console.log(
        `[updatePieceName] Updated ${affectedEntryIds.length} entries locally`
      )

      saveEntries(updatedEntriesMap)

      // If online, update on server
      if (isOnline(get())) {
        try {
          console.log('[updatePieceName] Calling API to update server')
          // Call API to update pieces
          const serverUpdateCount = await logbookApi.updatePieceName(
            oldPiece,
            newPiece
          )
          console.log(
            `[updatePieceName] Server updated ${serverUpdateCount} entries`
          )
        } catch (apiError) {
          // If API fails, we still keep local changes
          console.error('Failed to update piece name on server:', apiError)
          set({
            error: 'Piece name updated locally. Will sync when online.',
          })
        }
        pushInBackground()
      }

      // Return the number of affected entries
      return affectedEntryIds.length
    } catch (error: unknown) {
      const err = error as { response?: { data?: { error?: string } } }
      set({
        error: err.response?.data?.error || 'Failed to update piece name',
      })
      throw error
    }
  },

  // Duplicate Management
  cleanupDuplicates: async () => {
    console.log('[LogbookStore] Starting duplicate cleanup...')

    const currentEntries = Array.from(get().entriesMap.values())
    const report = getDuplicateReport(currentEntries)

    if (report.summary.duplicatesFound === 0) {
      console.log('[LogbookStore] No duplicates found')
      return { duplicatesRemoved: 0, report }
    }

    // Remove duplicates and update store
    const cleanedEntries = removeDuplicates(currentEntries)
    const duplicatesRemoved = currentEntries.length - cleanedEntries.length

    // Update the entries map
    const newEntriesMap = new Map(
      cleanedEntries.map(entry => [entry.id, entry])
    )
    set({
      entriesMap: newEntriesMap,
      entries: sortEntriesByTimestamp(cleanedEntries),
    })

    // Update local storage
    immediateLocalStorageWrite(ENTRIES_KEY, JSON.stringify(cleanedEntries))

    console.log(`[LogbookStore] Removed ${duplicatesRemoved} duplicate entries`)
    console.log(`[LogbookStore] Kept ${cleanedEntries.length} unique entries`)

    return { duplicatesRemoved, report }
  },

  getDuplicateReport: () => {
    const currentEntries = Array.from(get().entriesMap.values())
    return getDuplicateReport(currentEntries)
  },

  // Initialize WebSocket sync for authenticated users
  initializeWebSocketSync: async () => {
    const state = get()

    // Don't initialize if already initialized, in local mode, or not authenticated
    if (
      state.webSocketInitialized ||
      state.isRealtimeSyncEnabled ||
      state.isLocalMode ||
      !localStorage.getItem('auth-token')
    ) {
      return
    }

    try {
      console.log('🔌 Initializing WebSocket sync...')
      const success = await get().enableRealtimeSync()

      if (success) {
        set({ webSocketInitialized: true })
        console.log('✅ WebSocket sync initialized successfully')
      } else {
        console.warn(
          '⚠️ WebSocket sync initialization failed, falling back to manual sync'
        )
        // WebSocket failed, user can still use manual sync
        set({ webSocketInitialized: false })
      }
    } catch (error) {
      console.error('❌ Error initializing WebSocket sync:', error)
      set({ webSocketInitialized: false })
    }
  },

  syncWithServer: () => syncAccount(pullAndPush),

  pushLocalEntriesToServer: () => syncAccount(userId => pushChanges(userId)),
}))

// Store references to handlers and timers for cleanup
let pieceDisassociatedHandler:
  | ((data: LocalEventData<'PIECE_DISSOCIATED'>) => void)
  | null = null
let windowFocusHandler: (() => void) | null = null
let windowBeforeUnloadHandler: (() => void) | null = null
let windowOnlineHandler: (() => void) | null = null
let windowStorageHandler: ((event: StorageEvent) => void) | null = null
let initializationTimer: NodeJS.Timeout | null = null

// Register event handler for piece dissociation from repertoire
// This handles updates when a piece is removed from repertoire but logs should be preserved
// Skip registration only in test environment
const isTestEnvironment =
  typeof process !== 'undefined' && process.env?.NODE_ENV === 'test'

if (!isTestEnvironment) {
  // Create handlers
  pieceDisassociatedHandler = ({
    updatedEntries,
  }: LocalEventData<'PIECE_DISSOCIATED'>) => {
    // Update store state with the modified entries
    useLogbookStore.setState({
      entriesMap: updatedEntries,
      entries: Array.from(updatedEntries.values()).sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      ),
    })

    // Preserve localStorage sync - write immediately
    const entries = Array.from(updatedEntries.values())
    localStorage.setItem('mirubato:logbook:entries', JSON.stringify(entries))
  }

  windowFocusHandler = () => {
    const store = useLogbookStore.getState()
    if (!store.isLocalMode && localStorage.getItem('auth-token')) {
      // Check if WebSocket is connected, reconnect if needed
      if (
        store.isRealtimeSyncEnabled &&
        store.realtimeSyncStatus === 'disconnected'
      ) {
        console.log('🔄 Window focused - reconnecting WebSocket...')
        store.enableRealtimeSync().catch(error => {
          console.warn('WebSocket reconnection failed:', error)
        })
      } else if (!store.isRealtimeSyncEnabled && !store.webSocketInitialized) {
        // Initialize WebSocket if not already done
        store.initializeWebSocketSync()
      }
    }
  }

  windowOnlineHandler = pushInBackground
  windowStorageHandler = showChangesOfOtherTab

  windowBeforeUnloadHandler = () => {
    const store = useLogbookStore.getState()
    if (store.isRealtimeSyncEnabled) {
      // Gracefully disconnect WebSocket
      store.disableRealtimeSync()
      console.log('🔌 WebSocket disconnected before unload')
    }
  }

  // Register handlers
  localEventBus.on('PIECE_DISSOCIATED', pieceDisassociatedHandler)
  window.addEventListener('focus', windowFocusHandler)
  window.addEventListener('beforeunload', windowBeforeUnloadHandler)
  window.addEventListener('online', windowOnlineHandler)
  window.addEventListener('storage', windowStorageHandler)

  // Initialize WebSocket sync when the store is initialized and user is authenticated
  if (localStorage.getItem('auth-token')) {
    initializationTimer = setTimeout(() => {
      const store = useLogbookStore.getState()
      if (!store.isLocalMode) {
        store.initializeWebSocketSync()
      }
    }, 1000) // Delay to ensure store is fully initialized
  }
}

// Export cleanup function for tests
export const cleanupLogbookStore = () => {
  // Clear timers
  if (initializationTimer) {
    clearTimeout(initializationTimer)
    initializationTimer = null
  }

  // Remove event listeners
  if (pieceDisassociatedHandler) {
    localEventBus.off('PIECE_DISSOCIATED', pieceDisassociatedHandler)
    pieceDisassociatedHandler = null
  }

  if (windowFocusHandler) {
    window.removeEventListener('focus', windowFocusHandler)
    windowFocusHandler = null
  }

  if (windowBeforeUnloadHandler) {
    window.removeEventListener('beforeunload', windowBeforeUnloadHandler)
    windowBeforeUnloadHandler = null
  }

  if (windowOnlineHandler) {
    window.removeEventListener('online', windowOnlineHandler)
    windowOnlineHandler = null
  }

  if (windowStorageHandler) {
    window.removeEventListener('storage', windowStorageHandler)
    windowStorageHandler = null
  }

  // Disconnect WebSocket if connected
  const store = useLogbookStore.getState()
  if (store.isRealtimeSyncEnabled) {
    store.disableRealtimeSync()
  }
}

// Expose cleanup for tests without importing from setup
declare global {
  var __cleanupLogbookStore: (() => void) | undefined
  var __logbookStoreLoaded: boolean | undefined
}

try {
  globalThis.__cleanupLogbookStore = cleanupLogbookStore
  globalThis.__logbookStoreLoaded = true
} catch {
  // noop
}
