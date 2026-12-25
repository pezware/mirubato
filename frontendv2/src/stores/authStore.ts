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
import { userApi } from '../api/user'

// Type for repertoire store to avoid circular imports
interface RepertoireStoreType {
  repertoire: Map<string, unknown>
  goals: Map<string, unknown>
  scoreMetadataCache: Map<string, unknown>
  syncLocalData: () => Promise<void>
  cleanupDuplicates?: () => Promise<void>
}

// Safe dynamic import helper to avoid circular dependency issues
const getRepertoireStore = async (): Promise<RepertoireStoreType | null> => {
  try {
    const storeModule = await Promise.race([
      import('./repertoireStore'),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Repertoire store import timeout')),
          3000
        )
      ),
    ])

    const repertoireStore = (
      storeModule as {
        useRepertoireStore?: { getState: () => RepertoireStoreType }
      }
    ).useRepertoireStore?.getState()

    if (!repertoireStore) {
      console.warn('Repertoire store not initialized after import')
      return null
    }
    return repertoireStore
  } catch (error) {
    console.warn('Failed to import repertoire store:', error)
    return null
  }
}

// Helper function to backup all user data before auth transitions
const backupUserDataBeforeAuth = async (): Promise<boolean> => {
  let backupSuccess = true

  try {
    // Backup logbook data
    const logbookStore = useLogbookStore.getState()
    if (logbookStore) {
      const { entriesMap, goalsMap, scoreMetadata } = logbookStore

      if (entriesMap && entriesMap.size > 0) {
        const entries = Array.from(entriesMap.values())
        localStorage.setItem(
          'mirubato:logbook:entries:backup',
          JSON.stringify(entries)
        )
        localStorage.setItem(
          'mirubato:logbook:entries',
          JSON.stringify(entries)
        )
      }

      if (goalsMap && goalsMap.size > 0) {
        const goals = Array.from(goalsMap.values())
        localStorage.setItem(
          'mirubato:logbook:goals:backup',
          JSON.stringify(goals)
        )
        localStorage.setItem('mirubato:logbook:goals', JSON.stringify(goals))
      }

      if (scoreMetadata && Object.keys(scoreMetadata).length > 0) {
        localStorage.setItem(
          'mirubato:logbook:scoreMetadata:backup',
          JSON.stringify(scoreMetadata)
        )
        localStorage.setItem(
          'mirubato:logbook:scoreMetadata',
          JSON.stringify(scoreMetadata)
        )
      }
    }

    // Backup repertoire data
    try {
      const repertoireStore = await getRepertoireStore()

      if (repertoireStore) {
        const {
          repertoire,
          goals: repertoireGoals,
          scoreMetadataCache,
        } = repertoireStore

        if (repertoire && repertoire.size > 0) {
          const repertoireItems = Array.from(repertoire.values())
          localStorage.setItem(
            'mirubato:repertoire:items:backup',
            JSON.stringify(repertoireItems)
          )
          localStorage.setItem(
            'mirubato:repertoire:items',
            JSON.stringify(repertoireItems)
          )
        }

        if (repertoireGoals && repertoireGoals.size > 0) {
          const repertoireGoalsArray = Array.from(repertoireGoals.values())
          localStorage.setItem(
            'mirubato:repertoire:goals:backup',
            JSON.stringify(repertoireGoalsArray)
          )
          localStorage.setItem(
            'mirubato:repertoire:goals',
            JSON.stringify(repertoireGoalsArray)
          )
        }

        if (scoreMetadataCache && scoreMetadataCache.size > 0) {
          const scoreMetadataArray = Array.from(scoreMetadataCache.values())
          localStorage.setItem(
            'mirubato:repertoire:scoreMetadata:backup',
            JSON.stringify(scoreMetadataArray)
          )
          localStorage.setItem(
            'mirubato:repertoire:scoreMetadata',
            JSON.stringify(scoreMetadataArray)
          )
        }
      }
    } catch (error) {
      console.warn('Could not backup repertoire data:', error)
      backupSuccess = false
    }

    console.log(
      'User data backup completed',
      backupSuccess ? 'successfully' : 'with warnings'
    )
    return backupSuccess
  } catch (error) {
    console.error('Failed to backup user data before auth:', error)
    return false
  }
}

// Helper function to restore data from backup if auth fails
const restoreUserDataFromBackup = (): boolean => {
  try {
    // Restore logbook data
    const logbookEntriesBackup = localStorage.getItem(
      'mirubato:logbook:entries:backup'
    )
    if (logbookEntriesBackup) {
      localStorage.setItem('mirubato:logbook:entries', logbookEntriesBackup)
    }

    const logbookGoalsBackup = localStorage.getItem(
      'mirubato:logbook:goals:backup'
    )
    if (logbookGoalsBackup) {
      localStorage.setItem('mirubato:logbook:goals', logbookGoalsBackup)
    }

    const logbookMetadataBackup = localStorage.getItem(
      'mirubato:logbook:scoreMetadata:backup'
    )
    if (logbookMetadataBackup) {
      localStorage.setItem(
        'mirubato:logbook:scoreMetadata',
        logbookMetadataBackup
      )
    }

    // Restore repertoire data
    const repertoireItemsBackup = localStorage.getItem(
      'mirubato:repertoire:items:backup'
    )
    if (repertoireItemsBackup) {
      localStorage.setItem('mirubato:repertoire:items', repertoireItemsBackup)
    }

    const repertoireGoalsBackup = localStorage.getItem(
      'mirubato:repertoire:goals:backup'
    )
    if (repertoireGoalsBackup) {
      localStorage.setItem('mirubato:repertoire:goals', repertoireGoalsBackup)
    }

    const repertoireMetadataBackup = localStorage.getItem(
      'mirubato:repertoire:scoreMetadata:backup'
    )
    if (repertoireMetadataBackup) {
      localStorage.setItem(
        'mirubato:repertoire:scoreMetadata',
        repertoireMetadataBackup
      )
    }

    console.log('User data restored from backup successfully')
    return true
  } catch (error) {
    console.error('Failed to restore user data from backup:', error)
    return false
  }
}

// Helper function to clear backups after successful auth
const clearDataBackups = (): void => {
  try {
    localStorage.removeItem('mirubato:logbook:entries:backup')
    localStorage.removeItem('mirubato:logbook:goals:backup')
    localStorage.removeItem('mirubato:logbook:scoreMetadata:backup')
    localStorage.removeItem('mirubato:repertoire:items:backup')
    localStorage.removeItem('mirubato:repertoire:goals:backup')
    localStorage.removeItem('mirubato:repertoire:scoreMetadata:backup')
    console.log('Data backups cleared after successful auth')
  } catch (error) {
    console.warn('Failed to clear data backups:', error)
  }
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

    // Backup user data before authentication
    console.log('Backing up user data before magic link verification...')
    await backupUserDataBeforeAuth()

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

      // Set to online mode and trigger sync after successful authentication
      try {
        // Defensive store access
        const logbookStore = useLogbookStore.getState()
        if (!logbookStore) {
          throw new Error('Logbook store not initialized')
        }

        const { setLocalMode } = logbookStore
        if (!setLocalMode) {
          throw new Error('Logbook store setLocalMode method not available')
        }

        // Get repertoire store using deferred import (non-blocking)
        let repertoireStore: RepertoireStoreType | null = null
        try {
          repertoireStore = await getRepertoireStore()
        } catch (error) {
          console.warn(
            'Failed to get repertoire store during magic link verification:',
            error
          )
          // Continue without repertoire sync - auth is still successful
        }

        if (!repertoireStore) {
          console.warn(
            'Repertoire store not available during magic link verification'
          )
        }

        setLocalMode(false) // Switch to online mode when authenticated

        // Also switch planning store to online mode
        const planningStore = usePlanningStore.getState()
        if (planningStore?.setLocalMode) {
          planningStore.setLocalMode(false)
        }

        // Sync the logbook before the live connection starts
        // This ensures local-first data is preserved
        if (logbookStore.syncWithServer) {
          try {
            const pushResult = await logbookStore.syncWithServer()
            console.log(
              `📤 Synced the logbook: ${pushResult.pushed} changes sent (${pushResult.failed} failed)`
            )
          } catch (error) {
            console.warn('Failed to sync the logbook:', error)
            // Continue - this shouldn't block authentication
          }
        }

        // Initialize WebSocket sync for authenticated users
        // WebSocket will handle logbook sync via SYNC_REQUEST on connection
        await logbookStore.initializeWebSocketSync()

        // Sync other data stores (repertoire and preferences)
        const syncOperations = []

        if (repertoireStore?.syncLocalData) {
          syncOperations.push(
            repertoireStore.syncLocalData().catch((error: unknown) => {
              console.warn('Initial repertoire sync failed:', error)
              // Don't throw - continue with other operations
            })
          )
        }

        const authStore = useAuthStore.getState()
        if (authStore?.syncUserPreferences) {
          syncOperations.push(
            authStore.syncUserPreferences().catch((error: unknown) => {
              console.warn('Initial preferences sync failed:', error)
              // Don't throw - continue with other operations
            })
          )
        }

        // Execute all sync operations
        await Promise.allSettled(syncOperations)

        // Clear backups after successful auth and sync
        clearDataBackups()
      } catch (syncError) {
        console.error(
          'Store sync error after magic link verification:',
          syncError
        )
        // Continue - login was successful even if sync failed
      }
    } catch (error: unknown) {
      const err = error as Error & { response?: { data?: { error?: string } } }
      set({
        error: err.response?.data?.error || 'Invalid or expired token',
        isLoading: false,
      })

      // Restore data from backup if auth failed
      console.log(
        'Restoring user data from backup after magic link verification failure...'
      )
      restoreUserDataFromBackup()

      throw error
    }
  },

  googleLogin: async (credential: string) => {
    set({ isLoading: true, error: null })

    // Backup user data before authentication
    console.log('Backing up user data before Google login...')
    await backupUserDataBeforeAuth()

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

      // Switch to online mode immediately (synchronous, non-blocking)
      try {
        const logbookStore = useLogbookStore.getState()
        if (logbookStore?.setLocalMode) {
          logbookStore.setLocalMode(false)
        }
        const planningStore = usePlanningStore.getState()
        if (planningStore?.setLocalMode) {
          planningStore.setLocalMode(false)
        }
      } catch (modeError) {
        console.warn('Failed to switch to online mode:', modeError)
      }

      // Run sync operations in the background without blocking the UI.
      // This allows the login modal to close immediately while data syncs.
      void (async () => {
        try {
          const logbookStore = useLogbookStore.getState()
          if (!logbookStore) return

          let repertoireStore: RepertoireStoreType | null = null
          try {
            repertoireStore = await getRepertoireStore()
          } catch (error) {
            console.warn(
              'Failed to get repertoire store during Google login:',
              error
            )
          }

          // Sync the logbook before the live connection starts
          if (logbookStore.syncWithServer) {
            try {
              const pushResult = await logbookStore.syncWithServer()
              console.log(
                `📤 Synced the logbook: ${pushResult.pushed} changes sent (${pushResult.failed} failed)`
              )
            } catch (error) {
              console.warn('Failed to sync the logbook:', error)
            }
          }

          // Initialize WebSocket sync for authenticated users
          await logbookStore.initializeWebSocketSync()

          // Sync other data stores (repertoire and preferences)
          const syncOperations = []

          if (repertoireStore) {
            if (repertoireStore.cleanupDuplicates) {
              syncOperations.push(
                repertoireStore.cleanupDuplicates().catch((error: unknown) => {
                  console.warn('Repertoire cleanup failed during login:', error)
                })
              )
            }

            if (repertoireStore.syncLocalData) {
              syncOperations.push(
                repertoireStore.syncLocalData().catch((error: unknown) => {
                  console.warn('Repertoire sync failed during login:', error)
                })
              )
            }
          }

          const authStore = useAuthStore.getState()
          if (authStore?.syncUserPreferences) {
            syncOperations.push(
              authStore.syncUserPreferences().catch((error: unknown) => {
                console.warn(
                  'User preferences sync failed during login:',
                  error
                )
              })
            )
          }

          await Promise.allSettled(syncOperations)
          clearDataBackups()
        } catch (syncError) {
          console.error('Background sync error after Google login:', syncError)
        }
      })()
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

      // Restore data from backup if auth failed
      console.log(
        'Restoring user data from backup after Google login failure...'
      )
      restoreUserDataFromBackup()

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
      sessionStorage.setItem(ACCOUNT_DELETED_KEY, 'true')
      return
    }

    await get().endSession()
    const keys = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index)
    )
    for (const key of keys) {
      if (!key || key === 'i18nextLng') continue
      if (!isSetAsideForOther(key, userId)) localStorage.removeItem(key)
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

        // Set to online mode when authenticated
        try {
          // Defensive store access
          const logbookStore = useLogbookStore.getState()
          if (!logbookStore) {
            throw new Error('Logbook store not initialized')
          }

          const { setLocalMode } = logbookStore
          if (!setLocalMode) {
            throw new Error('Logbook store setLocalMode method not available')
          }

          // Get repertoire store using deferred import
          const repertoireStore = await getRepertoireStore()
          if (!repertoireStore) {
            console.warn('Repertoire store not available during refresh auth')
          }

          setLocalMode(false)

          // Also switch planning store to online mode
          const planningStore = usePlanningStore.getState()
          if (planningStore?.setLocalMode) {
            planningStore.setLocalMode(false)
          }

          // Sync the logbook before the live connection starts
          // This ensures local-first data is preserved
          if (logbookStore.syncWithServer) {
            try {
              const pushResult = await logbookStore.syncWithServer()
              console.log(
                `📤 Synced the logbook: ${pushResult.pushed} changes sent (${pushResult.failed} failed)`
              )
            } catch (error) {
              console.warn('Failed to sync the logbook:', error)
              // Continue - this shouldn't block authentication
            }
          }

          // Initialize WebSocket sync for authenticated users
          // WebSocket will handle logbook sync via SYNC_REQUEST on connection
          await logbookStore.initializeWebSocketSync()

          // Sync other data stores (repertoire and preferences)
          const syncOperations = []

          if (repertoireStore?.syncLocalData) {
            syncOperations.push(
              repertoireStore.syncLocalData().catch((error: unknown) => {
                console.warn('Background repertoire sync failed:', error)
                // Don't throw - continue with other operations
              })
            )
          }

          const authStore = useAuthStore.getState()
          if (authStore?.syncUserPreferences) {
            syncOperations.push(
              authStore.syncUserPreferences().catch((error: unknown) => {
                console.warn('Background preferences sync failed:', error)
                // Don't throw - continue with other operations
              })
            )
          }

          // Execute remaining sync operations
          if (syncOperations.length > 0) {
            await Promise.allSettled(syncOperations)
          }

          // Clear any existing backups after successful auth refresh and sync
          clearDataBackups()
        } catch (syncError) {
          console.error('Store sync error after refresh auth:', syncError)
          // Continue - auth refresh was successful even if sync failed
        }
      } catch {
        if (localStorage.getItem('auth-token') && isOutdated()) {
          return startAgain()
        }
        // Token is invalid, clear auth state
        localStorage.removeItem('auth-token')
        localStorage.removeItem('refresh-token')
        localStorage.removeItem('mirubato:user')
        set({
          user: null,
          isAuthenticated: false,
          isLoading: false,
          isAuthInitialized: true,
          refreshPromise: null,
        })

        // Set back to local mode when auth fails
        try {
          const logbookStore = useLogbookStore.getState()
          if (!logbookStore) {
            console.warn('Logbook store not available when auth fails')
          } else {
            const { setLocalMode, disableRealtimeSync } = logbookStore
            if (setLocalMode) {
              setLocalMode(true)
            } else {
              console.warn('setLocalMode method not available when auth fails')
            }
            // Disconnect WebSocket on auth failure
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
          console.warn('Could not set local mode when auth fails:', error)
        }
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
