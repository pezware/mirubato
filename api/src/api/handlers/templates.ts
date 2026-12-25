import { Hono } from 'hono'
import type { D1Database } from '@cloudflare/workers-types'
import { nanoid } from 'nanoid'
import { authMiddleware, validateBody, type Variables } from '../middleware'
import { saveSyncRecords } from '../../utils/syncStore'
import { atTimeOfDay } from '../../utils/zonedTime'
import { editTimeAfter } from '@mirubato/utils'
import type { Env } from '../../index'
import {
  PlanOccurrenceSchema,
  PlanSegmentSchema,
  PlanTemplateSchema,
  PlanPieceRefSchema,
} from '../../schemas/entities'
import { z } from 'zod'

type PlanSegment = z.infer<typeof PlanSegmentSchema>

const SOURCE_PLAN_OCCURRENCE_LOOKBACK = 5

// Retry configuration for adoption count updates
const ADOPTION_COUNT_MAX_RETRIES = 3
const ADOPTION_COUNT_BASE_DELAY_MS = 100

/**
 * Retry a function with exponential backoff
 * @param fn - The async function to retry
 * @param maxRetries - Maximum number of retry attempts
 * @param baseDelayMs - Base delay in milliseconds (doubled each retry)
 * @returns The result of the function or throws the last error
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = ADOPTION_COUNT_MAX_RETRIES,
  baseDelayMs: number = ADOPTION_COUNT_BASE_DELAY_MS
): Promise<T> {
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))

      if (attempt < maxRetries) {
        const delayMs = baseDelayMs * Math.pow(2, attempt)
        await new Promise(resolve => setTimeout(resolve, delayMs))
        console.warn(
          `[Templates] Retry attempt ${attempt + 1}/${maxRetries} after ${delayMs}ms:`,
          lastError.message
        )
      }
    }
  }

  throw lastError
}

type SegmentCandidate = {
  label?: unknown
  durationMinutes?: unknown
  pieceRefs?: unknown
  techniques?: unknown
  instructions?: unknown
  tempoTargets?: unknown
  metadata?: unknown
}

type PieceRefCandidate = z.infer<typeof PlanPieceRefSchema>

const normalizeTempoTargets = (
  value: unknown
): Record<string, number | string | null> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }

  const normalized: Record<string, number | string | null> = {}
  for (const [key, rawValue] of Object.entries(value)) {
    if (!key) continue
    if (
      typeof rawValue === 'number' ||
      typeof rawValue === 'string' ||
      rawValue === null
    ) {
      normalized[key] = rawValue
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

const normalizePieceRefs = (
  value: unknown
): PieceRefCandidate[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined
  }

  const refs = value
    .map(ref => {
      if (!ref || typeof ref !== 'object') {
        return null
      }

      const candidate = ref as PieceRefCandidate
      const normalized: PieceRefCandidate = {}

      if (typeof candidate.scoreId === 'string') {
        normalized.scoreId = candidate.scoreId
      }
      if (typeof candidate.title === 'string') {
        normalized.title = candidate.title
      }
      if (
        typeof candidate.composer === 'string' ||
        candidate.composer === null
      ) {
        normalized.composer = candidate.composer
      }

      return Object.keys(normalized).length > 0 ? normalized : null
    })
    .filter((ref): ref is PieceRefCandidate => Boolean(ref))

  return refs.length > 0 ? refs : undefined
}

const normalizeSegment = (
  candidate: unknown,
  index: number
): PlanSegment | null => {
  if (!candidate || typeof candidate !== 'object') {
    return null
  }

  const segment = candidate as SegmentCandidate
  const labelCandidate =
    typeof segment.label === 'string' && segment.label.trim().length > 0
      ? segment.label.trim()
      : undefined

  const normalized: PlanSegment = {
    label: labelCandidate ?? `Segment ${index + 1}`,
  }

  if (
    typeof segment.durationMinutes === 'number' &&
    Number.isFinite(segment.durationMinutes) &&
    segment.durationMinutes > 0
  ) {
    normalized.durationMinutes = segment.durationMinutes
  }

  const pieceRefs = normalizePieceRefs(segment.pieceRefs)
  if (pieceRefs) {
    normalized.pieceRefs = pieceRefs
  }

  if (Array.isArray(segment.techniques)) {
    const techniques = segment.techniques
      .filter((tech): tech is string => typeof tech === 'string')
      .map(tech => tech.trim())
      .filter(Boolean)

    if (techniques.length > 0) {
      normalized.techniques = techniques
    }
  }

  if (typeof segment.instructions === 'string') {
    const trimmed = segment.instructions.trim()
    if (trimmed.length > 0) {
      normalized.instructions = trimmed
    }
  }

  const tempoTargets = normalizeTempoTargets(segment.tempoTargets)
  if (tempoTargets) {
    normalized.tempoTargets = tempoTargets
  }

  if (
    segment.metadata &&
    typeof segment.metadata === 'object' &&
    !Array.isArray(segment.metadata)
  ) {
    normalized.metadata = segment.metadata as Record<string, unknown>
  }

  return normalized
}

const normalizeSegments = (segments: unknown): PlanSegment[] => {
  if (!Array.isArray(segments)) {
    return []
  }

  return segments
    .map((segment, index) => normalizeSegment(segment, index))
    .filter((segment): segment is PlanSegment => Boolean(segment))
}

const extractPreviewSegments = (
  metadata: Record<string, unknown> | undefined
): PlanSegment[] => {
  if (!metadata || typeof metadata !== 'object') {
    return []
  }

  const withPreview = metadata as {
    preview?: { segments?: unknown }
  }

  return normalizeSegments(withPreview.preview?.segments)
}

const fetchSourcePlanSegments = async (
  db: D1Database,
  template: z.infer<typeof PlanTemplateSchema>,
  templateOwnerId: string
): Promise<PlanSegment[] | null> => {
  if (!template.sourcePlanId) {
    return null
  }

  try {
    const result = await db
      .prepare(
        `
        SELECT data
        FROM sync_data
        WHERE user_id = ?
          AND entity_type = ?
          AND json_extract(data, '$.planId') = ?
          AND deleted_at IS NULL
        ORDER BY updated_at DESC
        LIMIT ?
      `
      )
      .bind(
        templateOwnerId,
        'plan_occurrence',
        template.sourcePlanId,
        SOURCE_PLAN_OCCURRENCE_LOOKBACK
      )
      .all<{ data: string }>()

    const rows = result?.results ?? []
    for (const row of rows) {
      try {
        const occurrence = PlanOccurrenceSchema.parse(JSON.parse(row.data))
        const segments = normalizeSegments(occurrence.segments)
        if (segments.length > 0) {
          return segments
        }
      } catch (err) {
        console.warn(
          'Failed to parse source plan occurrence for template adoption:',
          err
        )
      }
    }
  } catch (err) {
    console.warn(
      'Failed to fetch source plan occurrences for template adoption:',
      err
    )
  }

  return null
}

export const templatesHandler = new Hono<{
  Bindings: Env
  Variables: Variables
}>()

// Schema for adoption request
const isTimeZone = (name: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name })
    return true
  } catch {
    return false
  }
}

const AdoptTemplateSchema = z.object({
  templateId: z.string(),
  // Older versions of the app don't send it
  timeZone: z.string().refine(isTimeZone).catch('UTC'),
  customization: z
    .object({
      title: z.string().optional(),
      focusAreas: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      schedule: z
        .object({
          startDate: z.string().optional(),
          endDate: z.string().optional(),
          timeOfDay: z.string().optional(),
          durationMinutes: z.number().int().min(1).optional(),
        })
        .optional(),
    })
    .optional(),
})

// POST /api/templates/adopt - Adopt a template as a new practice plan
templatesHandler.post(
  '/adopt',
  authMiddleware,
  validateBody(AdoptTemplateSchema),
  async c => {
    const userId = c.get('userId')
    const deviceId = c.req.header('X-Device-ID')
    const { templateId, timeZone, customization } = c.get(
      'validatedBody'
    ) as z.infer<typeof AdoptTemplateSchema>

    try {
      // 1. Fetch the template from database
      // A private template can be adopted only by its owner
      const templateRecord = await c.env.DB.prepare(
        `SELECT * FROM sync_data
         WHERE entity_type = ? AND entity_id = ? AND deleted_at IS NULL
           AND (user_id = ? OR json_extract(data, '$.visibility') = 'public')
         ORDER BY user_id = ? DESC`
      )
        .bind('plan_template', templateId, userId, userId)
        .first<{ data: string; user_id: string; updated_at: string }>()

      if (!templateRecord) {
        return c.json({ error: 'Template not found' }, 404)
      }

      // Parse the JSON data
      const templateData = JSON.parse(templateRecord.data)

      // Validate the template data
      const template = PlanTemplateSchema.parse(templateData)

      // 2. Create a new practice plan based on template
      const now = new Date().toISOString()
      const planId = `plan_${nanoid()}`

      // Apply customizations
      const customTitle = customization?.title || `${template.title} (Copy)`
      const customSchedule = {
        ...template.schedule,
        ...(customization?.schedule || {}),
      }

      const mergedFocusAreas = Array.from(
        new Set([
          ...(template.focusAreas || []),
          ...(customization?.focusAreas || []),
        ])
      )
      const mergedTags = Array.from(
        new Set([...(template.tags || []), ...(customization?.tags || [])])
      )

      const newPlan = {
        id: planId,
        user_id: userId,
        title: customTitle,
        description: template.description,
        type: template.type,
        focusAreas: mergedFocusAreas,
        techniques: template.techniques || [],
        pieceRefs: template.pieceRefs || [],
        schedule: customSchedule,
        visibility: 'private' as const,
        status: 'active' as const,
        ownerId: userId,
        templateVersion: template.templateVersion,
        // Ensure downstream clients know which template spawned this plan
        sourceTemplateId: templateId,
        tags: mergedTags,
        metadata: {
          ...template.metadata,
          adoptedFrom: templateId,
          adoptedAt: now,
        },
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
      }

      // 3. Generate a single occurrence (MVP - simplified)
      const occurrenceId = `plan_occ_${nanoid()}`

      const sourceSegments =
        (await fetchSourcePlanSegments(
          c.env.DB,
          template,
          templateRecord.user_id
        )) ||
        extractPreviewSegments(
          template.metadata as Record<string, unknown> | undefined
        )

      // Determine scheduled times
      const scheduleStartDate =
        customization?.schedule?.startDate || template.schedule.startDate || now

      // The time of day is meant for the person's own clock
      const timeOfDay =
        customization?.schedule?.timeOfDay || template.schedule.timeOfDay
      const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(scheduleStartDate)
      const startDateTime =
        timeOfDay || isDateOnly
          ? atTimeOfDay(scheduleStartDate, timeOfDay || '00:00', timeZone)
          : new Date(scheduleStartDate)

      const scheduledStart = startDateTime.toISOString()
      const durationMinutes =
        customization?.schedule?.durationMinutes ||
        template.schedule.durationMinutes ||
        60

      const endDateTime = new Date(startDateTime)
      endDateTime.setMinutes(endDateTime.getMinutes() + durationMinutes)
      const scheduledEnd = endDateTime.toISOString()

      const newOccurrence = {
        id: occurrenceId,
        planId: planId,
        user_id: userId,
        scheduledStart,
        scheduledEnd,
        flexWindow:
          template.schedule.flexibility === 'fixed' ? null : 'same-day',
        recurrenceKey:
          template.schedule.kind === 'recurring'
            ? template.schedule.rule || null
            : null,
        segments: sourceSegments,
        targets: {},
        reflectionPrompts: [],
        status: 'scheduled' as const,
        logEntryId: null,
        checkIn: undefined,
        notes: null,
        reminderState: undefined,
        metrics: {},
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      }

      // 4. Save plan and occurrence via sync infrastructure
      await saveSyncRecords(
        c.env.DB,
        userId,
        [
          { entityType: 'practice_plan', entityId: planId, data: newPlan },
          {
            entityType: 'plan_occurrence',
            entityId: occurrenceId,
            data: newOccurrence,
          },
        ],
        deviceId
      )

      // 5. Increment adoption count on template with retry logic
      // This is non-blocking: errors are logged but don't fail the main request
      const updateAdoptionCount = async () => {
        const updatedTemplate = {
          ...template,
          adoptionCount: (template.adoptionCount || 0) + 1,
          updatedAt: editTimeAfter(templateData, templateRecord.updated_at),
        }
        await saveSyncRecords(
          c.env.DB,
          templateRecord.user_id, // Update in the owner's namespace
          [
            {
              entityType: 'plan_template',
              entityId: templateId,
              data: updatedTemplate,
            },
          ],
          deviceId
        )
        console.warn(
          `[Templates] Adoption count incremented for template ${templateId}`
        )
      }

      // Run adoption count update with retries (non-blocking)
      withRetry(updateAdoptionCount).catch(err => {
        console.error(
          `[Templates] Failed to increment adoption count after ${ADOPTION_COUNT_MAX_RETRIES} retries:`,
          err instanceof Error ? err.message : err
        )
        // TODO(#677): Consider adding to a dead-letter queue for later reconciliation
      })

      // 6. Return the new plan and occurrences
      return c.json({
        success: true,
        plan: newPlan,
        occurrences: [newOccurrence],
      })
    } catch (error) {
      console.error('Template adoption error:', error)
      return c.json(
        {
          error: 'Failed to adopt template',
        },
        500
      )
    }
  }
)
