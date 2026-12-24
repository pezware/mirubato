import { nanoid } from 'nanoid'
import type { DbUser, DbSyncMetadata } from '../types/models'

/**
 * Generate a unique ID for database records
 */
export function generateId(prefix?: string): string {
  const id = nanoid()
  return prefix ? `${prefix}_${id}` : id
}

/**
 * Database query helpers
 */
export class DatabaseHelpers {
  constructor(private db: D1Database) {}

  /**
   * Find user by email
   */
  async findUserByEmail(email: string): Promise<DbUser | null> {
    // Use case-insensitive comparison to handle existing tokens with mixed-case emails
    return await this.db
      .prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)')
      .bind(email.toLowerCase().trim())
      .first<DbUser>()
  }

  /**
   * Find user by ID
   */
  async findUserById(id: string): Promise<DbUser | null> {
    return await this.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(id)
      .first<DbUser>()
  }

  /**
   * Create or update user
   */
  async upsertUser(data: {
    email: string
    displayName?: string | null
    authProvider: string
    googleId?: string | null
  }) {
    // Normalize email to lowercase
    const normalizedEmail = data.email.toLowerCase().trim()
    const existingUser = await this.findUserByEmail(normalizedEmail)

    if (existingUser) {
      // Update existing user
      await this.db
        .prepare(
          `
          UPDATE users 
          SET display_name = ?, auth_provider = ?, google_id = ?, updated_at = datetime('now')
          WHERE id = ?
        `
        )
        .bind(
          data.displayName ?? existingUser.display_name,
          data.authProvider,
          data.googleId ?? existingUser.google_id,
          existingUser.id
        )
        .run()

      return existingUser.id
    } else {
      // Create new user
      const userId = generateId('user')

      await this.db
        .prepare(
          `
          INSERT INTO users (id, email, display_name, auth_provider, google_id)
          VALUES (?, ?, ?, ?, ?)
        `
        )
        .bind(
          userId,
          normalizedEmail,
          data.displayName ?? null,
          data.authProvider,
          data.googleId ?? null
        )
        .run()

      return userId
    }
  }

  /**
   * Get sync data for user
   */
  async getSyncData(userId: string, entityType?: string) {
    let query =
      'SELECT * FROM sync_data WHERE user_id = ? AND deleted_at IS NULL'
    const params: unknown[] = [userId]

    if (entityType) {
      query += ' AND entity_type = ?'
      params.push(entityType)
    }

    query += ' ORDER BY updated_at DESC'

    try {
      const result = await this.db
        .prepare(query)
        .bind(...params)
        .all()

      return result
    } catch (error) {
      console.error('Error fetching sync data:', error)
      // An empty result would look like an account without data
      throw error
    }
  }

  /** The highest sequence number of a user's records, deleted ones included. */
  async getLastSeq(userId: string): Promise<number> {
    const lastSeq = await this.db
      .prepare('SELECT MAX(seq) AS seq FROM sync_data WHERE user_id = ?')
      .bind(userId)
      .first<number>('seq')
    return lastSeq ?? 0
  }

  /**
   * Get sync metadata
   */
  async getSyncMetadata(userId: string): Promise<DbSyncMetadata | null> {
    return await this.db
      .prepare('SELECT * FROM sync_metadata WHERE user_id = ?')
      .bind(userId)
      .first<DbSyncMetadata>()
  }

  /**
   * Update sync metadata
   */
  async updateSyncMetadata(
    userId: string,
    syncToken: string,
    deviceCount?: number
  ) {
    try {
      // Ensure deviceCount is never undefined for D1 compatibility
      const count = deviceCount ?? 1

      await this.db
        .prepare(
          `
          INSERT INTO sync_metadata (user_id, last_sync_token, last_sync_time, device_count)
          VALUES (?, ?, datetime('now'), ?)
          ON CONFLICT(user_id)
          DO UPDATE SET 
            last_sync_token = excluded.last_sync_token,
            last_sync_time = excluded.last_sync_time,
            device_count = COALESCE(?, device_count)
        `
        )
        .bind(userId, syncToken, count, count)
        .run()
    } catch (error) {
      console.error('[Database] updateSyncMetadata error:', error)
      console.error('[Database] Params:', { userId, syncToken, deviceCount })
      throw error
    }
  }

  /**
   * Delete user and all associated data
   */
  async deleteUser(userId: string) {
    // Start transaction
    const batch = [
      this.db.prepare('DELETE FROM sync_data WHERE user_id = ?').bind(userId),
      this.db
        .prepare('DELETE FROM sync_metadata WHERE user_id = ?')
        .bind(userId),
      this.db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
    ]

    await this.db.batch(batch)
  }
}

/**
 * Sanitize data to ensure D1 compatibility by converting undefined to null
 */
export function sanitizeForD1(data: unknown, visited = new WeakSet()): unknown {
  if (data === undefined) return null
  if (data === null) return null
  if (Array.isArray(data)) {
    return data.map(item => sanitizeForD1(item, visited))
  }
  if (typeof data === 'object' && data !== null) {
    // Prevent infinite recursion on circular references
    if (visited.has(data)) {
      return {}
    }
    visited.add(data)

    const sanitized: Record<string, unknown> = {}
    Object.entries(data).forEach(([key, value]) => {
      sanitized[key] = sanitizeForD1(value, visited)
    })
    return sanitized
  }
  return data
}

/**
 * Calculate checksum for data
 */
export async function calculateChecksum(data: unknown): Promise<string> {
  // Sort object keys to ensure consistent checksums regardless of key order
  const sortObject = (obj: unknown): unknown => {
    if (obj === null || typeof obj !== 'object') return obj
    if (Array.isArray(obj)) return obj.map(sortObject)

    const sorted: Record<string, unknown> = {}
    Object.keys(obj)
      .sort()
      .forEach(key => {
        sorted[key] = sortObject((obj as Record<string, unknown>)[key])
      })
    return sorted
  }

  const sortedData = sortObject(data)
  const jsonString = JSON.stringify(sortedData)
  const encoder = new TextEncoder()
  const dataBuffer = encoder.encode(jsonString)
  const hashBuffer = await crypto.subtle.digest('SHA-256', dataBuffer)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('')
}
