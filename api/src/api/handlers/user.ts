import { Hono } from 'hono'
import type { Env } from '../../index'
import { authMiddleware, validateBody, type Variables } from '../middleware'
import { DatabaseHelpers } from '../../utils/database'
import { saveSyncRecords } from '../../utils/syncStore'
import { schemas } from '../../utils/validation'
import { editTimeAfter } from '@mirubato/utils'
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
  const db = new DatabaseHelpers(c.env.DB)

  try {
    // Get preferences from sync_data
    const result = await db.getSyncData(userId, 'user_preferences')

    if (!result.results || result.results.length === 0) {
      // Return empty preferences if none found
      return c.json({})
    }

    // Find the user_preferences record for this user
    const preferencesRecord = result.results.find(
      (record: Record<string, unknown>) =>
        record.entity_id === userId && record.entity_type === 'user_preferences'
    )

    if (!preferencesRecord) {
      return c.json({})
    }

    return c.json(JSON.parse(preferencesRecord.data as string))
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
      // Store preferences in sync_data as a special entity. A request brings
      // only the ones that change.
      const stored = await c.env.DB.prepare(
        `SELECT data, updated_at FROM sync_data
         WHERE user_id = ? AND entity_type = 'user_preferences'
           AND entity_id = ? AND deleted_at IS NULL`
      )
        .bind(userId, userId)
        .first<{ data: string; updated_at: string }>()
      const before = stored ? JSON.parse(stored.data) : {}
      await saveSyncRecords(c.env.DB, userId, [
        {
          entityType: 'user_preferences',
          entityId: userId,
          data: {
            ...before,
            ...preferences,
            updatedAt: stored
              ? editTimeAfter(before, stored.updated_at)
              : new Date().toISOString(),
          },
        },
      ])

      return c.json({
        success: true,
        preferences,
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
