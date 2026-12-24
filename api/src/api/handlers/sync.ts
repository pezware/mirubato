import { Hono } from 'hono'
import type { Env } from '../../index'
import { authMiddleware, validateBody, type Variables } from '../middleware'
import { DatabaseHelpers, generateId } from '../../utils/database'
import { saveSyncRecords, type SyncRecord } from '../../utils/syncStore'
import {
  schemas,
  parseRecurrenceRule,
  normalizeRecurrenceMetadata,
} from '../../utils/validation'
import { InternalError } from '@mirubato/workers-utils'
import { withIdempotency } from '../../utils/idempotency'
import {
  generateNormalizedScoreId,
  normalizeExistingScoreId,
} from '../../utils/scoreIdNormalizer'
import {
  broadcastPlanningEvents,
  type PlanningBroadcastEvent,
} from '../../services/syncWorkerBroadcaster'

export const syncHandler = new Hono<{ Bindings: Env; Variables: Variables }>()

// All sync endpoints require authentication
syncHandler.use('/*', authMiddleware)

/**
 * Pull user data from cloud
 * POST /api/sync/pull
 */
syncHandler.post('/pull', async c => {
  const userId = c.get('userId') as string
  const db = new DatabaseHelpers(c.env.DB)

  try {
    // Read first: a change after this is sent again, instead of being missed
    const lastSeq = await db.getLastSeq(userId)

    // Get all user data
    const syncData = await db.getSyncData(userId)

    // Get sync metadata
    const metadata = await db.getSyncMetadata(userId)

    // Transform sync data to user-friendly format
    const entries = []
    const goals = []
    const practicePlans = []
    const planOccurrences = []
    const planTemplates = []

    // Handle the results properly
    const results = (syncData as { results?: unknown[] }).results || []

    for (const item of results as Array<{
      entity_type: string
      entity_id: string
      data: string | unknown
    }>) {
      try {
        // Parse the JSON data safely
        const data =
          typeof item.data === 'string' ? JSON.parse(item.data) : item.data

        if (item.entity_type === 'logbook_entry') {
          // Normalize enum fields to lowercase
          if (data.instrument && typeof data.instrument === 'string') {
            data.instrument = data.instrument.toLowerCase()
          }
          if (data.type && typeof data.type === 'string') {
            data.type = data.type.toLowerCase()
          }
          if (data.mood && typeof data.mood === 'string') {
            data.mood = data.mood.toLowerCase()
          }
          entries.push(data)
        } else if (item.entity_type === 'goal') {
          // Normalize instrument field for goals
          if (data.instrument && typeof data.instrument === 'string') {
            data.instrument = data.instrument.toLowerCase()
          }
          goals.push(data)
        } else if (item.entity_type === 'practice_plan') {
          practicePlans.push(data)
        } else if (item.entity_type === 'plan_occurrence') {
          planOccurrences.push(data)
        } else if (item.entity_type === 'plan_template') {
          planTemplates.push(data)
        }
      } catch {
        // Error: Failed to parse sync data
        // Continue processing other items
      }
    }

    const syncToken = metadata?.last_sync_token || generateId('sync')

    return c.json({
      entries,
      goals,
      practicePlans,
      planOccurrences,
      planTemplates,
      syncToken,
      lastSeq,
      timestamp: new Date().toISOString(),
    })
  } catch {
    throw new InternalError('Failed to pull sync data')
  }
})

/**
 * Push local changes to cloud
 * POST /api/sync/push
 */
syncHandler.post('/push', validateBody(schemas.syncChanges), async c => {
  const userId = c.get('userId') as string
  const { changes } = c.get('validatedBody') as {
    changes: {
      entries?: unknown[]
      goals?: unknown[]
      practicePlans?: unknown[]
      planOccurrences?: unknown[]
      planTemplates?: unknown[]
    }
  }
  const db = new DatabaseHelpers(c.env.DB)

  // Get idempotency key and device ID from headers
  const idempotencyKey = c.req.header('X-Idempotency-Key')
  const deviceId = c.req.header('X-Device-ID')

  // Process with idempotency if key provided
  const processSync = async () => {
    // Process changes
    const conflicts: Array<{
      entityId: string
      entityType: string
      reason: string
    }> = []

    const stats = {
      entriesProcessed: 0,
      goalsProcessed: 0,
      practicePlansProcessed: 0,
      planOccurrencesProcessed: 0,
      planTemplatesProcessed: 0,
    }

    // Everything to save, plans before their occurrences
    const records: SyncRecord[] = []

    const planEvents = new Map<
      string,
      {
        type: 'PLAN_CREATED' | 'PLAN_UPDATED'
        plan: Record<string, unknown>
        occurrences: Record<string, unknown>[]
        seqs: number[]
      }
    >()
    const occurrenceCompletionEvents: Array<{
      occurrence: Record<string, unknown>
      seq?: number
    }> = []

    // Process entries
    if (changes.entries && changes.entries.length > 0) {
      for (const entry of changes.entries as Array<{
        id: string
        instrument?: string
        type?: string
        mood?: string
        goalIds?: string[]
        goal_ids?: string[]
        user_id?: string
        [key: string]: unknown
      }>) {
        try {
          // Transform field names from frontend format to backend format
          const transformedEntry = { ...entry }

          // Add user_id if not present
          if (!transformedEntry.user_id) {
            transformedEntry.user_id = userId
          }

          // Transform goalIds to goal_ids if needed
          if (transformedEntry.goalIds && !transformedEntry.goal_ids) {
            transformedEntry.goal_ids = transformedEntry.goalIds
            delete transformedEntry.goalIds
          }

          // Normalize createdAt/updatedAt field names
          const timestampFields = transformedEntry as {
            createdAt?: string
            created_at?: string
            updatedAt?: string
            updated_at?: string
          }

          if (timestampFields.createdAt && !timestampFields.created_at) {
            timestampFields.created_at = timestampFields.createdAt
          }

          if (timestampFields.updatedAt && !timestampFields.updated_at) {
            timestampFields.updated_at = timestampFields.updatedAt
          }

          // A deletion needs no normalizing
          if (!transformedEntry.deletedAt) {
            // Normalize enum fields to lowercase for database compatibility
            if (
              transformedEntry.instrument &&
              typeof transformedEntry.instrument === 'string'
            ) {
              transformedEntry.instrument =
                transformedEntry.instrument.toLowerCase()
            }
            if (
              transformedEntry.type &&
              typeof transformedEntry.type === 'string'
            ) {
              transformedEntry.type = transformedEntry.type.toLowerCase()
            }
            if (
              transformedEntry.mood &&
              typeof transformedEntry.mood === 'string'
            ) {
              transformedEntry.mood = transformedEntry.mood.toLowerCase()
            }

            // Normalize score IDs if pieces are present
            if (
              transformedEntry.pieces &&
              Array.isArray(transformedEntry.pieces)
            ) {
              // Normalize scoreId for each piece, preserving existing canonical IDs
              transformedEntry.pieces = transformedEntry.pieces.map(
                (piece: Record<string, unknown>) => {
                  if (piece && typeof piece === 'object') {
                    let scoreId: string | undefined

                    // Check if piece already has an ID
                    if (typeof piece.id === 'string' && piece.id.trim()) {
                      // Preserve existing ID (including canonical IDs from Scorebook)
                      scoreId = normalizeExistingScoreId(piece.id)
                    } else if (piece.title) {
                      // Only generate new ID if piece doesn't have one
                      scoreId = generateNormalizedScoreId(
                        piece.title as string,
                        piece.composer as string | undefined
                      )
                    }

                    return {
                      ...piece,
                      id: scoreId,
                    }
                  }
                  return piece
                }
              )
            }

            // Also normalize standalone scoreId field if present
            if (
              transformedEntry.scoreId &&
              typeof transformedEntry.scoreId === 'string'
            ) {
              // Use normalizeExistingScoreId to preserve canonical IDs
              transformedEntry.scoreId = normalizeExistingScoreId(
                transformedEntry.scoreId
              )
            }

            // Normalize scoreTitle and scoreComposer if present (for backward compatibility)
            if (
              !transformedEntry.scoreId &&
              transformedEntry.scoreTitle &&
              typeof transformedEntry.scoreTitle === 'string'
            ) {
              const scoreComposer =
                typeof transformedEntry.scoreComposer === 'string'
                  ? transformedEntry.scoreComposer
                  : ''
              const normalizedScoreId = generateNormalizedScoreId(
                transformedEntry.scoreTitle as string,
                scoreComposer
              )
              // Add the normalized scoreId to the entry
              transformedEntry.scoreId = normalizedScoreId
            }
          }

          records.push({
            entityType: 'logbook_entry',
            entityId: transformedEntry.id,
            data: transformedEntry,
          })
          stats.entriesProcessed++
        } catch (entryError) {
          // Error: Failed to process entry
          // Continue processing other entries but track the error
          conflicts.push({
            entityId: entry.id,
            entityType: 'logbook_entry',
            reason:
              entryError instanceof Error
                ? entryError.message
                : 'Unknown error',
          })
        }
      }
    }

    // Process practice plans
    if (changes.practicePlans && changes.practicePlans.length > 0) {
      for (const plan of changes.practicePlans as Array<{
        id: string
        [key: string]: unknown
      }>) {
        try {
          const transformedPlan = { ...plan }

          if (!transformedPlan.user_id) {
            transformedPlan.user_id = userId
          }

          if (transformedPlan.deletedAt) {
            records.push({
              entityType: 'practice_plan',
              entityId: transformedPlan.id,
              data: transformedPlan,
            })
            stats.practicePlansProcessed++
            continue
          }

          const timestampFields = transformedPlan as {
            createdAt?: string
            created_at?: string
            updatedAt?: string
            updated_at?: string
          }

          if (timestampFields.createdAt && !timestampFields.created_at) {
            timestampFields.created_at = timestampFields.createdAt
          }

          if (timestampFields.updatedAt && !timestampFields.updated_at) {
            timestampFields.updated_at = timestampFields.updatedAt
          }

          const schedule = transformedPlan.schedule as
            | {
                kind?: string
                rule?: unknown
                metadata?: unknown
              }
            | undefined

          if (schedule) {
            if (schedule.metadata && typeof schedule.metadata !== 'object') {
              schedule.metadata = {}
            }

            if (schedule.kind === 'recurring') {
              if (
                typeof schedule.rule !== 'string' ||
                schedule.rule.trim().length === 0
              ) {
                throw new Error('Invalid recurrence rule')
              }

              const normalizedRule = parseRecurrenceRule(schedule.rule)
              if (!normalizedRule) {
                throw new Error('Invalid recurrence rule')
              }

              const recurrenceMetadata = (
                schedule.metadata as {
                  recurrence?: unknown
                }
              )?.recurrence

              if (recurrenceMetadata) {
                const normalizedMetadata =
                  normalizeRecurrenceMetadata(recurrenceMetadata)
                if (!normalizedMetadata) {
                  throw new Error('Invalid recurrence metadata')
                }
              }
            }
          }

          records.push({
            entityType: 'practice_plan',
            entityId: transformedPlan.id,
            data: transformedPlan,
          })
          stats.practicePlansProcessed++
        } catch (planError) {
          conflicts.push({
            entityId: plan.id,
            entityType: 'practice_plan',
            reason:
              planError instanceof Error ? planError.message : 'Unknown error',
          })
        }
      }
    }

    // Process plan occurrences
    if (changes.planOccurrences && changes.planOccurrences.length > 0) {
      for (const occurrence of changes.planOccurrences as Array<{
        id: string
        planId?: string
        [key: string]: unknown
      }>) {
        try {
          const transformedOccurrence = { ...occurrence }

          if (!transformedOccurrence.user_id) {
            transformedOccurrence.user_id = userId
          }

          const planLinkFields = transformedOccurrence as {
            planId?: string
            plan_id?: string
          }

          if (planLinkFields.planId && !planLinkFields.plan_id) {
            planLinkFields.plan_id = planLinkFields.planId
          }

          if (transformedOccurrence.deletedAt) {
            records.push({
              entityType: 'plan_occurrence',
              entityId: transformedOccurrence.id,
              data: transformedOccurrence,
            })
            stats.planOccurrencesProcessed++
            continue
          }

          const timestampFields = transformedOccurrence as {
            createdAt?: string
            created_at?: string
            updatedAt?: string
            updated_at?: string
          }

          if (timestampFields.createdAt && !timestampFields.created_at) {
            timestampFields.created_at = timestampFields.createdAt
          }

          if (timestampFields.updatedAt && !timestampFields.updated_at) {
            timestampFields.updated_at = timestampFields.updatedAt
          }

          records.push({
            entityType: 'plan_occurrence',
            entityId: transformedOccurrence.id,
            data: transformedOccurrence,
          })
          stats.planOccurrencesProcessed++
        } catch (occurrenceError) {
          conflicts.push({
            entityId: occurrence.id,
            entityType: 'plan_occurrence',
            reason:
              occurrenceError instanceof Error
                ? occurrenceError.message
                : 'Unknown error',
          })
        }
      }
    }

    // Process plan templates
    if (changes.planTemplates && changes.planTemplates.length > 0) {
      for (const template of changes.planTemplates as Array<{
        id: string
        authorId?: string
        [key: string]: unknown
      }>) {
        try {
          const transformedTemplate = { ...template }

          // Set authorId to current userId if not provided
          if (!transformedTemplate.authorId) {
            transformedTemplate.authorId = userId
          }

          if (transformedTemplate.deletedAt) {
            records.push({
              entityType: 'plan_template',
              entityId: transformedTemplate.id,
              data: transformedTemplate,
            })
            stats.planTemplatesProcessed++
            continue
          }

          // Normalize timestamp fields
          const timestampFields = transformedTemplate as {
            createdAt?: string
            created_at?: string
            updatedAt?: string
            updated_at?: string
          }

          if (timestampFields.createdAt && !timestampFields.created_at) {
            timestampFields.created_at = timestampFields.createdAt
          }

          if (timestampFields.updatedAt && !timestampFields.updated_at) {
            timestampFields.updated_at = timestampFields.updatedAt
          }

          // Validate schedule structure (same as practice plans)
          const schedule = transformedTemplate.schedule as
            | {
                kind?: string
                rule?: unknown
                metadata?: unknown
              }
            | undefined

          if (schedule) {
            if (schedule.metadata && typeof schedule.metadata !== 'object') {
              schedule.metadata = {}
            }

            if (schedule.kind === 'recurring') {
              if (
                typeof schedule.rule !== 'string' ||
                schedule.rule.trim().length === 0
              ) {
                throw new Error('Invalid recurrence rule')
              }

              const normalizedRule = parseRecurrenceRule(schedule.rule)
              if (!normalizedRule) {
                throw new Error('Invalid recurrence rule')
              }

              const recurrenceMetadata = (
                schedule.metadata as {
                  recurrence?: unknown
                }
              )?.recurrence

              if (recurrenceMetadata) {
                const normalizedMetadata =
                  normalizeRecurrenceMetadata(recurrenceMetadata)
                if (!normalizedMetadata) {
                  throw new Error('Invalid recurrence metadata')
                }
              }
            }
          }

          records.push({
            entityType: 'plan_template',
            entityId: transformedTemplate.id,
            data: transformedTemplate,
          })
          stats.planTemplatesProcessed++
        } catch (templateError) {
          conflicts.push({
            entityId: template.id,
            entityType: 'plan_template',
            reason:
              templateError instanceof Error
                ? templateError.message
                : 'Unknown error',
          })
        }
      }
    }

    // Process goals
    if (changes.goals && changes.goals.length > 0) {
      for (const goal of changes.goals as Array<{
        id: string
        [key: string]: unknown
      }>) {
        records.push({ entityType: 'goal', entityId: goal.id, data: goal })
        stats.goalsProcessed++
      }
    }

    // A database error fails the whole push, so that the app sends it again
    const results = await saveSyncRecords(c.env.DB, userId, records, deviceId)

    const rejected: Array<{
      entityId: string
      entityType: string
      reason: 'stale' | 'deleted'
    }> = []

    records.forEach(({ entityType, entityId, data }, index) => {
      const { action, seq } = results[index]

      if (action === 'stale' || action === 'deleted') {
        rejected.push({ entityId, entityType, reason: action })
        return
      }
      if (action === 'unchanged' || seq === undefined || data.deletedAt) {
        return
      }

      if (entityType === 'practice_plan') {
        planEvents.set(entityId, {
          type: action === 'created' ? 'PLAN_CREATED' : 'PLAN_UPDATED',
          plan: data,
          occurrences: planEvents.get(entityId)?.occurrences ?? [],
          seqs: [...(planEvents.get(entityId)?.seqs ?? []), seq],
        })
      } else if (entityType === 'plan_occurrence') {
        const planEvent = planEvents.get(data.plan_id as string)
        planEvent?.occurrences.push(data)
        planEvent?.seqs.push(seq)

        if (data.status === 'completed') {
          occurrenceCompletionEvents.push({ occurrence: data, seq })
        }
      }
    })

    const planningBroadcastEvents: PlanningBroadcastEvent[] = []

    for (const candidate of planEvents.values()) {
      const validSeqs = candidate.seqs.filter(seq =>
        Number.isFinite(seq)
      ) as number[]

      if (validSeqs.length === 0) {
        continue
      }

      const planRecord = candidate.plan as {
        id?: unknown
        [key: string]: unknown
      }

      if (typeof planRecord.id !== 'string' || planRecord.id.length === 0) {
        continue
      }

      const occurrencesForEvent = candidate.occurrences
        .map(rawOccurrence => {
          const occurrenceRecord = rawOccurrence as {
            id?: unknown
            planId?: unknown
            plan_id?: unknown
            [key: string]: unknown
          }

          if (typeof occurrenceRecord.id !== 'string') {
            return null
          }

          const occurrencePlanId =
            typeof occurrenceRecord.planId === 'string'
              ? occurrenceRecord.planId
              : typeof occurrenceRecord.plan_id === 'string'
                ? occurrenceRecord.plan_id
                : null

          if (!occurrencePlanId) {
            return null
          }

          if (occurrenceRecord.planId !== occurrencePlanId) {
            occurrenceRecord.planId = occurrencePlanId
          }

          if (occurrenceRecord.plan_id !== occurrencePlanId) {
            occurrenceRecord.plan_id = occurrencePlanId
          }

          return occurrenceRecord
        })
        .filter((occ): occ is Record<string, unknown> => occ !== null)

      const highestSeq = Math.max(...validSeqs)
      planningBroadcastEvents.push({
        type: candidate.type,
        plan: candidate.plan,
        occurrences:
          occurrencesForEvent.length > 0 ? occurrencesForEvent : undefined,
        seq: highestSeq,
      })
    }

    for (const completion of occurrenceCompletionEvents) {
      if (typeof completion.seq !== 'number') {
        continue
      }

      const occurrenceRecord = completion.occurrence as {
        id?: unknown
        planId?: unknown
        plan_id?: unknown
        [key: string]: unknown
      }

      if (typeof occurrenceRecord.id !== 'string') {
        continue
      }

      const occurrencePlanId =
        typeof occurrenceRecord.planId === 'string'
          ? occurrenceRecord.planId
          : typeof occurrenceRecord.plan_id === 'string'
            ? occurrenceRecord.plan_id
            : null

      if (!occurrencePlanId) {
        continue
      }

      if (occurrenceRecord.planId !== occurrencePlanId) {
        occurrenceRecord.planId = occurrencePlanId
      }

      if (occurrenceRecord.plan_id !== occurrencePlanId) {
        occurrenceRecord.plan_id = occurrencePlanId
      }

      planningBroadcastEvents.push({
        type: 'PLAN_OCCURRENCE_COMPLETED',
        occurrence: occurrenceRecord,
        seq: completion.seq,
      })
    }

    if (planningBroadcastEvents.length > 0) {
      await broadcastPlanningEvents(c.env, userId, planningBroadcastEvents)
    }

    // Update sync metadata with device info
    const newSyncToken = generateId('sync')
    await db.updateSyncMetadata(userId, newSyncToken)

    return {
      success: true,
      syncToken: newSyncToken,
      conflicts,
      // Copies that were not saved, because the server has a newer edit or the
      // record was deleted
      rejected,
      stats: {
        entriesProcessed: stats.entriesProcessed,
        goalsProcessed: stats.goalsProcessed,
        practicePlansProcessed: stats.practicePlansProcessed,
        planOccurrencesProcessed: stats.planOccurrencesProcessed,
      },
    }
  }

  // Apply idempotency wrapper if key provided
  if (idempotencyKey) {
    const { response, wasReplayed } = await withIdempotency(
      c.env.DB,
      idempotencyKey,
      userId,
      c.get('validatedBody'),
      processSync
    )

    if (wasReplayed) {
      return c.json(response, {
        headers: {
          'X-Idempotent-Replay': 'true',
        },
      })
    }

    return c.json(response)
  }

  // No idempotency key, process directly
  try {
    const result = await processSync()
    return c.json(result)
  } catch (error) {
    // Enhanced error details for all environments temporarily
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    const errorDetails = {
      userId,
      deviceId,
      entriesCount: changes.entries?.length || 0,
      goalsCount: changes.goals?.length || 0,
      practicePlansCount: changes.practicePlans?.length || 0,
      planOccurrencesCount: changes.planOccurrences?.length || 0,
      // Add first entry details for debugging
      firstEntry: changes.entries?.[0]
        ? {
            id: (changes.entries[0] as Record<string, unknown>).id,
            hasDeletedAt:
              'deletedAt' in (changes.entries[0] as Record<string, unknown>),
            keys: Object.keys(changes.entries[0] as Record<string, unknown>),
          }
        : null,
    }

    // Return detailed error response
    return c.json(
      {
        success: false,
        error: errorMessage,
        stack:
          c.env.ENVIRONMENT !== 'production'
            ? error instanceof Error
              ? error.stack
              : undefined
            : undefined,
        details: errorDetails,
      },
      500
    )
  }
})

/**
 * Batch sync operation
 * POST /api/sync/batch
 */
syncHandler.post('/batch', validateBody(schemas.syncBatch), async c => {
  const userId = c.get('userId') as string
  const { entities } = c.get('validatedBody') as {
    entities: Array<{
      type: string
      id: string
      data: unknown
      checksum: string
      version: number
    }>
  }
  const db = new DatabaseHelpers(c.env.DB)

  try {
    const sent = new Set(entities.map(({ type, id }) => `${type}:${id}`))
    const cloudData = await db.getSyncData(userId)
    const cloudRows = cloudData.results as Array<{
      entity_type: string
      entity_id: string
      version: number
    }>
    const cloudVersions = new Map(
      cloudRows.map(row => [`${row.entity_type}:${row.entity_id}`, row.version])
    )

    const results = await saveSyncRecords(
      c.env.DB,
      userId,
      entities.map(({ type, id, data }) => ({
        entityType: type,
        entityId: id,
        data: data as Record<string, unknown>,
      }))
    )

    const uploaded = results.filter(
      ({ action }) => action === 'created' || action === 'updated'
    ).length
    const conflicts = entities
      .filter((_, index) =>
        ['stale', 'deleted'].includes(results[index].action)
      )
      .map(({ type, id, version }) => ({
        entityId: id,
        localVersion: version,
        remoteVersion: cloudVersions.get(`${type}:${id}`),
      }))
    // Cloud entities that the client did not send are new to it
    const downloaded = [...cloudVersions.keys()].filter(
      key => !sent.has(key)
    ).length

    // Update sync metadata
    const newSyncToken = generateId('sync')
    await db.updateSyncMetadata(userId, newSyncToken)

    return c.json({
      uploaded,
      downloaded,
      conflicts,
      newSyncToken,
    })
  } catch {
    throw new InternalError('Failed to perform batch sync')
  }
})

/**
 * Get sync status
 * GET /api/sync/status
 */
syncHandler.get('/status', async c => {
  const userId = c.get('userId') as string
  const db = new DatabaseHelpers(c.env.DB)

  try {
    const metadata = await db.getSyncMetadata(userId)

    // Count entities
    const syncData = await db.getSyncData(userId)

    return c.json({
      lastSyncTime: metadata?.last_sync_time || null,
      syncToken: metadata?.last_sync_token || null,
      pendingChanges: 0, // Would need to track this separately
      deviceCount: metadata?.device_count || 1,
      entityCount: (syncData as { results: unknown[] }).results.length,
    })
  } catch {
    throw new InternalError('Failed to get sync status')
  }
})
