import { Hono } from 'hono'
import type { Env } from '../../index'
import { authMiddleware, validateBody, type Variables } from '../middleware'
import { DatabaseHelpers } from '../../utils/database'
import { readPreferences, updatePreferences } from '../../utils/preferences'
import { schemas } from '../../utils/validation'
import { APIError, InternalError, NotFoundError } from '@mirubato/workers-utils'

export const userHandler = new Hono<{ Bindings: Env; Variables: Variables }>()

// All user endpoints require authentication
userHandler.use('/*', authMiddleware)

/**
 * Get current user
 * GET /api/user/me
 */
userHandler.get('/me', async c => {
  const userId = c.get('userId') as string
  const db = new DatabaseHelpers(c.env.DB)

  try {
    const user = await db.findUserById(userId)

    if (!user) {
      throw new NotFoundError('User not found')
    }

    return c.json({
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      authProvider: user.auth_provider,
      role: user.role || 'user',
      createdAt: user.created_at,
    })
  } catch (error) {
    console.error('Error getting user:', error)
    throw error
  }
})

/**
 * Get user preferences
 * GET /api/user/preferences
 */
userHandler.get('/preferences', async c => {
  const userId = c.get('userId') as string

  try {
    return c.json(await readPreferences(c.env.DB, userId))
  } catch (error) {
    console.error('Error getting preferences:', error)
    throw new InternalError('Failed to get preferences')
  }
})

/**
 * Update user preferences
 * PUT /api/user/preferences
 */
userHandler.put(
  '/preferences',
  validateBody(schemas.userPreferences),
  async c => {
    const userId = c.get('userId') as string
    const preferences = c.get('validatedBody') as Record<string, unknown>

    try {
      // The answer has what is stored now, also from other devices
      return c.json({
        success: true,
        preferences: await updatePreferences(c.env.DB, userId, preferences),
      })
    } catch (error) {
      console.error('Error updating preferences:', error)
      throw new InternalError('Failed to update preferences')
    }
  }
)

/**
 * Delete user account
 * DELETE /api/user/me?userId=<the account that the person confirmed>
 */
userHandler.delete('/me', async c => {
  const userId = c.get('userId') as string

  // Another tab can switch the account after the person has confirmed
  const confirmedId = c.req.query('userId')
  if (confirmedId !== undefined && confirmedId !== userId) {
    throw new APIError('Signed in to another account', 409)
  }

  const db = new DatabaseHelpers(c.env.DB)

  try {
    // Delete all user data
    await db.deleteUser(userId)

    // Clear cookies
    setCookie(c, 'auth-token', '', {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: 0,
      path: '/',
    })

    setCookie(c, 'refresh-token', '', {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: 0,
      path: '/',
    })

    return c.json({
      success: true,
      message: 'Account deleted successfully',
    })
  } catch (error) {
    console.error('Error deleting user:', error)
    throw new InternalError('Failed to delete account')
  }
})

// Import necessary functions
import { setCookie } from 'hono/cookie'
