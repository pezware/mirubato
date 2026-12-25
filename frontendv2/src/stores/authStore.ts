import { isAxiosError } from 'axios'
import { create } from 'zustand'
import { authApi, type User } from '../api/auth'
import { useLogbookStore } from './logbookStore'
import { usePlanningStore } from './planningStore'
import {
  isSetAsideForOther,
  readUserId,
  removeSetAside,
} from './logbookSyncState'
import { adoptOldPieces } from './pieceSync'
import { isUnsentOfOther, removeUnsentOf } from './unsentChanges'
import { userApi } from '../api/user'

// Type for repertoire store to avoid circular imports
interface RepertoireStoreType {
  repertoire: Map<string, unknown>
  goals: Map<string, unknown>
  scoreMetadataCache: Map<string, unknown>
  setLocalMode: (isLocal: boolean) => void
  syncLocalData: () => Promise<void>
}

// Loaded on demand, because it imports this file
const getRepertoireStore = async (): Promise<RepertoireStoreType> => {
  const { useRepertoireStore } = await import('./repertoireStore')
  return useRepertoireStore.getState()
}

/**
 * Exchanges what is here with the account that has signed in. A step that
 * fails holds up no other: its data stays here and is sent the next time.
 */
async function syncWithAccount(): Promise<void> {
  const attempt = async (what: string, step: () => Promise<unknown>) => {
    try {
      await step()
    } catch (error) {
      console.warn(`Could not sync ${what}:`, error)
    }
  }
  const userId = readUserId()
  if (userId) adoptOldPieces(userId)

  const logbookStore = useLogbookStore.getState()
  const planningStore = usePlanningStore.getState()
  logbookStore.setLocalMode(false)
  planningStore.setLocalMode(false)

  // The logbook goes before the live connection, which continues from there
  await attempt('the logbook', logbookStore.syncWithServer)
  await attempt('the plans', planningStore.pushLocalPlans)
  await attempt('live changes', logbookStore.initializeWebSocketSync)
  await Promise.all([
    attempt('the pieces', async () =>
      (await getRepertoireStore()).syncLocalData()
    ),
    useAuthStore.getState().syncUserPreferences(),
  ])
}

/**
 * In sessionStorage, until the start page has told the person that the account
 * is gone. In localStorage only for a moment, with the id of the account, to
 * tell the other tabs.
 */
export const ACCOUNT_DELETED_KEY = 'mirubato:account-deleted'

/** Whether the account is gone, although no answer to its deletion arrived. */
async function isAccountGone(): Promise<boolean> {
  try {
    await authApi.getCurrentUser()
    return false
  } catch (error) {
    return isAxiosError(error) && error.response?.status === 404
  }
}

/** Whether the server no longer accepts the sign-in, or the account is gone. */
const isRefusal = (error: unknown) =>
  isAxiosError(error) && [401, 403, 404].includes(error.response?.status ?? 0)

const readStoredUser = (): User | null => {
  try {
    return JSON.parse(localStorage.getItem('mirubato:user') ?? 'null')
  } catch {
    return null
  }
}

interface AuthState {
  user: User | null
  isAuthenticated: boolean
  isLoading: boolean
  isAuthInitialized: boolean // Track if auth check is complete
  error: string | null
  refreshPromise: Promise<void> | null

  // Actions
  login: (email: string) => Promise<void>
  verifyMagicLink: (token: string) => Promise<void>
  googleLogin: (credential: string) => Promise<void>
  logout: () => Promise<void>
  refreshAuth: () => Promise<void>
  /** Goes on without an account, after a token expired or another tab signed out. */
  endSession: () => Promise<void>
  /**
   * Deletes the account that the person confirmed on the server, then
   * everything about it here.
   */
  deleteAccount: (userId: string) => Promise<void>
  clearError: () => void
  syncUserPreferences: () => Promise<void>
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: false,
  isAuthInitialized: false,
  error: null,
  refreshPromise: null,

  login: async (email: string) => {
    set({ isLoading: true, error: null })
    try {
      await authApi.requestMagicLink(email)
      set({ isLoading: false })
    } catch (error: unknown) {
      const err = error as Error & { response?: { data?: { error?: string } } }
      set({
        error: err.response?.data?.error || 'Failed to send magic link',
        isLoading: false,
      })
      throw error
    }
  },

  verifyMagicLink: async (token: string) => {
    set({ isLoading: true, error: null })

    try {
      const response = await authApi.verifyMagicLink(token)
      set({
        user: response.user,
        isAuthenticated: true,
        isLoading: false,
      })

      // Clear lastSyncTime to force full sync on WebSocket connection
      localStorage.removeItem('mirubato:lastSyncTime')
      localStorage.removeItem('mirubato:lastSeq')

      await syncWithAccount()
    } catch (error: unknown) {
      const err = error as Error & { response?: { data?: { error?: string } } }
      set({
        error: err.response?.data?.error || 'Invalid or expired token',
        isLoading: false,
      })

      throw error
    }
  },

  googleLogin: async (credential: string) => {
    set({ isLoading: true, error: null })

    try {
      const response = await authApi.googleLogin(credential)
      set({
        user: response.user,
        isAuthenticated: true,
        isLoading: false,
      })

      // Clear lastSyncTime to force full sync on WebSocket connection
      localStorage.removeItem('mirubato:lastSyncTime')
      localStorage.removeItem('mirubato:lastSeq')

      // In the background, so that the dialog can close
      void syncWithAccount()
    } catch (error: unknown) {
      let errorMessage = 'Google login failed'
      const err = error as Error & {
        response?: { status?: number; data?: { error?: string } }
        message?: string
      }

      // Handle specific error cases
      if (err.response?.status === 401) {
        errorMessage = 'Invalid Google credentials. Please try again.'
      } else if (err.response?.status === 403) {
        errorMessage =
          'Access denied. Please check your Google account permissions.'
      } else if (err.response?.status === 500) {
        errorMessage = 'Server error. Please try again later.'
      } else if (err.response?.data?.error) {
        errorMessage = err.response.data.error
      } else if (err.message) {
        errorMessage = err.message
      }

      set({
        error: errorMessage,
        isLoading: false,
      })

      throw error
    }
  },

  logout: async () => {
    set({ isLoading: true })
    try {
      // Save current logbook data to localStorage before logout
      try {
        const logbookStore = useLogbookStore.getState()
        if (!logbookStore) {
          console.warn('Logbook store not available during logout')
        } else {
          const { entriesMap, goalsMap, scoreMetadata } = logbookStore

          if (entriesMap && entriesMap.size > 0) {
            const entries = Array.from(entriesMap.values())
            localStorage.setItem(
              'mirubato:logbook:entries',
              JSON.stringify(entries)
            )
          }

          if (goalsMap && goalsMap.size > 0) {
            const goals = Array.from(goalsMap.values())
            localStorage.setItem(
              'mirubato:logbook:goals',
              JSON.stringify(goals)
            )
          }

          // Also save score metadata if present
          if (scoreMetadata && Object.keys(scoreMetadata).length > 0) {
            localStorage.setItem(
              'mirubato:logbook:scoreMetadata',
              JSON.stringify(scoreMetadata)
            )
          }
        }
      } catch (error) {
        console.warn('Could not save logbook data before logout:', error)
      }

      // Save repertoire data before logout with improved error handling
      try {
        const repertoireStore = await getRepertoireStore()

        if (!repertoireStore) {
          console.warn('Repertoire store not available during logout')
        } else {
          const {
            repertoire,
            goals: repertoireGoals,
            scoreMetadataCache,
          } = repertoireStore

          if (repertoire && repertoire.size > 0) {
            const repertoireItems = Array.from(repertoire.values())
            localStorage.setItem(
              'mirubato:repertoire:items',
              JSON.stringify(repertoireItems)
            )
          }

          if (repertoireGoals && repertoireGoals.size > 0) {
            const repertoireGoalsArray = Array.from(repertoireGoals.values())
            localStorage.setItem(
              'mirubato:repertoire:goals',
              JSON.stringify(repertoireGoalsArray)
            )
          }

          if (scoreMetadataCache && scoreMetadataCache.size > 0) {
            const scoreMetadataArray = Array.from(scoreMetadataCache.values())
            localStorage.setItem(
              'mirubato:repertoire:scoreMetadata',
              JSON.stringify(scoreMetadataArray)
            )
          }
        }
      } catch (error) {
        console.warn('Could not save repertoire data before logout:', error)
      }

      await authApi.logout()
    } finally {
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        isAuthInitialized: true,
        error: null,
      })

      // Clear sync markers so next login performs a full catch-up
      try {
        localStorage.removeItem('mirubato:lastSyncTime')
        localStorage.removeItem('mirubato:lastSeq')
      } catch {
        // noop
      }

      // Set back to local mode after logout
      try {
        const logbookStore = useLogbookStore.getState()
        if (!logbookStore) {
          console.warn('Logbook store not available after logout')
        } else {
          const { setLocalMode, disableRealtimeSync } = logbookStore
          if (setLocalMode) {
            setLocalMode(true)
          } else {
            console.warn('setLocalMode method not available after logout')
          }
          // Disconnect WebSocket when logging out
          if (disableRealtimeSync) {
            disableRealtimeSync()
          }
        }

        // Also switch planning store to local mode
        const planningStore = usePlanningStore.getState()
        if (planningStore?.setLocalMode) {
          planningStore.setLocalMode(true)
        }
      } catch (error) {
        console.warn('Could not set local mode after logout:', error)
      }

      ;(await getRepertoireStore()).setLocalMode(true)

      // Ensure WebSocket offline queue is cleared after logout to prevent cross-user leakage
      try {
        const { resetWebSocketSync } = await import('../services/webSocketSync')
        resetWebSocketSync()
      } catch (e) {
        console.warn('Failed to reset WebSocket sync after logout:', e)
      }
    }
  },

  endSession: async () => {
    set({ user: null, isAuthenticated: false, isAuthInitialized: true })

    // Keep the data here, and stop receiving that of the account
    useLogbookStore.getState()?.setLocalMode?.(true)
    useLogbookStore.getState()?.disableRealtimeSync?.()
    usePlanningStore.getState()?.setLocalMode?.(true)
    ;(await getRepertoireStore()).setLocalMode(true)
    const { resetWebSocketSync } = await import('../services/webSocketSync')
    resetWebSocketSync()
  },

  deleteAccount: async userId => {
    // If this fails, nothing here may change: it would look like it worked
    try {
      await userApi.deleteAccount(userId)
    } catch (error) {
      const wasAnswered = isAxiosError(error) && error.response !== undefined
      if (wasAnswered || !(await isAccountGone())) throw error
    }

    const signedInId = readUserId()
    if (signedInId !== null && signedInId !== userId) {
      // Another tab has signed in to another account meanwhile, which has set
      // the records of this one aside
      removeSetAside(userId)
      removeUnsentOf(userId)
      sessionStorage.setItem(ACCOUNT_DELETED_KEY, 'true')
      return
    }

    await get().endSession()
    const keys = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index)
    )
    for (const key of keys) {
      if (!key || key === 'i18nextLng') continue
      if (isSetAsideForOther(key, userId) || isUnsentOfOther(key, userId)) {
        continue
      }
      localStorage.removeItem(key)
    }
    // The other tabs still hold the data in memory and could save it again
    localStorage.setItem(ACCOUNT_DELETED_KEY, userId)
    localStorage.removeItem(ACCOUNT_DELETED_KEY)
    sessionStorage.setItem(ACCOUNT_DELETED_KEY, 'true')
  },

  refreshAuth: async () => {
    // If there's already a refresh in progress, return the existing promise
    const existingPromise = get().refreshPromise
    if (existingPromise) {
      return existingPromise
    }

    const token = localStorage.getItem('auth-token')
    if (!token) {
      set({ isAuthenticated: false, user: null, isAuthInitialized: true })
      return
    }

    // Create a new refresh promise
    const refreshPromise = (async () => {
      // Another account can sign in before the answer arrives
      const isOutdated = () => localStorage.getItem('auth-token') !== token
      const startAgain = () => {
        set({ refreshPromise: null, isLoading: false })
        return get().refreshAuth()
      }

      set({ isLoading: true })
      try {
        const user = await authApi.getCurrentUser()
        if (isOutdated()) return startAgain()

        // Store user info in localStorage for WebSocket sync
        localStorage.setItem('mirubato:user', JSON.stringify(user))

        set({
          user,
          isAuthenticated: true,
          isLoading: false,
          isAuthInitialized: true,
          refreshPromise: null,
        })

        await syncWithAccount()
      } catch (error) {
        const isSignedIn = localStorage.getItem('auth-token') !== null
        if (isSignedIn && isOutdated()) return startAgain()

        set({ isLoading: false, refreshPromise: null })
        if (isSignedIn && !isRefusal(error)) {
          // No connection, or the server has a problem. That says nothing about
          // the account, so go on with what is stored here.
          const user = get().user ?? readStoredUser()
          set({ user, isAuthenticated: user !== null, isAuthInitialized: true })
          return
        }
        localStorage.removeItem('auth-token')
        localStorage.removeItem('refresh-token')
        localStorage.removeItem('mirubato:user')
        await get().endSession()
      }
    })()

    set({ refreshPromise })
    return refreshPromise
  },

  clearError: () => set({ error: null }),

  syncUserPreferences: async () => {
    try {
      // Get server preferences
      const serverPreferences = await userApi.getPreferences()

      // Get local preferences
      const localStorageKey = 'mirubato:user-preferences'
      const localPreferencesStr = localStorage.getItem(localStorageKey)
      let localPreferences = {}

      if (localPreferencesStr) {
        try {
          localPreferences = JSON.parse(localPreferencesStr)
        } catch (e) {
          console.warn('Failed to parse local preferences:', e)
        }
      }

      // Merge preferences (server takes precedence)
      const mergedPreferences = {
        ...localPreferences,
        ...serverPreferences,
      }

      // Save merged preferences to localStorage
      localStorage.setItem(localStorageKey, JSON.stringify(mergedPreferences))
    } catch (error) {
      console.warn('Failed to sync user preferences:', error)
      // Don't throw - preference sync failure shouldn't break auth flow
    }
  },
}))
