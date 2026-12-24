/**
 * Cache manager for practice reports data
 * Implements client-side caching for computed analytics to improve performance
 */

interface CacheEntry<T> {
  data: T
  timestamp: number
  ttl: number
}

const DEFAULT_TTL = 5 * 60 * 1000 // 5 minutes

class ReportsCacheManager {
  private cache: Map<string, CacheEntry<unknown>> = new Map()

  /**
   * Check if a cache entry is still valid
   */
  private isValid(entry: CacheEntry<unknown>): boolean {
    return Date.now() - entry.timestamp < entry.ttl
  }

  /**
   * Generic get method for any cache key
   */
  get(key: string): unknown | null {
    const entry = this.cache.get(key)
    if (entry && this.isValid(entry)) {
      return entry.data
    }

    // Clean up expired entry
    if (entry) {
      this.cache.delete(key)
    }

    return null
  }

  /**
   * Generic set method for any cache key
   */
  set(key: string, data: unknown): void {
    this.cache.set(key, {
      data,
      timestamp: Date.now(),
      ttl: DEFAULT_TTL,
    })
  }
}

// Export singleton instance
export const reportsCache = new ReportsCacheManager()
