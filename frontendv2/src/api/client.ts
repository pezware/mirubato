import axios, { type AxiosInstance, type AxiosError } from 'axios'
import { getOrCreateDeviceId, generateIdempotencyKey } from '../utils/deviceId'

// Determine API URL based on environment
const getApiUrl = () => {
  const hostname = window.location.hostname

  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname.endsWith('.localhost')
  ) {
    return import.meta.env.VITE_API_URL || 'http://api-mirubato.localhost:9797'
  } else if (hostname.includes('staging')) {
    return 'https://api-staging.mirubato.com'
  } else {
    return 'https://api.mirubato.com'
  }
}

// Create axios instance
export const apiClient: AxiosInstance = axios.create({
  baseURL: getApiUrl(),
  withCredentials: true,
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
})

// Request interceptor to add auth token and idempotency headers
apiClient.interceptors.request.use(
  config => {
    const token = localStorage.getItem('auth-token')
    if (token && config.headers) {
      config.headers.Authorization = `Bearer ${token}`
    }

    // Add idempotency headers for write operations that need duplicate prevention
    if (
      config.method &&
      ['post', 'put', 'patch'].includes(config.method.toLowerCase())
    ) {
      // Add device ID for all write operations
      config.headers['X-Device-ID'] = getOrCreateDeviceId()

      // Add idempotency key for sync operations and entry creation
      if (config.url && isIdempotentOperation(config.url)) {
        config.headers['X-Idempotency-Key'] = generateIdempotencyKey(
          config.method.toUpperCase(),
          config.url,
          config.data
        )
      }
    }

    return config
  },
  error => {
    return Promise.reject(error)
  }
)

// Helper function to determine if an operation needs idempotency protection.
// Sync doesn't: sending the same records again changes nothing, and a replayed
// answer would hide that another device changed them since.
function isIdempotentOperation(url: string): boolean {
  const idempotentPaths = ['/api/logbook', '/api/goals', '/api/repertoire']

  return idempotentPaths.some(path => url.includes(path))
}

// A 401 from these means the link or credential was refused, not that the
// session ended
const signInPaths = ['/api/auth/verify-magic-link', '/api/auth/google']

// The dialog that deletes the account has to say that it still exists, so
// a 401 must not replace the page
const isAccountDeletion = (config?: AxiosError['config']) =>
  config?.method === 'delete' && config.url === '/api/user/me'

// Response interceptor for error handling
apiClient.interceptors.response.use(
  response => response,
  async (error: AxiosError) => {
    const token = localStorage.getItem('auth-token')
    const sent = error.config?.headers?.Authorization
    // Another account may have signed in since; its token is still good
    const isCurrent = !sent || !token || sent === `Bearer ${token}`
    const isSignIn = signInPaths.includes(error.config?.url ?? '')
    if (
      error.response?.status === 401 &&
      isCurrent &&
      !isSignIn &&
      !isAccountDeletion(error.config)
    ) {
      // Token expired or invalid
      localStorage.removeItem('auth-token')
      localStorage.removeItem('refresh-token')
      localStorage.removeItem('mirubato:user')

      // Import dynamically to avoid circular dependencies
      const { useAuthStore } = await import('../stores/authStore')
      await useAuthStore.getState().endSession()

      // Redirect to login if not on public pages or allowed paths
      const publicPaths = ['/', '/auth/verify']
      const allowedPaths = ['/logbook', '/repertoire', '/planning'] // These pages work offline
      const currentPath = window.location.pathname

      // Don't redirect if on public paths or allowed offline paths
      if (
        !publicPaths.includes(currentPath) &&
        !allowedPaths.some(path => currentPath.startsWith(path))
      ) {
        window.location.href = '/'
      }
    }

    return Promise.reject(error)
  }
)

// Helper function for SWR
export const fetcher = (url: string) => apiClient.get(url).then(res => res.data)
