import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route, Navigate } from 'react-router-dom'
import App from '../../App'
import { useAuthStore } from '../../stores/authStore'
import { useLogbookStore } from '../../stores/logbookStore'

// Mock the stores
vi.mock('../../stores/authStore')

// Mock SyncProvider component
vi.mock('../../components/SyncProvider', () => ({
  SyncProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}))

// Mock utils
vi.mock('../../utils/migrations/lowercaseMigration', () => ({
  runLowercaseMigration: vi.fn(),
}))

vi.mock('../../modules/auto-logging', () => ({
  AutoLoggingProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}))

// Import pages for test components
import HomePage from '../../pages/Home'
import LogbookPage from '../../pages/Logbook'
import AuthVerifyPage from '../../pages/AuthVerify'

// Mock pages
vi.mock('../../pages/Home', () => ({
  default: () => <div data-testid="home-page">Home Page</div>,
}))

vi.mock('../../pages/Logbook', () => ({
  default: () => <div data-testid="logbook-page">Logbook Page</div>,
}))

vi.mock('../../pages/AuthVerify', () => ({
  default: () => <div data-testid="auth-verify-page">Auth Verify Page</div>,
}))

vi.mock('../../pages/Toolbox', () => ({
  default: () => <div data-testid="toolbox-page">Toolbox Page</div>,
}))

// Mock ProtectedRoute to just render children
vi.mock('../../components/ProtectedRoute', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

describe('App', () => {
  const mockRefreshAuth = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    ;(useAuthStore as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      refreshAuth: mockRefreshAuth,
      user: null,
      isAuthenticated: false,
      isAuthInitialized: true, // Set to true to avoid loading screen
      login: vi.fn(),
      logout: vi.fn(),
      isLoading: false,
      error: null,
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should render the app with router', () => {
    const { container } = render(<App />)
    expect(container.querySelector('.min-h-screen')).toBeInTheDocument()
  })

  it('should call initialization functions on mount', async () => {
    render(<App />)

    await waitFor(() => {
      // refreshAuth is now called twice: once on mount and once from RouteChangeHandler
      expect(mockRefreshAuth).toHaveBeenCalledTimes(2)
    })
  })

  it('does not fetch everything again on every page change', async () => {
    const push = vi
      .spyOn(useLogbookStore.getState(), 'pushLocalEntriesToServer')
      .mockResolvedValue({ pushed: 0, failed: 0 })
    render(<App />)
    await waitFor(() => expect(mockRefreshAuth).toHaveBeenCalledTimes(2))

    act(() => {
      window.history.pushState({}, '', '/about')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(mockRefreshAuth).toHaveBeenCalledTimes(2)
    window.history.pushState({}, '', '/')
  })

  it('refreshes when the connection is back', async () => {
    render(<App />)
    await waitFor(() => expect(mockRefreshAuth).toHaveBeenCalledTimes(2))
    act(() => void window.dispatchEvent(new Event('online')))
    expect(mockRefreshAuth).toHaveBeenCalledTimes(3)
  })

  it('tries again on a page change if the server was not reached', async () => {
    vi.mocked(localStorage.getItem).mockImplementation(key =>
      key === 'auth-token' ? 'of-anna' : null
    )
    render(<App />)
    await waitFor(() => expect(mockRefreshAuth).toHaveBeenCalledTimes(2))
    act(() => {
      window.history.pushState({}, '', '/about')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(() => expect(mockRefreshAuth).toHaveBeenCalledTimes(3))
    vi.mocked(localStorage.getItem).mockReset()
    window.history.pushState({}, '', '/')
  })

  it('follows another tab that signs in to another account', async () => {
    const endSession = vi.fn().mockResolvedValue(undefined)
    const state = {
      isAuthInitialized: true,
      refreshAuth: mockRefreshAuth,
      user: { id: 'anna' },
      endSession,
    }
    vi.mocked(useAuthStore).mockReturnValue(state)
    useAuthStore.getState = vi.fn(() => state) as never
    render(<App />)
    await waitFor(() => expect(mockRefreshAuth).toHaveBeenCalledTimes(2))

    const store = (id: string) => {
      vi.mocked(localStorage.getItem).mockImplementation(key =>
        key === 'mirubato:user' ? JSON.stringify({ id }) : null
      )
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'mirubato:user' })
      )
    }
    store('anna')
    expect(endSession).not.toHaveBeenCalled()
    store('ben')
    await waitFor(() => expect(mockRefreshAuth).toHaveBeenCalledTimes(3))
    expect(endSession).toHaveBeenCalledTimes(1)
  })

  it('starts over when another tab has deleted its account', () => {
    const replace = vi.fn()
    const { location } = window
    Object.defineProperty(window, 'location', {
      value: { ...location, replace },
      configurable: true,
      writable: true,
    })
    const state = {
      isAuthInitialized: true,
      refreshAuth: mockRefreshAuth,
      user: { id: 'ben' } as { id: string } | null,
    }
    vi.mocked(useAuthStore).mockReturnValue(state)
    useAuthStore.getState = vi.fn(() => state) as never
    const { unmount } = render(<App />)
    const deleted = () =>
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'mirubato:account-deleted',
          newValue: 'anna',
        })
      )

    deleted()
    expect(replace).not.toHaveBeenCalled()
    state.user = { id: 'anna' }
    deleted()
    state.user = null
    deleted()
    expect(replace).toHaveBeenCalledTimes(2)

    unmount()
    Object.defineProperty(window, 'location', {
      value: location,
      configurable: true,
      writable: true,
    })
  })

  it('should render home page at root path', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/auth/verify" element={<AuthVerifyPage />} />
          <Route path="/logbook" element={<LogbookPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByTestId('home-page')).toBeInTheDocument()
  })

  it('should render auth verify page at /auth/verify', () => {
    render(
      <MemoryRouter initialEntries={['/auth/verify']}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/auth/verify" element={<AuthVerifyPage />} />
          <Route path="/logbook" element={<LogbookPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByTestId('auth-verify-page')).toBeInTheDocument()
  })

  it('should render logbook page at /logbook', () => {
    render(
      <MemoryRouter initialEntries={['/logbook']}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/auth/verify" element={<AuthVerifyPage />} />
          <Route path="/logbook" element={<LogbookPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByTestId('logbook-page')).toBeInTheDocument()
  })

  it('should redirect unknown routes to home', () => {
    render(
      <MemoryRouter initialEntries={['/unknown-route']}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/auth/verify" element={<AuthVerifyPage />} />
          <Route path="/logbook" element={<LogbookPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByTestId('home-page')).toBeInTheDocument()
  })

  it.each([
    '/dictionary',
    '/dictionary/en/allegro',
    '/dictionary/de/Tempo%20I',
  ])('should redirect the old link %s to the toolbox', async path => {
    window.history.pushState({}, '', path)

    render(<App />)

    expect(await screen.findByTestId('toolbox-page')).toBeInTheDocument()
    expect(window.location.pathname).toBe('/toolbox')

    window.history.pushState({}, '', '/')
  })

  it('should call initialization in correct order', async () => {
    const { runLowercaseMigration } = await import(
      '../../utils/migrations/lowercaseMigration'
    )

    const callOrder: string[] = []

    ;(runLowercaseMigration as ReturnType<typeof vi.fn>).mockImplementation(
      () => {
        callOrder.push('runLowercaseMigration')
      }
    )

    mockRefreshAuth.mockImplementation(() => {
      callOrder.push('refreshAuth')
    })

    render(<App />)

    await waitFor(() => {
      // refreshAuth is called twice now: once on mount and once on initial route
      expect(callOrder).toEqual([
        'refreshAuth',
        'runLowercaseMigration',
        'refreshAuth',
      ])
    })
  })
})
