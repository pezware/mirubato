/**
 * Rate Limiting Middleware for Cloudflare Workers
 * Supports multiple strategies: fixed window, tiered, sliding window, progressive
 */

import { Context, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'

/**
 * Environment bindings required for rate limiting
 * Services using this must provide a KV namespace bound as CACHE
 */
export interface RateLimitEnv {
  CACHE: KVNamespace
}

export interface RateLimitOptions {
  /** Time window in milliseconds (default: 60000 = 1 minute) */
  windowMs?: number
  /** Max requests per window (default: 100) */
  max?: number
  /** Function to generate rate limit key */
  keyGenerator?: (c: Context) => string
  /** Function to skip rate limiting for certain requests */
  skip?: (c: Context) => boolean
  /** Custom handler for rate limit exceeded */
  handler?: (c: Context) => Response | Promise<Response>
  /** Send rate limit headers (default: true) */
  headers?: boolean
  /** Custom rate limit exceeded message */
  message?: string
}

interface RateLimitRecord {
  count: number
  resetTime: number
}

/**
 * Generate default rate limit key based on user ID or IP
 */
function generateDefaultKey(c: Context): string {
  // Try to get user ID first
  const userId = c.get('userId' as never)
  if (userId) {
    return `user:${userId}`
  }

  // Fall back to IP address
  const ip =
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0] ||
    'unknown'

  return `ip:${ip}`
}

/**
 * Basic fixed-window rate limiter using Cloudflare KV
 *
 * @example
 * ```ts
 * app.use('/api/*', rateLimit({ max: 100, windowMs: 60000 }))
 * ```
 */
export function rateLimit(options: RateLimitOptions = {}) {
  const {
    windowMs = 60000,
    max = 100,
    keyGenerator,
    skip,
    handler,
    headers = true,
    message = 'Too many requests, please try again later',
  } = options

  return async (c: Context<{ Bindings: RateLimitEnv }>, next: Next) => {
    // Skip if condition is met
    if (skip && skip(c)) {
      return await next()
    }

    // Generate rate limit key
    const key = keyGenerator ? keyGenerator(c) : generateDefaultKey(c)
    const rateLimitKey = `ratelimit:${key}`

    try {
      // Get current count
      const record = (await c.env.CACHE.get(
        rateLimitKey,
        'json'
      )) as RateLimitRecord | null
      const now = Date.now()

      let count = 0
      let resetTime = now + windowMs

      if (record && record.resetTime > now) {
        count = record.count
        resetTime = record.resetTime
      } else {
        count = 0
      }

      // Increment count
      count++

      // Check if limit exceeded
      if (count > max) {
        if (headers) {
          c.header('X-RateLimit-Limit', max.toString())
          c.header('X-RateLimit-Remaining', '0')
          c.header('X-RateLimit-Reset', new Date(resetTime).toISOString())
          c.header(
            'Retry-After',
            Math.ceil((resetTime - now) / 1000).toString()
          )
        }

        if (handler) {
          return await handler(c)
        }

        throw new HTTPException(429, {
          message,
          res: c.json(
            {
              error: 'Too Many Requests',
              message,
              retryAfter: Math.ceil((resetTime - now) / 1000),
            },
            429
          ),
        })
      }

      // Update count in KV
      const ttl = Math.max(60, Math.ceil((resetTime - now) / 1000))
      await c.env.CACHE.put(
        rateLimitKey,
        JSON.stringify({ count, resetTime } as RateLimitRecord),
        { expirationTtl: ttl }
      )

      // Add rate limit headers
      if (headers) {
        c.header('X-RateLimit-Limit', max.toString())
        c.header('X-RateLimit-Remaining', (max - count).toString())
        c.header('X-RateLimit-Reset', new Date(resetTime).toISOString())
      }

      await next()
    } catch (error) {
      if (error instanceof HTTPException) {
        throw error
      }
      console.error('Rate limit error:', error)
      await next()
    }
  }
}

/**
 * Tiered rate limiting with different limits based on user type
 *
 * @example
 * ```ts
 * app.use('/api/*', tieredRateLimit({
 *   anonymous: { max: 30, windowMs: 60000 },
 *   authenticated: { max: 100, windowMs: 60000 },
 *   premium: { max: 500, windowMs: 60000 },
 * }))
 * ```
 */
export function tieredRateLimit(tiers: {
  anonymous?: RateLimitOptions
  authenticated?: RateLimitOptions
  premium?: RateLimitOptions
}) {
  return async (c: Context<{ Bindings: RateLimitEnv }>, next: Next) => {
    const userId = c.get('userId' as never)
    const userTier = (c.get('userTier' as never) || 'anonymous') as string

    let options: RateLimitOptions | undefined

    if (!userId && tiers.anonymous) {
      options = tiers.anonymous
    } else if (userId && userTier === 'premium' && tiers.premium) {
      options = tiers.premium
    } else if (userId && tiers.authenticated) {
      options = tiers.authenticated
    }

    if (options) {
      const middleware = rateLimit(options)
      return await middleware(c, next)
    }

    await next()
  }
}

/**
 * Create a rate limiter factory with pre-configured options
 *
 * @example
 * ```ts
 * const rateLimiters = createRateLimiters({
 *   strict: { max: 10, windowMs: 60000 },
 *   standard: { max: 60, windowMs: 60000 },
 *   authenticated: { max: 100, windowMs: 60000 },
 * })
 *
 * app.use('/api/render/*', rateLimiters.strict)
 * app.use('/api/*', rateLimiters.standard)
 * ```
 */
export function createRateLimiters<T extends Record<string, RateLimitOptions>>(
  configs: T
): { [K in keyof T]: ReturnType<typeof rateLimit> } {
  const limiters = {} as { [K in keyof T]: ReturnType<typeof rateLimit> }

  for (const [name, config] of Object.entries(configs)) {
    limiters[name as keyof T] = rateLimit(config)
  }

  return limiters
}
