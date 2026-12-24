import { MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { getCookie } from 'hono/cookie'
import { verifyToken } from '../utils/auth'

// Define the variables that will be set by middleware
export type Variables = {
  userId: string
  user: {
    id: string
    email: string
  }
  validatedBody?: unknown
}

/**
 * Authentication middleware
 * Verifies JWT token and adds user to context
 * Uses the same JWT_SECRET as the main API service
 */
export const authMiddleware: MiddlewareHandler<{
  Bindings: Env
  Variables: Variables
}> = async (c, next) => {
  const authHeader = c.req.header('Authorization')
  const cookieToken = getCookie(c, 'auth-token')

  const token = authHeader?.replace('Bearer ', '') || cookieToken

  if (!token) {
    throw new HTTPException(401, {
      message: 'No authentication token provided',
    })
  }

  if (!c.env.JWT_SECRET) {
    throw new HTTPException(500, {
      message: 'JWT secret not configured',
    })
  }

  try {
    const payload = await verifyToken(token, c.env.JWT_SECRET)

    // Add user info to context variables
    c.set('userId', payload.sub as string)
    c.set('user', {
      id: payload.sub as string,
      email: payload.email as string,
    })

    await next()
  } catch {
    throw new HTTPException(401, { message: 'Invalid or expired token' })
  }
}
