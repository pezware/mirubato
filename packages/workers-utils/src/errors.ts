/**
 * Shared error handling utilities for Cloudflare Workers
 */

/**
 * Base error class for all Worker services
 */
export class WorkerError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode: number = 500,
    public details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'WorkerError'
  }
}

/**
 * Validation error (400)
 */
export class ValidationError extends WorkerError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, 400, details)
    this.name = 'ValidationError'
  }
}

/**
 * Not found error (404)
 */
export class NotFoundError extends WorkerError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('NOT_FOUND', message, 404, details)
    this.name = 'NotFoundError'
  }
}

/**
 * Authentication error (401)
 */
export class AuthenticationError extends WorkerError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('AUTHENTICATION_ERROR', message, 401, details)
    this.name = 'AuthenticationError'
  }
}

/**
 * Rate limit exceeded error (429)
 */
export class RateLimitError extends WorkerError {
  constructor(message: string, retryAfter?: number) {
    super('RATE_LIMIT_EXCEEDED', message, 429, { retry_after: retryAfter })
    this.name = 'RateLimitError'
  }
}

/**
 * Internal server error (500)
 */
export class InternalError extends WorkerError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INTERNAL_ERROR', message, 500, details)
    this.name = 'InternalError'
  }
}
