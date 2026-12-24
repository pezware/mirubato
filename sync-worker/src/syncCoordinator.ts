/**
 * SyncCoordinator Durable Object
 * Handles real-time synchronization for practice log entries and repertoire pieces
 */

import {
  validateSyncEvent,
  sanitizeEntry,
  sanitizeRepertoireItem,
  sanitizePracticePlan,
  sanitizePlanOccurrence,
  ResponseEventSchema,
  LogbookEntrySchema,
  RepertoireItemSchema,
  PlanOccurrenceSchema,
  type LogbookEntry,
  type RepertoireItem,
  type PracticePlan,
  type PlanOccurrence,
} from './schemas'
import { z } from 'zod'
import { decideSync, type SyncRecordData } from '@mirubato/utils'
import type { D1Database } from '@cloudflare/workers-types'

const MAX_SAVE_ATTEMPTS = 5

type SyncedEntityType =
  | 'logbook_entry'
  | 'repertoire_item'
  | 'practice_plan'
  | 'plan_occurrence'

interface SaveResult {
  /** `stale` and `deleted` mean that the change lost and was not saved. */
  status: 'saved' | 'unchanged' | 'stale' | 'deleted'
  /** The stored row's sequence number, if there is a row. */
  seq: number | null
  /** What is stored now. */
  data: SyncRecordData
}

type RejectedSave = SaveResult & { status: 'stale' | 'deleted' }

const isRejected = (result: SaveResult | null): result is RejectedSave =>
  result?.status === 'stale' || result?.status === 'deleted'

const BULK_SYNC_CHUNK_SIZE = 250

// Environment bindings for the sync worker
export interface SyncWorkerEnv {
  DB: D1Database
  SYNC_COORDINATOR: DurableObjectNamespace
  ENVIRONMENT?: string
  LOG_LEVEL?: string
}

export interface SyncEvent {
  type:
    | 'ENTRY_CREATED'
    | 'ENTRY_UPDATED'
    | 'ENTRY_DELETED'
    | 'PIECE_ADDED'
    | 'PIECE_UPDATED'
    | 'PIECE_REMOVED'
    | 'PIECE_DISSOCIATED'
    | 'PLAN_CREATED'
    | 'PLAN_UPDATED'
    | 'PLAN_OCCURRENCE_COMPLETED'
    | 'BULK_SYNC'
    | 'REPERTOIRE_BULK_SYNC'
    | 'SYNC_REQUEST'
    | 'PING'
    // Response-only event types
    | 'WELCOME'
    | 'ERROR'
    | 'PONG'
    | 'SYNC_RESPONSE'
  userId?: string
  timestamp: string
  entry?: LogbookEntry
  entries?: LogbookEntry[]
  entryId?: string
  piece?: RepertoireItem
  pieces?: RepertoireItem[]
  plan?: PracticePlan
  occurrences?: PlanOccurrence[]
  occurrence?: PlanOccurrence
  scoreId?: string
  lastSyncTime?: string
  lastSeq?: number
  seq?: number
  message?: string
  error?: string
}

export interface ClientInfo {
  websocket: WebSocket
  userId: string
  connectedAt: Date
  lastPing: Date
}

export class SyncCoordinator implements DurableObject {
  private clients = new Map<string, ClientInfo>()
  private storage: DurableObjectStorage
  private env: SyncWorkerEnv
  private coordinatorUserId: string | null = null
  private queues = new Map<string, Promise<void>>()

  constructor(state: DurableObjectState, env: SyncWorkerEnv) {
    this.storage = state.storage
    this.env = env
  }

  /**
   * Save one record, keeping the newer copy (see decideSync). With a
   * `deletedAt` in the data, the record is deleted.
   *
   * The api writes to the same rows, so the write only succeeds if the row is
   * still what the decision was based on. Otherwise it is read again.
   */
  private async saveRecord(
    userId: string,
    entityType: SyncedEntityType,
    entityId: string,
    data: SyncRecordData
  ): Promise<SaveResult | null> {
    if (!this.env.DB) {
      console.warn('⚠️ Database not configured, skipping persistence')
      return null
    }

    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
      const row = await this.env.DB.prepare(
        `
        SELECT id, data, deleted_at, version, seq, updated_at FROM sync_data
        WHERE user_id = ? AND entity_type = ? AND entity_id = ?
      `
      )
        .bind(userId, entityType, entityId)
        .first<{
          id: string
          data: string
          deleted_at: string | null
          version: number | null
          seq: number | null
          updated_at: string | null
        }>()
      const storedData: SyncRecordData = row ? this.parseStored(row.data) : {}
      const decision = decideSync(
        row && {
          data: storedData,
          deletedAt: row.deleted_at,
          savedAt: row.updated_at,
        },
        data
      )

      if (decision.action !== 'write' && decision.action !== 'delete') {
        return {
          status: decision.action,
          seq: row?.seq ?? null,
          data: storedData,
        }
      }

      const newData = decision.action === 'write' ? decision.data : storedData
      const values = [
        JSON.stringify(newData),
        await this.calculateChecksum(newData),
        typeof data.device_id === 'string' ? data.device_id : 'sync-worker',
        decision.action === 'delete' ? decision.deletedAt : null,
      ]

      // One transaction: nobody sees the sequence number without the row
      const [, written] = await this.env.DB.batch<{ seq: number }>([
        this.env.DB.prepare(
          `
          INSERT INTO sync_sequence (id, current_value) VALUES (1, 1)
          ON CONFLICT(id) DO UPDATE SET current_value = current_value + 1
        `
        ),
        row
          ? this.env.DB.prepare(
              `
              UPDATE sync_data
              SET data = ?, checksum = ?, device_id = ?, deleted_at = ?,
                  updated_at = CURRENT_TIMESTAMP,
                  version = COALESCE(version, 0) + 1,
                  seq = (SELECT current_value FROM sync_sequence WHERE id = 1)
              WHERE id = ? AND version IS ? AND deleted_at IS ?
              RETURNING seq
            `
            ).bind(...values, row.id, row.version, row.deleted_at)
          : this.env.DB.prepare(
              `
              INSERT INTO sync_data (
                data, checksum, device_id, deleted_at,
                id, user_id, entity_type, entity_id, version, seq
              )
              VALUES (
                ?, ?, ?, ?, ?, ?, ?, ?, 1,
                (SELECT current_value FROM sync_sequence WHERE id = 1)
              )
              ON CONFLICT DO NOTHING
              RETURNING seq
            `
            ).bind(
              ...values,
              `sync_${crypto.randomUUID()}`,
              userId,
              entityType,
              entityId
            ),
      ])

      const seq = written.results[0]?.seq
      if (typeof seq === 'number') {
        await this.updateSyncMetadata(userId, seq)
        return { status: 'saved', seq, data: newData }
      }
    }

    throw new Error(
      `Could not save ${entityType} ${entityId}: it keeps changing`
    )
  }

  private parseStored(json: string): SyncRecordData {
    try {
      return JSON.parse(json) as SyncRecordData
    } catch {
      return {}
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'POST' && url.pathname === '/broadcast') {
      return this.handleBroadcastRequest(request)
    }

    // Handle WebSocket upgrade
    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocketUpgrade(request)
    }

    // Handle HTTP requests (for debugging/monitoring)
    if (url.pathname === '/status') {
      return new Response(
        JSON.stringify({
          connectedClients: this.clients.size,
          clients: Array.from(this.clients.values()).map(client => ({
            userId: client.userId,
            connectedAt: client.connectedAt.toISOString(),
            lastPing: client.lastPing.toISOString(),
          })),
        }),
        {
          headers: { 'Content-Type': 'application/json' },
        }
      )
    }

    return new Response('Not found', { status: 404 })
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const userId = url.searchParams.get('userId')
    const authenticated = url.searchParams.get('authenticated')
    const email = url.searchParams.get('email')

    // Ensure this request came through authentication
    if (!authenticated || authenticated !== 'true') {
      console.error('WebSocket connection attempt without authentication')
      return new Response('Unauthorized', { status: 401 })
    }

    if (!userId) {
      return new Response('Missing userId', { status: 400 })
    }

    // Create WebSocket pair
    const [client, server] = Object.values(new WebSocketPair())

    // Accept the WebSocket connection
    server.accept()

    // Generate unique client ID
    const clientId = `${userId}:${Date.now()}:${Math.random().toString(36).substr(2, 9)}`

    // Store client info
    const clientInfo: ClientInfo = {
      websocket: server,
      userId,
      connectedAt: new Date(),
      lastPing: new Date(),
    }

    this.clients.set(clientId, clientInfo)
    this.coordinatorUserId = this.coordinatorUserId || userId

    console.log(
      `🔗 Client connected: ${clientId} (Total: ${this.clients.size})`
    )

    // Set up event handlers
    server.addEventListener('message', async event => {
      try {
        await this.handleMessage(clientId, event.data as string)
      } catch (error) {
        console.error(`❌ Error handling message from ${clientId}:`, error)
      }
    })

    server.addEventListener('close', event => {
      this.clients.delete(clientId)
      console.log(
        `🔌 Client disconnected: ${clientId} (Code: ${event.code}, Reason: ${event.reason})`
      )
    })

    server.addEventListener('error', event => {
      console.error(`❌ WebSocket error for ${clientId}:`, event)
      this.clients.delete(clientId)
    })

    // Send welcome message
    this.sendToClient(clientId, {
      type: 'WELCOME',
      timestamp: new Date().toISOString(),
      message: 'Connected to Mirubato sync',
    })

    // Hibernation-friendly: Allow Cloudflare to hibernate this Durable Object
    // when there are no active operations
    server.addEventListener('close', () => {
      if (this.clients.size === 0) {
        console.log('🔋 All clients disconnected, ready for hibernation')
      }
    })

    return new Response(null, {
      status: 101,
      webSocket: client,
    })
  }

  /** One device's messages in turn, so a deletion can't overtake its entry. */
  private handleMessage(clientId: string, data: string): Promise<void> {
    // Looked up now, because the device can be gone when its turn comes
    const client = this.clients.get(clientId)
    if (!client) {
      console.warn(`⚠️ Message from unknown client: ${clientId}`)
      return Promise.resolve()
    }
    const previous = this.queues.get(clientId) ?? Promise.resolve()
    const current = previous
      .catch(() => {})
      .then(() => this.processMessage(clientId, client, data))
      .finally(() => {
        if (this.queues.get(clientId) === current) this.queues.delete(clientId)
      })
    this.queues.set(clientId, current)
    return current
  }

  private async processMessage(
    clientId: string,
    client: ClientInfo,
    data: string
  ): Promise<void> {
    let rawEvent: any
    try {
      rawEvent = JSON.parse(data)
    } catch (error) {
      console.error(`❌ Invalid JSON from ${clientId}:`, data)
      this.sendToClient(clientId, {
        type: 'ERROR',
        error: 'Invalid JSON format',
        timestamp: new Date().toISOString(),
      })
      return
    }

    // Validate the sync event
    const event = validateSyncEvent(rawEvent)
    if (!event) {
      console.error(`❌ Invalid sync event from ${clientId}:`, rawEvent)
      this.sendToClient(clientId, {
        type: 'ERROR',
        error: 'Invalid sync event format',
        timestamp: new Date().toISOString(),
      })
      return
    }

    // Update last ping time
    client.lastPing = new Date()

    console.log(`📥 Received ${event.type} from ${clientId}`)

    switch (event.type) {
      case 'PING':
        // Respond to heartbeat
        this.sendToClient(clientId, {
          type: 'PONG',
          timestamp: new Date().toISOString(),
        })
        break

      case 'SYNC_REQUEST':
        // Client requesting initial sync
        await this.handleSyncRequest(clientId, event)
        break

      case 'ENTRY_CREATED':
      case 'ENTRY_UPDATED':
      case 'ENTRY_DELETED':
        // Broadcast change to other clients
        await this.handleEntryChange(clientId, client, event)
        break

      case 'PIECE_ADDED':
      case 'PIECE_UPDATED':
      case 'PIECE_REMOVED':
      case 'PIECE_DISSOCIATED':
        // Broadcast repertoire change to other clients
        await this.handlePieceChange(clientId, client, event)
        break

      case 'PLAN_CREATED':
      case 'PLAN_UPDATED':
      case 'PLAN_OCCURRENCE_COMPLETED':
        await this.handlePlanningChange(clientId, event, {
          userId: client.userId,
        })
        break

      default:
        console.warn(`⚠️ Unknown event type: ${event.type}`)
    }
  }

  private async handleSyncRequest(
    clientId: string,
    event: SyncEvent
  ): Promise<void> {
    const client = this.clients.get(clientId)
    if (!client) return

    const requestedLastSeq =
      typeof event.lastSeq === 'number' && event.lastSeq >= 0
        ? event.lastSeq
        : 0

    console.log(
      `🔄 Sync request from ${clientId}, lastSeq: ${requestedLastSeq}, lastSyncTime: ${event.lastSyncTime}`
    )

    // Determine baseline time safely (guard against invalid or future client clocks)
    let lastSyncTime = Date.now() - 7 * 24 * 60 * 60 * 1000 // Default to last 7 days
    if (event.lastSyncTime) {
      const parsed = Date.parse(event.lastSyncTime)
      if (Number.isFinite(parsed) && parsed <= Date.now()) {
        lastSyncTime = parsed
      }
    }

    // Fetch recent changes from database
    if (this.env.DB) {
      try {
        // Read first: what is saved while the changes are read may be missing
        // from them, so the device has to ask for it again
        const savedSeq = await this.env.DB.prepare(
          'SELECT MAX(seq) AS seq FROM sync_data WHERE user_id = ?'
        )
          .bind(client.userId)
          .first<number>('seq')

        const { count: entryMutations } = await this.streamSyncData<
          z.infer<typeof LogbookEntrySchema>
        >({
          clientId,
          userId: client.userId,
          entityType: 'logbook_entry',
          eventType: 'BULK_SYNC',
          lastSeq: requestedLastSeq,
          fallbackSeconds: lastSyncTime / 1000,
          rowParser: row => {
            try {
              const parsed = JSON.parse(row.data as string)
              return sanitizeEntry(parsed)
            } catch (error) {
              console.error('Failed to parse logbook entry row:', error)
              return null
            }
          },
          handleDelete: (row, rowSeq) => {
            const timestamp = new Date().toISOString()
            this.sendToClient(clientId, {
              type: 'ENTRY_DELETED',
              entryId: row.entity_id as string,
              timestamp,
              seq: rowSeq,
              lastSeq: rowSeq,
            })
            console.log(
              `🗑️ Sent ENTRY_DELETED for ${row.entity_id} (seq ${rowSeq}) to ${clientId}`
            )
          },
        })

        const { count: pieceMutations } = await this.streamSyncData<
          z.infer<typeof RepertoireItemSchema>
        >({
          clientId,
          userId: client.userId,
          entityType: 'repertoire_item',
          eventType: 'REPERTOIRE_BULK_SYNC',
          lastSeq: requestedLastSeq,
          fallbackSeconds: lastSyncTime / 1000,
          rowParser: row => {
            try {
              const parsed = JSON.parse(row.data as string)
              return sanitizeRepertoireItem(parsed)
            } catch (error) {
              console.error('Failed to parse repertoire row:', error)
              return null
            }
          },
          handleDelete: (row, rowSeq) => {
            const timestamp = new Date().toISOString()
            this.sendToClient(clientId, {
              type: 'PIECE_REMOVED',
              scoreId: row.entity_id as string,
              timestamp,
              seq: rowSeq,
              lastSeq: rowSeq,
            })
            console.log(
              `🗑️ Sent PIECE_REMOVED for ${row.entity_id} (seq ${rowSeq}) to ${clientId}`
            )
          },
        })

        const highestSeq = Math.max(requestedLastSeq, savedSeq ?? 0)

        this.sendToClient(clientId, {
          type: 'SYNC_RESPONSE',
          timestamp: new Date().toISOString(),
          message:
            entryMutations === 0 && pieceMutations === 0
              ? 'No new data to sync'
              : 'Sync complete',
          lastSeq: highestSeq,
        })
      } catch (error) {
        console.error('Failed to fetch sync data:', error)
        // Fallback response on error
        this.sendToClient(clientId, {
          type: 'SYNC_RESPONSE',
          timestamp: new Date().toISOString(),
          message: 'Error fetching sync data',
          lastSeq: requestedLastSeq,
        })
      }
    } else {
      // Fallback response if no database
      this.sendToClient(clientId, {
        type: 'SYNC_RESPONSE',
        timestamp: new Date().toISOString(),
        message: 'Sync not available',
        lastSeq: requestedLastSeq,
      })
    }
  }

  private async streamSyncData<T>(options: {
    clientId: string
    userId: string
    entityType: 'logbook_entry' | 'repertoire_item'
    eventType: 'BULK_SYNC' | 'REPERTOIRE_BULK_SYNC'
    lastSeq: number
    fallbackSeconds: number
    rowParser: (row: Record<string, unknown>) => T | null
    handleDelete?: (row: Record<string, unknown>, seq: number) => void
  }): Promise<{ count: number; lastSeq: number }> {
    if (!this.env.DB) {
      return { count: 0, lastSeq: options.lastSeq }
    }

    const {
      clientId,
      userId,
      entityType,
      eventType,
      lastSeq,
      fallbackSeconds,
      rowParser,
    } = options

    let cursorSeq = Math.max(0, lastSeq)
    let totalSent = 0
    let chunkIndex = 0
    let highestSeq = cursorSeq
    let usedFallback = false

    while (true) {
      const query = await this.env.DB.prepare(
        `
        SELECT entity_id, data, seq, deleted_at
        FROM sync_data
        WHERE user_id = ?
          AND entity_type = ?
          AND seq > ?
        ORDER BY seq ASC
        LIMIT ?
      `
      )
        .bind(userId, entityType, cursorSeq, BULK_SYNC_CHUNK_SIZE)
        .all()

      let rows = (query.results as Array<any>) || []

      if (rows.length === 0 && !usedFallback && cursorSeq === lastSeq) {
        usedFallback = true
        const fallbackQuery = await this.env.DB.prepare(
          `
          SELECT entity_id, data, seq, deleted_at
          FROM sync_data
          WHERE user_id = ?
            AND entity_type = ?
            AND datetime(updated_at) > datetime(?, 'unixepoch', 'subsec')
          ORDER BY seq ASC
          LIMIT ?
        `
        )
          .bind(userId, entityType, fallbackSeconds, BULK_SYNC_CHUNK_SIZE)
          .all()

        rows = (fallbackQuery.results as Array<any>) || []
      }

      if (rows.length === 0) {
        break
      }

      const payload: T[] = []
      let chunkMaxSeq = cursorSeq

      for (const row of rows) {
        const rowSeq =
          typeof row.seq === 'number' && Number.isFinite(row.seq)
            ? row.seq
            : cursorSeq
        chunkMaxSeq = Math.max(chunkMaxSeq, rowSeq)
        if (row.deleted_at) {
          if (options.handleDelete) {
            try {
              options.handleDelete(row, rowSeq)
            } catch (error) {
              console.error(
                `Failed to handle deletion for ${row.entity_id}:`,
                error
              )
            }
          } else {
            console.warn(
              `Deletion encountered for ${row.entity_id} without handler`
            )
          }
          totalSent += 1
          highestSeq = Math.max(highestSeq, rowSeq)
          continue
        }

        const parsed = rowParser(row)
        if (!parsed) continue
        payload.push(parsed)
      }

      if (payload.length > 0) {
        const timestamp = new Date().toISOString()
        if (eventType === 'BULK_SYNC') {
          this.sendToClient(clientId, {
            type: 'BULK_SYNC',
            entries: payload as LogbookEntry[],
            timestamp,
            lastSeq: chunkMaxSeq,
          })
          console.log(
            `📦 Sent ${payload.length} entries (chunk ${chunkIndex}) to ${clientId} (seq ≤ ${chunkMaxSeq})`
          )
        } else {
          this.sendToClient(clientId, {
            type: 'REPERTOIRE_BULK_SYNC',
            pieces: payload as RepertoireItem[],
            timestamp,
            lastSeq: chunkMaxSeq,
          })
          console.log(
            `🎵 Sent ${payload.length} repertoire pieces (chunk ${chunkIndex}) to ${clientId} (seq ≤ ${chunkMaxSeq})`
          )
        }

        totalSent += payload.length
        highestSeq = Math.max(highestSeq, chunkMaxSeq)
      }

      if (chunkMaxSeq === cursorSeq) {
        console.warn(
          `⚠️ Sync chunk did not advance sequence cursor for ${entityType}; stopping to avoid loop`
        )
        break
      }

      cursorSeq = chunkMaxSeq
      chunkIndex += 1

      if (rows.length < BULK_SYNC_CHUNK_SIZE) {
        break
      }
    }

    return { count: totalSent, lastSeq: highestSeq }
  }

  private async handleEntryChange(
    senderId: string,
    sender: ClientInfo,
    event: SyncEvent
  ): Promise<void> {
    // Sanitize entry data if present
    if ('entry' in event && event.entry) {
      const sanitized = sanitizeEntry(event.entry)
      if (!sanitized) {
        console.error(`❌ Failed to sanitize entry from ${senderId}`)
        this.sendToClient(senderId, {
          type: 'ERROR',
          error: 'Invalid entry data',
          timestamp: new Date().toISOString(),
        })
        return
      }
      event.entry = sanitized
    }

    console.log(
      `📤 Broadcasting ${event.type} from ${senderId} to ${this.clients.size - 1} other clients`
    )

    let result: SaveResult | null = null
    // Save to database for persistence and recovery
    try {
      result = await this.saveEntryToDatabase(event, sender.userId)
    } catch (error) {
      console.error(`❌ Failed to save entry to database:`, error)
      // Continue broadcasting even if database save fails
    }

    if (isRejected(result)) {
      // Other devices don't need this copy, but the sender lacks a change
      this.sendStoredEntry(senderId, event, result)
      return
    }
    if (result && event.entry) {
      // Its edit time can have been corrected
      event.entry = sanitizeEntry(result.data) ?? event.entry
    }
    const sequence = result?.seq

    // Normalize event timestamp to server time to avoid client clock skew issues
    try {
      event.timestamp = new Date().toISOString()
    } catch {
      // best-effort only
    }

    if (typeof sequence === 'number') {
      event.seq = sequence
      this.sendToClient(senderId, {
        type: 'SYNC_RESPONSE',
        timestamp: new Date().toISOString(),
        message: 'Mutation applied',
        lastSeq: sequence,
      })
    }

    // Broadcast to all other clients of the same user
    for (const [clientId, client] of this.clients) {
      if (clientId !== senderId && client.userId === sender.userId) {
        this.sendToClient(clientId, event)
      }
    }
  }

  private async saveEntryToDatabase(
    event: SyncEvent,
    userId: string
  ): Promise<SaveResult | null> {
    if (event.type === 'ENTRY_DELETED') {
      if (!event.entryId) return null
      return this.saveRecord(userId, 'logbook_entry', event.entryId, {
        deletedAt: event.timestamp,
      })
    }

    if (!event.entry) return null
    event.entry.user_id = event.entry.user_id || userId
    return this.saveRecord(userId, 'logbook_entry', event.entry.id, event.entry)
  }

  private sendStoredEntry(
    clientId: string,
    event: SyncEvent,
    stored: RejectedSave
  ): void {
    const reply = {
      timestamp: new Date().toISOString(),
      ...(stored.seq !== null && { seq: stored.seq }),
    }
    if (stored.status === 'deleted') {
      this.sendToClient(clientId, {
        ...reply,
        type: 'ENTRY_DELETED',
        entryId: event.entry?.id,
      })
      return
    }
    const entry = sanitizeEntry(stored.data)
    if (entry) {
      this.sendToClient(clientId, { ...reply, type: 'ENTRY_UPDATED', entry })
    }
  }

  private async calculateChecksum(data: unknown): Promise<string> {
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

  private async handlePieceChange(
    senderId: string,
    sender: ClientInfo,
    event: SyncEvent
  ): Promise<void> {
    // Sanitize piece data if present
    if ('piece' in event && event.piece) {
      const sanitized = sanitizeRepertoireItem(event.piece)
      if (!sanitized) {
        console.error(`❌ Failed to sanitize repertoire item from ${senderId}`)
        this.sendToClient(senderId, {
          type: 'ERROR',
          error: 'Invalid repertoire data',
          timestamp: new Date().toISOString(),
        })
        return
      }
      event.piece = sanitized
    }

    console.log(
      `🎵 Broadcasting ${event.type} from ${senderId} to ${this.clients.size - 1} other clients`
    )

    let result: SaveResult | null = null
    // Save repertoire changes to database for persistence
    try {
      result = await this.saveRepertoireToDatabase(event, sender.userId)
    } catch (error) {
      console.error(`❌ Failed to save repertoire change to database:`, error)
      // Continue broadcasting even if database save fails
    }

    if (isRejected(result)) return
    if (
      result &&
      (event.type === 'PIECE_ADDED' || event.type === 'PIECE_UPDATED')
    ) {
      event.piece = sanitizeRepertoireItem(result.data) ?? event.piece
    }
    const sequence = result?.seq

    // Normalize event timestamp to server time to avoid client clock skew issues
    try {
      event.timestamp = new Date().toISOString()
    } catch {
      // best-effort only
    }

    if (typeof sequence === 'number') {
      event.seq = sequence
      this.sendToClient(senderId, {
        type: 'SYNC_RESPONSE',
        timestamp: new Date().toISOString(),
        message: 'Mutation applied',
        lastSeq: sequence,
      })
    }

    // Broadcast to all other clients of the same user
    for (const [clientId, client] of this.clients) {
      if (clientId !== senderId && client.userId === sender.userId) {
        this.sendToClient(clientId, event)
      }
    }
  }

  private async handlePlanningChange(
    senderId: string | null,
    event: SyncEvent,
    options: { persist?: boolean; userId?: string } = {}
  ): Promise<void> {
    const sender = senderId ? this.clients.get(senderId) : null
    const userId = options.userId || sender?.userId || this.coordinatorUserId

    if (!userId) {
      console.warn('⚠️ Unable to determine user for planning event')
      return
    }

    if (event.plan) {
      const sanitizedPlan = sanitizePracticePlan(event.plan)
      if (!sanitizedPlan) {
        if (senderId && sender) {
          this.sendToClient(senderId, {
            type: 'ERROR',
            error: 'Invalid planning data',
            timestamp: new Date().toISOString(),
          })
        }
        return
      }
      event.plan = sanitizedPlan
    }

    if (Array.isArray(event.occurrences)) {
      const sanitizedOccurrences = event.occurrences
        .map(occurrence => sanitizePlanOccurrence(occurrence))
        .filter((occ): occ is z.infer<typeof PlanOccurrenceSchema> =>
          Boolean(occ)
        )

      event.occurrences = sanitizedOccurrences
    }

    if (event.occurrence) {
      const sanitizedOccurrence = sanitizePlanOccurrence(event.occurrence)
      if (!sanitizedOccurrence) {
        if (senderId && sender) {
          this.sendToClient(senderId, {
            type: 'ERROR',
            error: 'Invalid occurrence data',
            timestamp: new Date().toISOString(),
          })
        }
        return
      }
      event.occurrence = sanitizedOccurrence
    }

    console.log(
      `📝 Broadcasting planning event ${event.type} for user ${userId}`
    )

    let sequence: number | null = null

    if (options.persist !== false) {
      try {
        sequence = await this.savePlanningToDatabase(event, userId)
      } catch (error) {
        console.error('❌ Failed to persist planning event:', error)
      }
      // Everything in the event lost to newer changes
      if (!event.plan && !event.occurrence && !event.occurrences?.length) return
    } else if (typeof event.seq === 'number') {
      sequence = event.seq
    }

    try {
      event.timestamp = new Date().toISOString()
    } catch {
      // best effort
    }

    if (options.persist === false && typeof sequence === 'number') {
      await this.updateSyncMetadata(userId, sequence)
    }

    if (typeof sequence === 'number' && senderId && sender) {
      event.seq = sequence
      this.sendToClient(senderId, {
        type: 'SYNC_RESPONSE',
        timestamp: new Date().toISOString(),
        message: 'Mutation applied',
        lastSeq: sequence,
      })
    }

    for (const [clientId, client] of this.clients) {
      if (!senderId || clientId !== senderId) {
        if (client.userId === userId) {
          this.sendToClient(clientId, event)
        }
      }
    }
  }

  private async updateSyncMetadata(
    userId: string,
    lastSeq?: number
  ): Promise<void> {
    if (!this.env.DB) return

    try {
      // Count connected devices for this user
      let deviceCount = 0
      for (const client of this.clients.values()) {
        if (client.userId === userId) {
          deviceCount++
        }
      }

      // Generate sync token based on current timestamp
      const syncToken =
        typeof lastSeq === 'number'
          ? `seq_${lastSeq}`
          : `sync_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`

      // Update sync_metadata table
      await this.env.DB.prepare(
        `
        INSERT INTO sync_metadata (user_id, last_sync_token, last_sync_time, device_count)
        VALUES (?, ?, CURRENT_TIMESTAMP, ?)
        ON CONFLICT(user_id)
        DO UPDATE SET
          last_sync_token = excluded.last_sync_token,
          last_sync_time = CURRENT_TIMESTAMP,
          device_count = excluded.device_count
        `
      )
        .bind(userId, syncToken, deviceCount)
        .run()

      console.log(`📝 Updated sync_metadata for user ${userId}`)
    } catch (error) {
      console.error('Failed to update sync_metadata:', error)
      // Non-critical error, don't throw
    }
  }

  private async saveRepertoireToDatabase(
    event: SyncEvent,
    userId: string
  ): Promise<SaveResult | null> {
    try {
      let entityId: string | undefined
      let data: RepertoireItem | undefined
      let isDelete = false

      switch (event.type) {
        case 'PIECE_ADDED':
          // Check both scoreId and score_id, fallback to id
          entityId =
            event.piece?.scoreId || event.piece?.score_id || event.piece?.id
          data = event.piece
          break
        case 'PIECE_UPDATED':
          // Check both scoreId and score_id, fallback to id
          entityId =
            event.piece?.scoreId || event.piece?.score_id || event.piece?.id
          data = event.piece
          break
        case 'PIECE_REMOVED':
        case 'PIECE_DISSOCIATED':
          // Check all possible ID fields
          entityId =
            event.scoreId ||
            event.piece?.scoreId ||
            event.piece?.score_id ||
            event.piece?.id
          isDelete = true
          break
        default:
          console.warn(`⚠️ Unknown repertoire event type: ${event.type}`)
          return null
      }

      if (!entityId) {
        console.error('❌ No entity ID found for repertoire event')
        return null
      }

      return await this.saveRecord(
        userId,
        'repertoire_item',
        entityId,
        isDelete
          ? { deletedAt: event.timestamp }
          : { ...data, updated_at: data?.updated_at ?? event.timestamp }
      )
    } catch (error) {
      console.error('Repertoire database operation failed:', error)
      throw error
    }
  }

  private async savePlanningToDatabase(
    event: SyncEvent,
    userId: string
  ): Promise<number | null> {
    if (!this.env.DB) {
      console.warn('⚠️ Database not configured, skipping planning persistence')
      return null
    }

    const sequences: number[] = []

    // Returns what other devices should get, or nothing if the change lost
    const save = async <T extends PracticePlan | PlanOccurrence>(
      entityType: 'practice_plan' | 'plan_occurrence',
      data: T,
      sanitize: (stored: unknown) => T | null
    ): Promise<T | undefined> => {
      const result = await this.saveRecord(userId, entityType, data.id, data)
      if (isRejected(result)) return undefined
      if (typeof result?.seq === 'number') sequences.push(result.seq)
      return (result && sanitize(result.data)) ?? data
    }
    const saveOccurrence = (occurrence: PlanOccurrence) =>
      save('plan_occurrence', occurrence, sanitizePlanOccurrence)

    try {
      if (event.plan) {
        event.plan = await save(
          'practice_plan',
          event.plan,
          sanitizePracticePlan
        )
      }
      if (event.occurrence) {
        event.occurrence = await saveOccurrence(event.occurrence)
      }
      if (event.occurrences) {
        const accepted: PlanOccurrence[] = []
        for (const occurrence of event.occurrences) {
          const saved = await saveOccurrence(occurrence)
          if (saved) accepted.push(saved)
        }
        event.occurrences = accepted
      }
    } catch (error) {
      console.error('Planning database operation failed:', error)
      throw error
    }

    return sequences.length > 0 ? Math.max(...sequences) : null
  }

  private async handleBroadcastRequest(request: Request): Promise<Response> {
    try {
      const payload = (await request.json()) as {
        userId?: string
        events?: unknown[]
      }

      const userId = payload.userId
      const events = payload.events

      if (!userId || !Array.isArray(events)) {
        return new Response('Invalid payload', { status: 400 })
      }

      if (this.coordinatorUserId && this.coordinatorUserId !== userId) {
        console.warn('⚠️ Broadcast user mismatch', {
          expected: this.coordinatorUserId,
          received: userId,
        })
        return new Response('Forbidden', { status: 403 })
      }

      this.coordinatorUserId = this.coordinatorUserId || userId

      let delivered = 0

      for (const rawEvent of events) {
        let parsedEvent: z.infer<typeof ResponseEventSchema>
        try {
          parsedEvent = ResponseEventSchema.parse(rawEvent)
        } catch (error) {
          console.error('Broadcast event validation failed:', error)
          continue
        }

        if (
          parsedEvent.type === 'PLAN_CREATED' ||
          parsedEvent.type === 'PLAN_UPDATED'
        ) {
          if (parsedEvent.plan) {
            const sanitizedPlan = sanitizePracticePlan(parsedEvent.plan)
            if (!sanitizedPlan) {
              continue
            }
            parsedEvent.plan = sanitizedPlan
          }

          if (Array.isArray(parsedEvent.occurrences)) {
            parsedEvent.occurrences = parsedEvent.occurrences
              .map(occ => sanitizePlanOccurrence(occ))
              .filter((occ): occ is z.infer<typeof PlanOccurrenceSchema> =>
                Boolean(occ)
              )
          }

          await this.handlePlanningChange(null, parsedEvent as SyncEvent, {
            persist: false,
            userId,
          })
          delivered++
        } else if (parsedEvent.type === 'PLAN_OCCURRENCE_COMPLETED') {
          if (!parsedEvent.occurrence) {
            continue
          }
          const sanitizedOccurrence = sanitizePlanOccurrence(
            parsedEvent.occurrence
          )
          if (!sanitizedOccurrence) {
            continue
          }
          parsedEvent.occurrence = sanitizedOccurrence

          await this.handlePlanningChange(null, parsedEvent as SyncEvent, {
            persist: false,
            userId,
          })
          delivered++
        }
      }

      return new Response(JSON.stringify({ success: true, delivered }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    } catch (error) {
      console.error('Failed to process broadcast request:', error)
      return new Response('Invalid payload', { status: 400 })
    }
  }

  private sendToClient(clientId: string, data: SyncEvent): void {
    const client = this.clients.get(clientId)
    if (!client) {
      console.warn(`⚠️ Attempt to send to unknown client: ${clientId}`)
      return
    }

    if (client.websocket.readyState === WebSocket.OPEN) {
      try {
        client.websocket.send(JSON.stringify(data))
      } catch (error) {
        console.error(`❌ Failed to send to ${clientId}:`, error)
        // Remove broken connection
        this.clients.delete(clientId)
      }
    } else {
      console.warn(`⚠️ Attempt to send to closed WebSocket: ${clientId}`)
      this.clients.delete(clientId)
    }
  }

  // Cleanup disconnected clients periodically
  async alarm(): Promise<void> {
    const now = new Date()
    const staleThreshold = 5 * 60 * 1000 // 5 minutes

    for (const [clientId, client] of this.clients) {
      if (now.getTime() - client.lastPing.getTime() > staleThreshold) {
        console.log(`🧹 Cleaning up stale client: ${clientId}`)
        this.clients.delete(clientId)

        try {
          client.websocket.close(1000, 'Stale connection cleanup')
        } catch (error) {
          // Ignore errors when closing stale connections
        }
      }
    }

    // Schedule next cleanup if we still have clients
    if (this.clients.size > 0) {
      await this.storage.setAlarm(Date.now() + 60000) // 1 minute
    }
  }
}
