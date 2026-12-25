import { create } from 'zustand'
import {
  repertoireApi,
  RepertoireStats,
  RepertoireItem,
} from '@/api/repertoire'
import { goalsApi, Goal, CreateGoalInput } from '@/api/goals'
import { logbookApi, LogbookEntry } from '@/api/logbook'
import { showToast } from '@/utils/toastManager'
import { nanoid } from 'nanoid'
import { nextEditTime } from '@mirubato/utils'
import i18n from 'i18next'
import { normalizeRepertoireIds } from '@/utils/migrations/normalizeRepertoireIds'
import { isRepertoireNormalizationComplete } from '@/utils/migrations/scoreIdNormalization'
import { normalizeExistingScoreId } from '@/utils/scoreIdNormalizer'
import { useAuthStore } from './authStore'
import { readUserId } from './logbookSyncState'
import {
  isPieceUnsent,
  notePieceAdded,
  notePieceChanged,
  notePieceRemoved,
  previousOwner,
  readPieces,
  syncPieces,
  takePiecesFor,
  toPieceInput,
  writePieces,
} from './pieceSync'
import { unsentChanges } from './unsentChanges'
import { getWebSocketSync, type SyncEvent } from '@/services/webSocketSync'
import { localEventBus } from '@/services/localEventBus'
import { getErrorMessage, parseJsonSafely } from '@/utils/typeGuards'
import { isPracticeEntry } from '@/utils/practiceEntries'

interface RepertoireStatus {
  planned: 'planned'
  learning: 'learning'
  polished: 'polished'
  dropped: 'dropped'
}

interface ScoreMetadata {
  id: string
  title: string
  composer: string
}

type RepertoireSortOption =
  | 'status-learning-first'
  | 'last-practiced'
  | 'most-practiced'
  | 'title-asc'
  | 'composer-asc'

interface RepertoireStore {
  // Repertoire state
  repertoire: Map<string, RepertoireItem>
  repertoireLoading: boolean
  repertoireError: string | null

  // Goals state
  goals: Map<string, Goal>
  goalsLoading: boolean
  goalsError: string | null

  // Score metadata cache
  scoreMetadataCache: Map<string, ScoreMetadata>

  // Local mode flag
  isLocalMode: boolean

  // WebSocket real-time sync state
  isRealtimeSyncEnabled: boolean
  realtimeSyncStatus:
    | 'connected'
    | 'connecting'
    | 'disconnected'
    | 'reconnecting'
  realtimeSyncError: string | null

  // Internal handler tracking (not exposed to consumers)
  _wsHandlers?: {
    pieceAdded?: (event: SyncEvent) => void
    pieceUpdated?: (event: SyncEvent) => void
    pieceRemoved?: (event: SyncEvent) => void
    pieceDissociated?: (event: SyncEvent) => void
    bulkSync?: (event: SyncEvent) => void
  }

  // Filters
  statusFilter: 'all' | keyof RepertoireStatus
  goalFilter: 'all' | 'active' | 'completed' | 'no_goals'
  searchQuery: string

  // Sort
  sortBy: RepertoireSortOption

  // Actions
  loadRepertoire: () => Promise<void>
  loadGoals: () => Promise<void>
  /** Adds goals from a file. Those that are here already stay as they are. */
  importGoals: (goals: Goal[]) => void
  addToRepertoire: (
    scoreId: string,
    status?: keyof RepertoireStatus
  ) => Promise<void>
  updateRepertoire: (
    scoreId: string,
    updates: Partial<RepertoireItem>
  ) => Promise<void>
  updateRepertoireStatus: (
    scoreId: string,
    status: RepertoireItem['status']
  ) => Promise<void>
  updateRepertoireNotes: (scoreId: string, notes: string) => Promise<void>
  removeFromRepertoire: (scoreId: string) => Promise<void>
  dissociatePieceFromRepertoire: (scoreId: string) => Promise<{
    preservedLogs: number
    pieceTitle: string
    pieceComposer: string
  }>
  getRepertoireStats: (scoreId: string) => Promise<RepertoireStats | null>

  // Goal actions
  createGoal: (goal: CreateGoalInput) => Promise<void>
  updateGoal: (id: string, updates: Partial<Goal>) => Promise<void>
  deleteGoal: (id: string) => Promise<void>
  trackGoalProgress: (
    id: string,
    value: number,
    notes?: string
  ) => Promise<void>

  // Filter actions
  setStatusFilter: (status: 'all' | keyof RepertoireStatus) => void
  setGoalFilter: (filter: 'all' | 'active' | 'completed' | 'no_goals') => void
  setSearchQuery: (query: string) => void
  setSortBy: (sort: RepertoireSortOption) => void

  // Helper functions
  getFilteredRepertoire: () => RepertoireItem[]
  getGoalsForScore: (scoreId: string) => Goal[]
  initializeGoalWithHistory: (
    scoreId: string,
    goalType: string
  ) => Promise<number>

  // Score metadata functions
  cacheScoreMetadata: (scoreId: string, metadata: ScoreMetadata) => void
  getScoreMetadata: (scoreId: string) => ScoreMetadata | undefined

  // Sync function
  setLocalMode: (isLocal: boolean) => void
  /** Sends what the account does not have yet, and fetches its pieces. */
  syncLocalData: () => Promise<void>

  // WebSocket real-time sync methods
  enableRealtimeSync: () => Promise<boolean>
  disableRealtimeSync: () => void

  // WebSocket sync event handlers (internal)
  addPieceFromSync: (item: RepertoireItem) => void
  updatePieceFromSync: (item: RepertoireItem) => void
  removePieceFromSync: (scoreId: string) => void
  dissociatePieceFromSync: (scoreId: string) => void
  mergePiecesFromSync: (items: RepertoireItem[]) => void

  // Link practice session to goals
  linkPracticeToGoals: (entry: LogbookEntry) => Promise<void>
}

const GOALS_KEY = 'mirubato:repertoire:goals'
const SCORE_METADATA_KEY = 'mirubato:repertoire:scoreMetadata'
const SORT_PREFERENCE_KEY = 'mirubato:repertoire:sortPreference'

/** The account that is signed in, once the server or the app has confirmed it. */
const signedInId = () =>
  useAuthStore.getState().isAuthenticated ? readUserId() : null

/** Goals that their account may lack. */
const unsentGoals = unsentChanges<Goal>('piece-goals')

/** Whether the server lacks goals of the current account. */
export const hasUnsentGoals = () => unsentGoals.list(readUserId()).length > 0

/** Goals name no owner, so they change over together with the pieces. */
function takeGoalsFor(userId: string): Map<string, Goal> | null {
  // Imported while signed out, so they belong to whoever signs in next
  const waiting = unsentGoals.list(null)
  unsentGoals.add(userId, waiting)
  unsentGoals.remove(null, waiting)

  const previousId = previousOwner()
  if (previousId === null || previousId === userId) return null
  const stored = localStorage.getItem(GOALS_KEY) ?? '[]'
  const isWaiting = new Set(waiting.map(({ id }) => id))
  unsentGoals.add(
    previousId,
    (parseJsonSafely<Goal[]>(stored) ?? []).filter(
      ({ id }) => !isWaiting.has(id)
    )
  )
  const own = unsentGoals.list(userId)
  localStorage.setItem(GOALS_KEY, JSON.stringify(own))
  return new Map(own.map(goal => [goal.id, goal]))
}

/** Pieces don't wait for goals, so a failure here is only noted in the log. */
async function sendLocalGoals(userId: string, goals: Goal[]): Promise<void> {
  if (goals.length === 0) return
  try {
    const { goals: serverGoals } = await goalsApi.list()
    const keyOf = (goal: Goal) => `${goal.title}-${goal.scoreId || 'no-score'}`
    const known = new Set(serverGoals.map(keyOf))
    for (const goal of goals) {
      if (readUserId() !== userId) return
      if (known.has(keyOf(goal))) {
        unsentGoals.remove(userId, [goal])
        continue
      }
      const { title, description, type, targetValue, targetDate } = goal
      const { scoreId, milestones } = goal
      await goalsApi.create({
        title,
        description,
        type,
        targetValue,
        targetDate,
        scoreId,
        milestones,
      })
      unsentGoals.remove(userId, [goal])
    }
  } catch (error) {
    console.warn('Could not send goals yet:', error)
  }
}

/**
 * Whether a change of a piece is made and noted here. That is so without a
 * connection, and while the server lacks an earlier change of the same piece,
 * which would otherwise arrive after this one.
 */
const isHandledHere = (scoreId: string) =>
  useRepertoireStore.getState().isLocalMode || isPieceUnsent(scoreId)

const sendIfOnline = () => {
  const { isLocalMode, syncLocalData } = useRepertoireStore.getState()
  if (isLocalMode) return
  syncLocalData().catch(error =>
    console.warn('Could not send the piece yet:', error)
  )
}

let syncing: { userId: string; promise: Promise<void> } | null = null

export const useRepertoireStore = create<RepertoireStore>((set, get) => ({
  // Initial state
  repertoire: new Map(),
  repertoireLoading: false,
  repertoireError: null,
  goals: new Map(),
  goalsLoading: false,
  goalsError: null,
  scoreMetadataCache: new Map(),
  isLocalMode: true, // Always start in local mode

  // WebSocket real-time sync state
  isRealtimeSyncEnabled: false,
  realtimeSyncStatus: 'disconnected',
  realtimeSyncError: null,

  statusFilter: 'all',
  goalFilter: 'all',
  searchQuery: '',
  sortBy:
    (localStorage.getItem(SORT_PREFERENCE_KEY) as RepertoireSortOption) ||
    'status-learning-first', // Default to showing learning pieces first

  // Load repertoire
  loadRepertoire: async () => {
    set({ repertoireLoading: true, repertoireError: null })

    try {
      // Run migration to normalize existing repertoire IDs (only if not already done)
      if (!isRepertoireNormalizationComplete()) {
        normalizeRepertoireIds()
        // The flag is set by the scoreIdNormalization migration
        // So we don't need to set it here
      }

      // Load score metadata cache
      const storedMetadata = localStorage.getItem(SCORE_METADATA_KEY)
      const metadataArray: ScoreMetadata[] = storedMetadata
        ? JSON.parse(storedMetadata)
        : []
      const metadataMap = new Map<string, ScoreMetadata>()
      metadataArray.forEach(metadata => {
        metadataMap.set(metadata.id, metadata)
      })

      // What is stored comes first, and the server's list follows
      set({
        repertoire: readPieces(),
        scoreMetadataCache: metadataMap,
        repertoireLoading: false,
        ...(signedInId() === null && { isLocalMode: true }),
      })
      get()
        .syncLocalData()
        .catch(error => console.warn('Could not sync the pieces:', error))
    } catch (error) {
      console.error('Error loading repertoire:', error)
      set({
        repertoire: new Map(),
        repertoireError: 'Failed to load repertoire',
        repertoireLoading: false,
      })
    }
  },

  // Add to repertoire
  addToRepertoire: async (scoreId: string, status?: keyof RepertoireStatus) => {
    try {
      const { repertoire } = get()
      const normalizedId = normalizeExistingScoreId(scoreId)

      // Adding it again would replace its status and notes
      if (repertoire.has(normalizedId)) {
        showToast(i18n.t('repertoire:alreadyAdded'), 'info')
        return
      }

      if (isHandledHere(normalizedId)) {
        // Create locally
        const newItem: RepertoireItem = {
          id: nanoid(),
          scoreId: normalizedId,
          status: status || 'planned',
          difficultyRating: undefined,
          personalNotes: undefined,
          referenceLinks: [],
          practiceCount: 0,
          totalPracticeTime: 0,
          lastPracticed: undefined,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }

        const newRepertoire = new Map(repertoire)
        newRepertoire.set(normalizedId, newItem)
        notePieceAdded(newItem)
        set({ repertoire: newRepertoire })
        writePieces(newRepertoire)
        sendIfOnline()

        showToast('Added to pieces', 'success')
      } else {
        // Use API
        const newItem = await repertoireApi.add({
          scoreId: normalizedId,
          status: status || 'planned',
        })
        set(state => {
          const newRepertoire = new Map(state.repertoire)
          // Ensure we use normalized ID as the key and in the item
          newRepertoire.set(normalizedId, { ...newItem, scoreId: normalizedId })
          return { repertoire: newRepertoire }
        })

        // Update localStorage
        writePieces(get().repertoire)

        showToast('Added to pieces', 'success')
      }
    } catch (error) {
      console.error('Error adding to repertoire:', error)
      showToast(
        getErrorMessage(error) || 'Failed to add to repertoire',
        'error'
      )
      throw error
    }
  },

  // Update repertoire
  updateRepertoire: async (
    scoreId: string,
    updates: Partial<RepertoireItem>
  ) => {
    try {
      const { repertoire, scoreMetadataCache } = get()
      const normalizedId = normalizeExistingScoreId(scoreId)
      const isLocal = isHandledHere(normalizedId)
      const existing = repertoire.get(normalizedId)
      if (!existing) throw new Error('Repertoire item not found')

      if (isLocal) {
        // Handle status change by creating a logbook entry
        if (
          updates.status !== undefined &&
          updates.status !== existing.status
        ) {
          // Get score metadata for the piece
          const metadata = scoreMetadataCache.get(normalizedId)

          // Import logbookStore dynamically to avoid circular dependency
          const { useLogbookStore } = await import('./logbookStore')
          const logbookStore = useLogbookStore.getState()

          // Create a logbook entry for the status change
          await logbookStore.createEntry({
            timestamp: new Date().toISOString(),
            duration: 0, // Not practice time
            type: 'status_change',
            scoreId: normalizedId,
            notes: `Status changed: ${existing.status} → ${updates.status}`,
            pieces: metadata
              ? [
                  {
                    title: metadata.title || normalizedId.split('-')[0],
                    composer: metadata.composer || normalizedId.split('-')[1],
                  },
                ]
              : [
                  {
                    title: normalizedId.split('-')[0],
                    composer: normalizedId.split('-')[1] || '',
                  },
                ],
            techniques: [],
            tags: [],
            mood: 'neutral',
            goalIds: [],
          })

          // No longer append status changes to personal notes
          // Status changes are now tracked as logbook entries
        }

        // Update locally
        const updatedItem = {
          ...existing,
          ...updates,
          updatedAt: Date.now(),
        }
        const newRepertoire = new Map(get().repertoire)
        newRepertoire.set(normalizedId, updatedItem)
        notePieceChanged(updatedItem, updates)
        set({ repertoire: newRepertoire })

        // Update localStorage
        writePieces(newRepertoire)
        sendIfOnline()
      } else {
        // Handle status change by creating a logbook entry (API mode)
        if (
          updates.status !== undefined &&
          updates.status !== existing.status
        ) {
          // Get score metadata for the piece
          const metadata = scoreMetadataCache.get(scoreId)

          // Import logbookStore dynamically to avoid circular dependency
          const { useLogbookStore } = await import('./logbookStore')
          const logbookStore = useLogbookStore.getState()

          // Create a logbook entry for the status change
          await logbookStore.createEntry({
            timestamp: new Date().toISOString(),
            duration: 0, // Not practice time
            type: 'status_change',
            scoreId: scoreId,
            notes: `Status changed: ${existing.status} → ${updates.status}`,
            pieces: metadata
              ? [
                  {
                    title: metadata.title || scoreId.split('-')[0],
                    composer: metadata.composer || scoreId.split('-')[1],
                  },
                ]
              : [
                  {
                    title: scoreId.split('-')[0],
                    composer: scoreId.split('-')[1] || '',
                  },
                ],
            techniques: [],
            tags: [],
            mood: 'neutral',
            goalIds: [],
          })
        }

        await repertoireApi.update(scoreId, toPieceInput(updates))

        // Update local state with merged data
        const updatedItem = {
          ...existing,
          ...updates,
          updatedAt: Date.now(),
        }

        set(state => {
          const newRepertoire = new Map(state.repertoire)
          newRepertoire.set(scoreId, updatedItem)
          return { repertoire: newRepertoire }
        })

        // Update localStorage
        writePieces(get().repertoire)
      }
      showToast('Repertoire updated', 'success')
    } catch (error) {
      console.error('Error updating repertoire:', error)
      showToast(
        getErrorMessage(error) || 'Failed to update repertoire',
        'error'
      )
      throw error
    }
  },

  updateRepertoireStatus: async (
    scoreId: string,
    status: RepertoireItem['status']
  ) => {
    return get().updateRepertoire(scoreId, { status })
  },

  updateRepertoireNotes: async (scoreId: string, notes: string) => {
    return get().updateRepertoire(scoreId, { personalNotes: notes })
  },

  // Remove from repertoire
  removeFromRepertoire: async (scoreId: string) => {
    try {
      const { repertoire } = get()
      const normalizedId = normalizeExistingScoreId(scoreId)
      const isLocal = isHandledHere(normalizedId)

      if (isLocal) {
        // Remove locally
        const newRepertoire = new Map(repertoire)
        newRepertoire.delete(normalizedId)
        set({ repertoire: newRepertoire })

        // Update localStorage
        writePieces(newRepertoire)

        notePieceRemoved(normalizedId, 'remove')
        sendIfOnline()
      } else {
        // Use API with timeout protection
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('API request timeout')), 15000) // 15 second timeout
        })

        await Promise.race([repertoireApi.remove(normalizedId), timeoutPromise])

        // Remove from local state immediately for responsive UI
        set(state => {
          const newRepertoire = new Map(state.repertoire)
          newRepertoire.delete(normalizedId)
          return { repertoire: newRepertoire }
        })

        // Update localStorage
        writePieces(get().repertoire)
      }
      showToast('Removed from repertoire', 'success')
    } catch (error) {
      console.error('Error removing from repertoire:', error)
      showToast(
        getErrorMessage(error) || 'Failed to remove from repertoire',
        'error'
      )
      throw error
    }
  },

  // Dissociate piece from repertoire while preserving practice logs
  dissociatePieceFromRepertoire: async (scoreId: string) => {
    try {
      const { repertoire, scoreMetadataCache } = get()
      const normalizedId = normalizeExistingScoreId(scoreId)
      const isLocal = isHandledHere(normalizedId)
      const item = repertoire.get(normalizedId)

      if (!item) {
        throw new Error('Piece not found in repertoire')
      }

      // Get piece metadata for the response
      const metadata = scoreMetadataCache.get(normalizedId)
      let pieceTitle = 'Unknown Piece'
      let pieceComposer = ''

      if (metadata) {
        pieceTitle = metadata.title
        pieceComposer = metadata.composer || ''
      } else if (scoreId.includes('-')) {
        // Parse from normalized scoreId format
        const parts = scoreId.split('-')
        if (parts.length >= 2) {
          pieceTitle = parts[0]
            .split('-')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ')
          pieceComposer = parts
            .slice(1)
            .join('-')
            .split('-')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ')
        }
      }

      if (isLocal) {
        // For localStorage mode, we need to update logbook entries
        // We now use events to avoid circular dependency

        // Get current entries from localStorage directly to avoid importing logbookStore
        const storedEntries = localStorage.getItem('mirubato:logbook:entries')
        const entries = storedEntries
          ? parseJsonSafely<LogbookEntry[]>(storedEntries) || []
          : []

        // Count how many logs will be affected
        const entriesWithScore = entries.filter(
          entry => entry.scoreId === scoreId
        )

        // Update logbook entries to remove scoreId and embed piece data
        const entriesMap = new Map(entries.map(e => [e.id, e]))
        const updatedEntries = new Map(entriesMap)

        entriesWithScore.forEach(entry => {
          const updatedEntry = {
            ...entry,
            updatedAt: nextEditTime({ ...entry }),
            scoreId: undefined, // Remove scoreId reference
            scoreTitle: pieceTitle,
            scoreComposer: pieceComposer,
            pieces: entry.pieces?.length
              ? entry.pieces
              : [
                  {
                    title: pieceTitle,
                    composer: pieceComposer,
                  },
                ],
          }
          // Remove undefined scoreId property
          delete (updatedEntry as { [key: string]: unknown }).scoreId
          updatedEntries.set(entry.id, updatedEntry)
        })

        notePieceRemoved(normalizedId, 'dissociate')

        // Emit event for logbook store to handle its own state update
        // This maintains separation of concerns and avoids circular dependency
        localEventBus.emit('PIECE_DISSOCIATED', {
          scoreId,
          updatedEntries,
          pieceTitle,
          pieceComposer,
        })

        // Remove from repertoire locally
        const newRepertoire = new Map(repertoire)
        newRepertoire.delete(normalizedId)
        set({ repertoire: newRepertoire })

        // Update localStorage
        writePieces(newRepertoire)
        sendIfOnline()

        if (entriesWithScore.length > 0) {
          showToast(
            i18n.t('repertoire:dissociateSuccessWithLogs', {
              count: entriesWithScore.length,
            }),
            'success'
          )
        } else {
          showToast(i18n.t('repertoire:dissociateSuccess'), 'success')
        }

        return {
          preservedLogs: entriesWithScore.length,
          pieceTitle,
          pieceComposer,
        }
      } else {
        // Use API for authenticated users with timeout protection
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('API request timeout')), 15000) // 15 second timeout
        })

        const result = await Promise.race([
          repertoireApi.dissociate(scoreId),
          timeoutPromise,
        ])

        // Remove from local state immediately for responsive UI
        set(state => {
          const newRepertoire = new Map(state.repertoire)
          newRepertoire.delete(scoreId)
          return { repertoire: newRepertoire }
        })

        // Update localStorage
        writePieces(get().repertoire)

        if (result.preservedLogs > 0) {
          showToast(
            i18n.t('repertoire:dissociateSuccessWithLogs', {
              count: result.preservedLogs,
            }),
            'success'
          )
        } else {
          showToast(i18n.t('repertoire:dissociateSuccess'), 'success')
        }
        return result
      }
    } catch (error) {
      console.error('Error dissociating piece from repertoire:', error)
      showToast(
        getErrorMessage(error) || 'Failed to dissociate piece from repertoire',
        'error'
      )
      throw error
    }
  },

  // Get stats
  getRepertoireStats: async (scoreId: string) => {
    try {
      const { isLocalMode } = get()
      const normalizedId = normalizeExistingScoreId(scoreId)

      if (isLocalMode) {
        // Return local stats
        const item = get().repertoire.get(normalizedId)
        if (!item) return null

        return {
          repertoire: item,
          stats: {
            practiceCount: item.practiceCount || 0,
            totalPracticeTime: item.totalPracticeTime || 0,
            avgSessionDuration:
              item.totalPracticeTime && item.practiceCount
                ? Math.round(item.totalPracticeTime / item.practiceCount)
                : 0,
            lastPracticed: item.lastPracticed,
            firstPracticed: undefined,
            recentSessions: [],
          },
        }
      } else {
        // Use API
        return await repertoireApi.getStats(scoreId)
      }
    } catch (error) {
      console.error('Error getting repertoire stats:', error)
      return null
    }
  },

  // Load goals
  loadGoals: async () => {
    set({ goalsLoading: true, goalsError: null })
    try {
      // Always load from localStorage first
      const stored = localStorage.getItem(GOALS_KEY)
      const goals: Goal[] = stored ? JSON.parse(stored) : []

      // Convert array to Map
      const goalsMap = new Map<string, Goal>()
      goals.forEach(goal => {
        goalsMap.set(goal.id, goal)
      })
      set({ goals: goalsMap, goalsLoading: false })

      // If user is authenticated, sync in background
      const { isAuthenticated } = useAuthStore.getState()
      const token = localStorage.getItem('auth-token')
      if (token && isAuthenticated) {
        goalsApi
          .list()
          .then(({ goals: serverGoals }) => {
            const newGoalsMap = new Map<string, Goal>()
            serverGoals.forEach(goal => {
              newGoalsMap.set(goal.id, goal)
            })
            for (const goal of unsentGoals.list(readUserId())) {
              newGoalsMap.set(goal.id, goal)
            }
            set({ goals: newGoalsMap })

            // Update localStorage
            localStorage.setItem(
              GOALS_KEY,
              JSON.stringify([...newGoalsMap.values()])
            )
          })
          .catch(err => {
            console.warn('Background goals sync failed:', err)
            // Keep using local data
          })
      }
    } catch (error) {
      console.error('Error loading goals:', error)
      set({
        goals: new Map(),
        goalsError: 'Failed to load goals',
        goalsLoading: false,
      })
    }
  },

  importGoals: imported => {
    const stored = localStorage.getItem(GOALS_KEY) ?? '[]'
    const goals = new Map(
      (parseJsonSafely<Goal[]>(stored) ?? []).map(goal => [goal.id, goal])
    )
    const added = imported.filter(({ id }) => !goals.has(id))
    for (const goal of added) goals.set(goal.id, goal)
    if (!unsentGoals.add(readUserId(), added)) {
      throw new Error('No room for the goals')
    }
    localStorage.setItem(GOALS_KEY, JSON.stringify([...goals.values()]))
    set({ goals })
  },

  // Create goal
  createGoal: async (goalInput: CreateGoalInput) => {
    try {
      const { isLocalMode, goals, initializeGoalWithHistory } = get()

      // Calculate initial value from historical practice
      let initialValue = 0
      if (goalInput.scoreId && goalInput.type === 'practice_time') {
        initialValue = await initializeGoalWithHistory(
          goalInput.scoreId,
          goalInput.type
        )
      }

      if (isLocalMode) {
        // Create locally
        const newGoal: Goal = {
          ...goalInput,
          id: nanoid(),
          currentValue: initialValue,
          status: 'active',
          relatedSessions: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }

        const newGoals = new Map(goals)
        newGoals.set(newGoal.id, newGoal)
        set({ goals: newGoals })

        // Update localStorage
        const goalsArray = Array.from(newGoals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))

        showToast('Goal created', 'success')
      } else {
        // Use API
        const newGoal = await goalsApi.create(goalInput)
        set(state => {
          const newGoals = new Map(state.goals)
          newGoals.set(newGoal.id, newGoal)
          return { goals: newGoals }
        })

        // Update localStorage
        const goalsArray = Array.from(get().goals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))

        showToast('Goal created', 'success')
      }
    } catch (error) {
      console.error('Error creating goal:', error)
      showToast(getErrorMessage(error) || 'Failed to create goal', 'error')
      throw error
    }
  },

  // Update goal
  updateGoal: async (id: string, updates: Partial<Goal>) => {
    try {
      const { isLocalMode, goals } = get()
      const existing = goals.get(id)
      if (!existing) throw new Error('Goal not found')

      if (isLocalMode) {
        // Update locally
        const updatedGoal = {
          ...existing,
          ...updates,
          updatedAt: Date.now(),
        }
        const newGoals = new Map(goals)
        newGoals.set(id, updatedGoal)
        set({ goals: newGoals })

        // Update localStorage
        const goalsArray = Array.from(newGoals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))
      } else {
        // Use API
        await goalsApi.update(id, updates)

        // Update local state with merged data
        const updatedGoal = {
          ...existing,
          ...updates,
          updatedAt: Date.now(),
        }

        set(state => {
          const newGoals = new Map(state.goals)
          newGoals.set(id, updatedGoal)
          return { goals: newGoals }
        })

        // Update localStorage
        const goalsArray = Array.from(get().goals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))
      }
      showToast('Goal updated', 'success')
    } catch (error) {
      console.error('Error updating goal:', error)
      showToast(getErrorMessage(error) || 'Failed to update goal', 'error')
      throw error
    }
  },

  // Delete goal
  deleteGoal: async (id: string) => {
    try {
      const { isLocalMode, goals } = get()

      if (isLocalMode) {
        // Delete locally
        const newGoals = new Map(goals)
        newGoals.delete(id)
        set({ goals: newGoals })

        // Update localStorage
        const goalsArray = Array.from(newGoals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))
      } else {
        // Use API
        await goalsApi.delete(id)
        set(state => {
          const newGoals = new Map(state.goals)
          newGoals.delete(id)
          return { goals: newGoals }
        })

        // Update localStorage
        const goalsArray = Array.from(get().goals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))
      }
      showToast('Goal deleted', 'success')
    } catch (error) {
      console.error('Error deleting goal:', error)
      showToast(getErrorMessage(error) || 'Failed to delete goal', 'error')
      throw error
    }
  },

  // Track progress
  trackGoalProgress: async (id: string, value: number, notes?: string) => {
    try {
      const { isLocalMode, goals } = get()
      const goal = goals.get(id)
      if (!goal) throw new Error('Goal not found')

      if (isLocalMode) {
        // Update locally
        const newValue = (goal.currentValue || 0) + value
        const completed = goal.targetValue && newValue >= goal.targetValue
        const updatedGoal = {
          ...goal,
          currentValue: newValue,
          relatedSessions: (goal.relatedSessions || 0) + 1,
          status: completed ? ('completed' as const) : goal.status,
          updatedAt: Date.now(),
        }
        const newGoals = new Map(goals)
        newGoals.set(id, updatedGoal)
        set({ goals: newGoals })

        // Update localStorage
        const goalsArray = Array.from(newGoals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))

        if (completed) {
          showToast('🎉 Goal completed!', 'success')
        } else {
          showToast('Progress tracked', 'success')
        }
      } else {
        // Use API
        const result = await goalsApi.trackProgress(id, { value, notes })
        set(state => {
          const newGoals = new Map(state.goals)
          const goal = newGoals.get(id)
          if (goal) {
            newGoals.set(id, {
              ...goal,
              currentValue: result.currentValue,
              status: result.status,
            })
          }
          return { goals: newGoals }
        })

        // Update localStorage
        const goalsArray = Array.from(get().goals.values())
        localStorage.setItem(GOALS_KEY, JSON.stringify(goalsArray))

        if (result.completed) {
          showToast('🎉 Goal completed!', 'success')
        } else {
          showToast('Progress tracked', 'success')
        }
      }
    } catch (error) {
      console.error('Error tracking progress:', error)
      showToast(getErrorMessage(error) || 'Failed to track progress', 'error')
      throw error
    }
  },

  setLocalMode: isLocal => set({ isLocalMode: isLocal }),

  syncLocalData: async () => {
    const userId = signedInId()
    if (!userId) return
    if (syncing?.userId === userId) return syncing.promise

    const sync = async () => {
      const goals = takeGoalsFor(userId) ?? get().goals
      set({ goals, repertoire: takePiecesFor(userId) })
      const pieces = await syncPieces(userId, () => get().repertoire)
      if (!pieces) return
      const wasLocalMode = get().isLocalMode
      writePieces(pieces)
      set({ repertoire: pieces, isLocalMode: false })
      const toSend = new Map(wasLocalMode ? get().goals : [])
      for (const goal of unsentGoals.list(userId)) toSend.set(goal.id, goal)
      await sendLocalGoals(userId, [...toSend.values()])
    }
    const promise = sync().finally(() => {
      if (syncing?.promise === promise) syncing = null
    })
    syncing = { userId, promise }
    return promise
  },

  // Filters
  setStatusFilter: status => set({ statusFilter: status }),
  setGoalFilter: filter => set({ goalFilter: filter }),
  setSearchQuery: query => set({ searchQuery: query }),
  setSortBy: sort => {
    localStorage.setItem(SORT_PREFERENCE_KEY, sort)
    set({ sortBy: sort })
  },

  // Get filtered repertoire
  getFilteredRepertoire: () => {
    const { repertoire, statusFilter, goalFilter, goals } = get()
    let items = Array.from(repertoire.values())

    // Filter by status
    if (statusFilter !== 'all') {
      items = items.filter(item => item.status === statusFilter)
    }

    // Filter by goals
    if (goalFilter !== 'all') {
      const scoreGoals = new Map<string, Goal[]>()
      goals.forEach(goal => {
        if (goal.scoreId) {
          const existing = scoreGoals.get(goal.scoreId) || []
          scoreGoals.set(goal.scoreId, [...existing, goal])
        }
      })

      if (goalFilter === 'no_goals') {
        items = items.filter(item => !scoreGoals.has(item.scoreId))
      } else {
        items = items.filter(item => {
          const itemGoals = scoreGoals.get(item.scoreId) || []
          if (goalFilter === 'active') {
            return itemGoals.some(g => g.status === 'active')
          } else if (goalFilter === 'completed') {
            return itemGoals.some(g => g.status === 'completed')
          }
          return false
        })
      }
    }

    // Don't sort here - sorting will be done in RepertoireView
    // where we have access to enriched data (scoreTitle, scoreComposer)
    return items
  },

  // Get goals for a specific score
  getGoalsForScore: (scoreId: string) => {
    const { goals } = get()
    return Array.from(goals.values()).filter(goal => goal.scoreId === scoreId)
  },

  // Initialize goal with historical practice data
  initializeGoalWithHistory: async (scoreId: string, goalType: string) => {
    if (goalType !== 'practice_time') return 0

    try {
      // Try to get practice history from logbook
      const allEntries = await logbookApi.getEntries()
      const entries = allEntries.filter(
        entry => entry.scoreId === scoreId && isPracticeEntry(entry)
      )

      // Calculate total practice time
      const totalMinutes = entries.reduce(
        (sum: number, entry: LogbookEntry) => {
          return sum + (entry.duration || 0)
        },
        0
      )

      return totalMinutes
    } catch (error) {
      console.warn('Failed to load practice history for goal:', error)
      return 0
    }
  },

  // Cache score metadata
  cacheScoreMetadata: (scoreId: string, metadata: ScoreMetadata) => {
    const { scoreMetadataCache } = get()
    const newCache = new Map(scoreMetadataCache)
    newCache.set(scoreId, metadata)
    set({ scoreMetadataCache: newCache })

    // Save to localStorage
    const cacheArray = Array.from(newCache.values())
    localStorage.setItem(SCORE_METADATA_KEY, JSON.stringify(cacheArray))
  },

  // Get score metadata
  getScoreMetadata: (scoreId: string) => {
    const { scoreMetadataCache } = get()
    return scoreMetadataCache.get(scoreId)
  },

  // Link practice session to goals
  linkPracticeToGoals: async (entry: LogbookEntry) => {
    const { goals } = get()

    // Check if entry has a scoreId
    if (!entry.scoreId) return

    // Status changes are history, not progress toward a practice goal
    if (!isPracticeEntry(entry)) return

    // Get goals for this score
    const scoreGoals = Array.from(goals.values()).filter(
      goal => goal.scoreId === entry.scoreId && goal.status === 'active'
    )

    // Update practice time goals
    for (const goal of scoreGoals) {
      if (goal.type === 'practice_time' && entry.duration) {
        try {
          await get().trackGoalProgress(
            goal.id,
            entry.duration,
            entry.notes || undefined
          )
        } catch (error) {
          console.warn('Failed to update goal progress:', error)
        }
      }
    }
  },

  // WebSocket real-time sync methods
  enableRealtimeSync: async () => {
    try {
      set({ realtimeSyncError: null, realtimeSyncStatus: 'connecting' })

      const webSocketSync = getWebSocketSync()
      const state = get()

      // Only set up handlers if they don't already exist
      if (!state._wsHandlers) {
        const handlers = {
          pieceAdded: (event: SyncEvent) => {
            if (event.piece) {
              get().addPieceFromSync(event.piece as RepertoireItem)
            }
          },
          pieceUpdated: (event: SyncEvent) => {
            if (event.piece) {
              get().updatePieceFromSync(event.piece as RepertoireItem)
            }
          },
          pieceRemoved: (event: SyncEvent) => {
            if (event.scoreId) {
              get().removePieceFromSync(event.scoreId)
            }
          },
          pieceDissociated: (event: SyncEvent) => {
            if (event.scoreId) {
              get().dissociatePieceFromSync(event.scoreId)
            }
          },
          bulkSync: (event: SyncEvent) => {
            if (event.pieces) {
              get().mergePiecesFromSync(event.pieces as RepertoireItem[])
            }
          },
        }

        // Register handlers
        webSocketSync.on('PIECE_ADDED', handlers.pieceAdded)
        webSocketSync.on('PIECE_UPDATED', handlers.pieceUpdated)
        webSocketSync.on('PIECE_REMOVED', handlers.pieceRemoved)
        webSocketSync.on('PIECE_DISSOCIATED', handlers.pieceDissociated)
        webSocketSync.on('REPERTOIRE_BULK_SYNC', handlers.bulkSync)

        // Store handler references
        set({ _wsHandlers: handlers })
      }

      // Connect with auth
      const authToken = localStorage.getItem('auth-token')
      const userStr = localStorage.getItem('mirubato:user')

      if (!authToken || !userStr) {
        throw new Error('Authentication required for real-time sync')
      }

      const user = JSON.parse(userStr)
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
      console.error('Failed to enable repertoire real-time sync:', error)
      return false
    }
  },

  disableRealtimeSync: () => {
    const webSocketSync = getWebSocketSync()
    const state = get()

    // Remove WebSocket event handlers if they exist
    if (state._wsHandlers) {
      webSocketSync.off('PIECE_ADDED', state._wsHandlers.pieceAdded!)
      webSocketSync.off('PIECE_UPDATED', state._wsHandlers.pieceUpdated!)
      webSocketSync.off('PIECE_REMOVED', state._wsHandlers.pieceRemoved!)
      webSocketSync.off(
        'PIECE_DISSOCIATED',
        state._wsHandlers.pieceDissociated!
      )
      webSocketSync.off('REPERTOIRE_BULK_SYNC', state._wsHandlers.bulkSync!)
      set({ _wsHandlers: undefined })
    }

    webSocketSync.disconnect()
    set({
      isRealtimeSyncEnabled: false,
      realtimeSyncStatus: 'disconnected',
      realtimeSyncError: null,
    })
  },

  // WebSocket sync event handlers (internal)
  addPieceFromSync: (item: RepertoireItem) => {
    const normalizedId = normalizeExistingScoreId(item.scoreId)

    // Start with in-memory map, but hydrate from disk if empty
    let newRepertoire = new Map(get().repertoire)
    if (newRepertoire.size === 0) {
      // Memory is empty, hydrate from disk to avoid losing data
      newRepertoire = readPieces()
    }

    // Check if we already have this piece and if incoming is newer (LWW)
    const existingPiece = newRepertoire.get(normalizedId)
    if (existingPiece) {
      // Only update if incoming is newer
      if (
        new Date(item.updatedAt || 0).getTime() <=
        new Date(existingPiece.updatedAt || 0).getTime()
      ) {
        return // Local piece is newer, ignore
      }
    }

    // Add or update with normalized ID
    newRepertoire.set(normalizedId, { ...item, scoreId: normalizedId })
    set({ repertoire: newRepertoire })

    // Persist to localStorage by merging with existing disk data
    const diskMap = readPieces()
    diskMap.set(normalizedId, { ...item, scoreId: normalizedId })
    writePieces(diskMap) // Use immediate write for sync operations

    // Show toast notification if it's a new piece
    if (!existingPiece) {
      console.log(
        '✨ New repertoire piece synced from another device:',
        item.scoreId
      )
    }
  },

  updatePieceFromSync: (item: RepertoireItem) => {
    const normalizedId = normalizeExistingScoreId(item.scoreId)

    // Start with in-memory map, but hydrate from disk if empty
    let newRepertoire = new Map(get().repertoire)
    if (newRepertoire.size === 0) {
      // Memory is empty, hydrate from disk to avoid losing data
      newRepertoire = readPieces()
    }

    // Only update if the incoming piece is newer (LWW)
    const existingPiece = newRepertoire.get(normalizedId)
    if (
      existingPiece &&
      new Date(item.updatedAt || 0).getTime() <=
        new Date(existingPiece.updatedAt || 0).getTime()
    ) {
      return // Local piece is newer, ignore
    }

    // Update with normalized ID, preserving local fields if needed
    const updatedPiece = existingPiece
      ? { ...existingPiece, ...item, scoreId: normalizedId }
      : { ...item, scoreId: normalizedId }

    newRepertoire.set(normalizedId, updatedPiece)
    set({ repertoire: newRepertoire })

    // Persist to localStorage by merging with existing disk data
    const diskMap = readPieces()
    diskMap.set(normalizedId, updatedPiece)
    writePieces(diskMap) // Use immediate write for sync operations

    console.log(
      '📝 Repertoire piece updated from another device:',
      item.scoreId
    )
  },

  removePieceFromSync: (scoreId: string) => {
    const normalizedId = normalizeExistingScoreId(scoreId)

    // Start with in-memory map, but hydrate from disk if empty
    let newRepertoire = new Map(get().repertoire)
    if (newRepertoire.size === 0) {
      // Memory is empty, hydrate from disk to avoid losing data
      newRepertoire = readPieces()
    }

    const removedPiece = newRepertoire.get(normalizedId)

    if (removedPiece) {
      // Update UI state
      newRepertoire.delete(normalizedId)
      set({ repertoire: newRepertoire })

      // Persist to localStorage by merging with existing disk data
      const diskMap = readPieces()
      diskMap.delete(normalizedId)
      writePieces(diskMap) // Use immediate write for delete

      console.log(
        '🗑️ Repertoire piece removed from another device:',
        removedPiece.scoreId
      )
    }
  },

  dissociatePieceFromSync: (scoreId: string) => {
    // Same as remove for sync purposes - piece is no longer in repertoire
    const normalizedId = normalizeExistingScoreId(scoreId)
    get().removePieceFromSync(normalizedId)
  },

  mergePiecesFromSync: (items: RepertoireItem[]) => {
    // Start with existing repertoire, hydrate from disk if empty
    let newRepertoire = new Map(get().repertoire)
    if (newRepertoire.size === 0) {
      // Memory is empty, hydrate from disk to avoid losing data
      newRepertoire = readPieces()
    }

    let changesCount = 0

    // Merge incoming items with LWW conflict resolution
    for (const item of items) {
      const normalizedId = normalizeExistingScoreId(item.scoreId)
      const existingPiece = newRepertoire.get(normalizedId)

      // Add new pieces or update if incoming is newer
      if (
        !existingPiece ||
        new Date(item.updatedAt || 0).getTime() >
          new Date(existingPiece.updatedAt || 0).getTime()
      ) {
        newRepertoire.set(normalizedId, { ...item, scoreId: normalizedId })
        changesCount++
      }
    }

    // Update UI state if there were changes
    if (changesCount > 0) {
      set({ repertoire: newRepertoire })

      // Persist to localStorage by merging with existing disk data
      const diskMap = readPieces()
      for (const item of items) {
        const normalizedId = normalizeExistingScoreId(item.scoreId)
        const existingPiece = diskMap.get(normalizedId)
        // Apply Last-Write-Wins to disk data too
        if (
          !existingPiece ||
          new Date(item.updatedAt || 0).getTime() >
            new Date(existingPiece.updatedAt || 0).getTime()
        ) {
          diskMap.set(normalizedId, { ...item, scoreId: normalizedId })
        }
      }
      writePieces(diskMap) // Use immediate write for bulk sync

      console.log(`📊 Merged ${changesCount} repertoire pieces from sync`)
    }
  },
}))

// Register event handler for practice creation
// This handles goal linking when a new practice entry is created
// Skip registration only in test environment
const isTestEnvironment =
  typeof process !== 'undefined' && process.env?.NODE_ENV === 'test'
if (!isTestEnvironment) {
  localEventBus.on('PRACTICE_CREATED', async ({ entry }) => {
    // Call the existing linkPracticeToGoals method
    await useRepertoireStore.getState().linkPracticeToGoals(entry)
  })
}
