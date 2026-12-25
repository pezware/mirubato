import { useEffect, useRef, lazy, Suspense } from 'react'
import {
  BrowserRouter as Router,
  Routes,
  Route,
  Navigate,
  useLocation,
} from 'react-router-dom'
import { ACCOUNT_DELETED_KEY, useAuthStore } from './stores/authStore'
import { useLogbookStore } from './stores/logbookStore'
import { usePlanningStore } from './stores/planningStore'
import { readUserId } from './stores/logbookSyncState'
import { useRepertoireStore } from './stores/repertoireStore'
import { AutoLoggingProvider } from './modules/auto-logging'
import { runLowercaseMigration } from './utils/migrations/lowercaseMigration'
import { runScoreIdNormalization } from './utils/migrations/scoreIdNormalization'
import { repairCorruptedCanonicalIds } from './utils/migrations/repairCanonicalScoreIds'
import { useBetaFeature } from './hooks/useBetaFeatures'
import { TimerProvider } from './contexts/TimerContext'

// Eagerly load the home page (most visited)
import HomePage from './pages/Home'

// Lazy load other pages
const LogbookPage = lazy(() => import('./pages/Logbook'))
const AuthVerifyPage = lazy(() => import('./pages/AuthVerify'))
const ScorebookPage = lazy(() => import('./pages/Scorebook'))
const ScoreBrowser = lazy(() => import('./pages/ScoreBrowser'))
const CollectionView = lazy(() => import('./pages/CollectionView'))
const Toolbox = lazy(() => import('./pages/Toolbox'))
const About = lazy(() => import('./pages/About'))
const Profile = lazy(() => import('./pages/Profile'))

// Components
import ProtectedRoute from './components/ProtectedRoute'
import { ToastProvider } from './components/ui/ToastProvider'
import { PrivacyBanner } from './components/privacy/PrivacyBanner'
import { AccountDeletedNotice } from './components/privacy/AccountDeletedNotice'

// Loading component
const PageLoader = () => (
  <div className="min-h-screen flex items-center justify-center">
    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-morandi-purple-600"></div>
  </div>
)

// A page change fetches everything again only if this long has passed
const REFRESH_INTERVAL = 5 * 60_000

// Component to handle route changes and refresh auth status
function RouteChangeHandler({ children }: { children: React.ReactNode }) {
  const location = useLocation()
  const { refreshAuth } = useAuthStore()

  const lastRefresh = useRef(0)

  useEffect(() => {
    // Signed in, but the server could not be reached so far
    const isWaiting =
      localStorage.getItem('auth-token') !== null &&
      useLogbookStore.getState().isLocalMode
    if (isWaiting || Date.now() - lastRefresh.current > REFRESH_INTERVAL) {
      lastRefresh.current = Date.now()
      refreshAuth()
      return
    }
    // Send what could not be sent before, if there is anything
    useLogbookStore
      .getState()
      .pushLocalEntriesToServer()
      .catch(error => console.warn('Could not send changes yet:', error))
    void usePlanningStore.getState().pushLocalPlans()
  }, [location.pathname, refreshAuth])

  return <>{children}</>
}

// Component to handle beta-protected routes
function BetaProtectedRoute({ children }: { children: React.ReactNode }) {
  const isScorebookEnabled = useBetaFeature('scorebook')

  if (!isScorebookEnabled) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-morandi-stone-100">
        <div className="max-w-md mx-auto text-center p-8">
          <h2 className="text-2xl font-lexend text-morandi-stone-700 mb-4">
            Feature Not Available
          </h2>
          <p className="text-gray-600 mb-6">
            The Scorebook feature is currently in beta and not enabled.
          </p>
          <p className="text-sm text-gray-500 mb-4">
            To enable beta features, add{' '}
            <code className="bg-gray-100 px-2 py-1 rounded">?beta=on</code> to
            any URL.
          </p>
          <Navigate to="/" replace />
        </div>
      </div>
    )
  }

  return <>{children}</>
}

function App() {
  const { refreshAuth, isAuthInitialized } = useAuthStore()
  const { enableRealtimeSync } = useLogbookStore()
  const { enableRealtimeSync: enableRepertoireSync } = useRepertoireStore()

  useEffect(() => {
    let isMounted = true

    const initializeApp = async () => {
      // Run migrations for data consistency
      runLowercaseMigration() // Convert enum values to lowercase
      runScoreIdNormalization() // Normalize all score IDs
      repairCorruptedCanonicalIds() // Repair corrupted canonical scoreIds

      // Check if user is authenticated on app load
      if (isMounted) {
        await refreshAuth()
      }

      // Auto-enable WebSocket sync in staging environment AFTER auth is complete
      const hostname = window.location.hostname
      if (hostname.includes('staging') && isMounted) {
        // Set feature flag
        localStorage.setItem('mirubato:feature:realtime-sync', 'true')

        // Wait a bit for auth to settle, then enable WebSocket sync
        setTimeout(async () => {
          const authToken = localStorage.getItem('auth-token')
          const userStr = localStorage.getItem('mirubato:user')

          if (authToken && userStr && isMounted) {
            try {
              // Enable both logbook and repertoire sync
              await Promise.all([enableRealtimeSync(), enableRepertoireSync()])
              console.log(
                '✅ Auto-enabled WebSocket sync for staging environment (logbook + repertoire)'
              )
            } catch (error) {
              console.warn('⚠️ Failed to auto-enable WebSocket sync:', error)
            }
          } else {
            console.warn(
              '⚠️ WebSocket sync not enabled - missing auth credentials:',
              {
                hasToken: !!authToken,
                hasUser: !!userStr,
              }
            )
          }
        }, 1000) // Wait 1 second for auth to complete
      }
    }

    initializeApp()

    return () => {
      isMounted = false
    }
  }, [refreshAuth, enableRealtimeSync, enableRepertoireSync])

  // Without a connection at the start, nothing has been fetched or sent yet
  useEffect(() => {
    const goOnline = () => void refreshAuth()
    window.addEventListener('online', goOnline)
    return () => window.removeEventListener('online', goOnline)
  }, [refreshAuth])

  // Follow another tab that signs out or in, so that this one doesn't go on
  // with the data of the account before
  useEffect(() => {
    const followOtherTab = async ({ key, newValue }: StorageEvent) => {
      const { user, endSession } = useAuthStore.getState()
      if (key === ACCOUNT_DELETED_KEY && newValue) {
        // This tab may have noticed the end of the session already
        if (!user || user.id === newValue) window.location.replace('/')
        return
      }
      if (key !== 'mirubato:user' && key !== null) return
      const storedId = readUserId()
      if (storedId === (user?.id ?? null)) return
      if (user) await endSession()
      if (storedId) await refreshAuth()
    }
    window.addEventListener('storage', followOtherTab)
    return () => window.removeEventListener('storage', followOtherTab)
  }, [refreshAuth])

  // Show loading screen while auth is being determined
  if (!isAuthInitialized) {
    return <PageLoader />
  }

  return (
    <TimerProvider>
      <AutoLoggingProvider>
        <Router>
          <RouteChangeHandler>
            <div className="min-h-screen bg-morandi-stone-100">
              <ToastProvider />
              <PrivacyBanner />
              <AccountDeletedNotice />
              <Suspense fallback={<PageLoader />}>
                <Routes>
                  {/* Public routes */}
                  <Route path="/" element={<HomePage />} />
                  <Route path="/auth/verify" element={<AuthVerifyPage />} />
                  <Route path="/toolbox" element={<Toolbox />} />
                  <Route path="/about" element={<About />} />
                  <Route path="/profile" element={<Profile />} />

                  {/* The dictionary is gone; keep old links working */}
                  <Route
                    path="/dictionary/*"
                    element={<Navigate to="/toolbox" replace />}
                  />

                  {/* Protected routes (but work for anonymous users too) */}
                  <Route
                    path="/logbook"
                    element={
                      <ProtectedRoute>
                        <LogbookPage />
                      </ProtectedRoute>
                    }
                  />

                  {/* Scorebook routes (beta-protected) */}
                  <Route path="/scorebook">
                    <Route
                      index
                      element={
                        <BetaProtectedRoute>
                          <Suspense fallback={<PageLoader />}>
                            <ScoreBrowser />
                          </Suspense>
                        </BetaProtectedRoute>
                      }
                    />
                    <Route
                      path="browse"
                      element={
                        <BetaProtectedRoute>
                          <Suspense fallback={<PageLoader />}>
                            <ScoreBrowser />
                          </Suspense>
                        </BetaProtectedRoute>
                      }
                    />
                    <Route
                      path="collection/user/:id"
                      element={
                        <BetaProtectedRoute>
                          <Suspense fallback={<PageLoader />}>
                            <CollectionView />
                          </Suspense>
                        </BetaProtectedRoute>
                      }
                    />
                    <Route
                      path="collection/:slug"
                      element={
                        <BetaProtectedRoute>
                          <Suspense fallback={<PageLoader />}>
                            <CollectionView />
                          </Suspense>
                        </BetaProtectedRoute>
                      }
                    />
                    <Route
                      path=":scoreId"
                      element={
                        <BetaProtectedRoute>
                          <Suspense fallback={<PageLoader />}>
                            <ScorebookPage />
                          </Suspense>
                        </BetaProtectedRoute>
                      }
                    />
                  </Route>

                  {/* Redirect unknown routes to home */}
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </div>
          </RouteChangeHandler>
        </Router>
      </AutoLoggingProvider>
    </TimerProvider>
  )
}

export default App
