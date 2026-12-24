/**
 * Validation schemas for sync events
 * Ensures data integrity before broadcasting or persisting
 */

import { z } from 'zod'
import {
  generateNormalizedScoreId,
  normalizeExistingScoreId,
} from './utils/scoreIdNormalizer'

// Enum types matching the backend schema
const LogbookEntryType = z.enum([
  'practice',
  'performance',
  'lesson',
  'masterclass',
  'rehearsal',
  'technique',
  'status_change',
  'other',
])

const InstrumentType = z
  .string()
  .min(1)
  .transform(value => value.toLowerCase())

const MoodType = z.enum([
  'frustrated',
  'neutral',
  'satisfied',
  'excited',
  'proud',
])

// Piece schema for nested objects
const PieceSchema = z.object({
  id: z.string().nullable().optional(),
  title: z.string(),
  composer: z.string().nullable().optional(),
  measures: z.string().nullable().optional(),
  tempo: z.number().nullable().optional(),
  duration: z.number().optional(),
})

const PlanPieceRefSchema = z.object({
  scoreId: z.string().optional(),
  title: z.string().optional(),
  composer: z.string().nullable().optional(),
})

const PlanSegmentSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  durationMinutes: z.number().int().nonnegative().optional(),
  pieceRefs: z.array(PlanPieceRefSchema).optional(),
  techniques: z.array(z.string()).optional(),
  instructions: z.string().optional(),
  tempoTargets: z
    .record(z.string(), z.union([z.number(), z.string(), z.null()]))
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const PlanCheckInSchema = z
  .object({
    recordedAt: z.string().datetime().optional(),
    responses: z.record(z.string(), z.unknown()).optional(),
  })
  .optional()

const PracticePlanVisibility = z.enum(['private', 'shared', 'template'])
const PracticePlanStatus = z.enum(['draft', 'active', 'completed', 'archived'])
const PracticePlanType = z.enum(['bootcamp', 'course', 'custom'])

export const PlanOccurrenceSchema = z.object({
  id: z.string(),
  planId: z.string(),
  plan_id: z.string().optional(),
  user_id: z.string().optional(),
  scheduledStart: z.string().datetime().nullable().optional(),
  scheduledEnd: z.string().datetime().nullable().optional(),
  flexWindow: z.string().nullable().optional(),
  recurrenceKey: z.string().nullable().optional(),
  segments: z.array(PlanSegmentSchema).default([]).optional(),
  targets: z.record(z.string(), z.unknown()).default({}).optional(),
  reflectionPrompts: z.array(z.string()).default([]).optional(),
  status: z.enum(['scheduled', 'completed', 'skipped', 'expired']),
  logEntryId: z.string().nullable().optional(),
  checkIn: PlanCheckInSchema,
  notes: z.string().nullable().optional(),
  reminderState: z.record(z.string(), z.unknown()).optional(),
  metrics: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  deletedAt: z.string().nullable().optional(),
})

export const PracticePlanSchema = z.object({
  id: z.string(),
  user_id: z.string().optional(),
  title: z.string(),
  description: z.string().nullable().optional(),
  type: PracticePlanType,
  focusAreas: z.array(z.string()).default([]).optional(),
  techniques: z.array(z.string()).default([]).optional(),
  pieceRefs: z.array(PlanPieceRefSchema).default([]).optional(),
  schedule: z.object({
    kind: z.enum(['single', 'recurring']),
    rule: z.string().optional(),
    durationMinutes: z.number().int().nonnegative().optional(),
    timeOfDay: z.string().optional(),
    flexibility: z.enum(['fixed', 'same-day', 'anytime']).nullable().optional(),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().nullable().optional(),
    target: z.string().datetime().optional(),
    metadata: z.record(z.string(), z.unknown()).default({}).optional(),
  }),
  visibility: PracticePlanVisibility,
  status: PracticePlanStatus,
  ownerId: z.string().optional(),
  templateVersion: z.number().int().optional(),
  sourceTemplateId: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  archivedAt: z.string().datetime().nullable().optional(),
  deletedAt: z.string().nullable().optional(),
})

// Helper to parse timestamp - accepts both Unix timestamp (number) and ISO string
const TimestampSchema = z.union([
  z.number().int(),
  z
    .string()
    .datetime()
    .transform(str => new Date(str).getTime()),
])

// Logbook Entry schema for validation
export const LogbookEntrySchema = z.object({
  id: z.string(),
  user_id: z.string().optional(), // Optional since we add it server-side
  timestamp: TimestampSchema,
  duration: z.number().int().min(0),
  type: LogbookEntryType,
  // Status changes have no instrument
  instrument: InstrumentType.nullable().optional(),
  pieces: z.array(PieceSchema).default([]),
  techniques: z.array(z.string()).default([]),
  // Support both goal_ids and goalIds
  goal_ids: z.array(z.string()).default([]).optional(),
  goalIds: z.array(z.string()).default([]).optional(),
  notes: z.string().nullable().optional(),
  mood: MoodType.nullable().optional(),
  tags: z.array(z.string()).default([]),
  session_id: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  created_at: TimestampSchema.optional(),
  createdAt: z.string().datetime().optional(), // Support frontend's createdAt
  updated_at: TimestampSchema.optional(),
  updatedAt: z.string().datetime().optional(), // Support frontend's updatedAt
  sync_version: z.number().int().default(1).optional(),
  checksum: z.string().nullable().optional(),
  deleted_at: z.string().nullable().optional(),
  deletedAt: z.string().nullable().optional(), // Support frontend's deletedAt
  device_id: z.string().nullable().optional(),
  // Frontend-specific fields
  scoreId: z.string().nullable().optional(),
  scoreTitle: z.string().nullable().optional(),
  scoreComposer: z.string().nullable().optional(),
  autoTracked: z.boolean().nullable().optional(),
})

// Repertoire Item schema
export const RepertoireItemSchema = z.object({
  id: z.string(),
  user_id: z.string().optional(),
  score_id: z.string().nullable().optional(),
  scoreId: z.string().optional(), // Frontend uses scoreId, map to score_id in sanitizer
  title: z.string(),
  composer: z.string().nullable().optional(),
  status: z.enum([
    'planned',
    'learning',
    'working',
    'polished',
    'performance_ready',
    'archived',
  ]),
  started_at: z.string().datetime().nullable().optional(),
  last_practiced_at: z.string().datetime().nullable().optional(),
  target_tempo: z.number().nullable().optional(),
  current_tempo: z.number().nullable().optional(),
  notes: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  created_at: z.string().datetime().optional(),
  updated_at: z.string().datetime().optional(),
})

// Sync Event validation schemas
export const SyncEventSchema = z.discriminatedUnion('type', [
  // Entry events
  z.object({
    type: z.literal('ENTRY_CREATED'),
    entry: LogbookEntrySchema,
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('ENTRY_UPDATED'),
    entry: LogbookEntrySchema,
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('ENTRY_DELETED'),
    entryId: z.string(),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  // Piece events
  z.object({
    type: z.literal('PIECE_ADDED'),
    piece: RepertoireItemSchema,
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PIECE_UPDATED'),
    piece: RepertoireItemSchema,
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PIECE_REMOVED'),
    scoreId: z.string(),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    piece: RepertoireItemSchema.optional(), // Make piece optional for removal
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PIECE_DISSOCIATED'),
    scoreId: z.string(),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    piece: RepertoireItemSchema.optional(), // Make piece optional for dissociation
    seq: z.number().int().nonnegative().optional(),
  }),
  // Planning events
  z.object({
    type: z.literal('PLAN_CREATED'),
    plan: PracticePlanSchema,
    occurrences: z.array(PlanOccurrenceSchema).optional(),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PLAN_UPDATED'),
    plan: PracticePlanSchema,
    occurrences: z.array(PlanOccurrenceSchema).optional(),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PLAN_OCCURRENCE_COMPLETED'),
    occurrence: PlanOccurrenceSchema,
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    seq: z.number().int().nonnegative().optional(),
  }),
  // Bulk sync events
  z.object({
    type: z.literal('BULK_SYNC'),
    entries: z.array(LogbookEntrySchema),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    lastSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('REPERTOIRE_BULK_SYNC'),
    pieces: z.array(RepertoireItemSchema),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    lastSeq: z.number().int().nonnegative().optional(),
  }),
  // Control events
  z.object({
    type: z.literal('SYNC_REQUEST'),
    lastSyncTime: z.string().datetime().optional(),
    timestamp: z.string().datetime(),
    userId: z.string().optional(),
    lastSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PING'),
    timestamp: z.string().datetime(),
  }),
])

// Response event types (sent from server to client)
export const ResponseEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('WELCOME'),
    message: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('PONG'),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('SYNC_RESPONSE'),
    message: z.string(),
    timestamp: z.string().datetime(),
    lastSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('ERROR'),
    error: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('ENTRY_CREATED'),
    entry: LogbookEntrySchema,
    timestamp: z.string().datetime(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('ENTRY_UPDATED'),
    entry: LogbookEntrySchema,
    timestamp: z.string().datetime(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('ENTRY_DELETED'),
    entryId: z.string(),
    timestamp: z.string().datetime(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PLAN_CREATED'),
    plan: PracticePlanSchema,
    occurrences: z.array(PlanOccurrenceSchema).optional(),
    timestamp: z.string().datetime(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PLAN_UPDATED'),
    plan: PracticePlanSchema,
    occurrences: z.array(PlanOccurrenceSchema).optional(),
    timestamp: z.string().datetime(),
    seq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('PLAN_OCCURRENCE_COMPLETED'),
    occurrence: PlanOccurrenceSchema,
    timestamp: z.string().datetime(),
    seq: z.number().int().nonnegative().optional(),
  }),
])

// Helper function to sanitize and validate entry data
export function sanitizeEntry(
  entry: unknown
): z.infer<typeof LogbookEntrySchema> | null {
  try {
    // Parse and validate
    const validated = LogbookEntrySchema.parse(entry)

    // Transform field names if needed
    if (validated.goalIds && !validated.goal_ids) {
      validated.goal_ids = validated.goalIds
      delete validated.goalIds
    }

    // Normalize enum fields to lowercase
    if (validated.instrument) {
      validated.instrument = validated.instrument.toLowerCase() as z.infer<
        typeof InstrumentType
      >
    }
    if (validated.type) {
      validated.type = validated.type.toLowerCase() as z.infer<
        typeof LogbookEntryType
      >
    }
    if (validated.mood) {
      validated.mood = validated.mood.toLowerCase() as z.infer<typeof MoodType>
    }

    // Normalize score IDs if pieces are present
    if (validated.pieces && Array.isArray(validated.pieces)) {
      validated.pieces = validated.pieces.map(
        (piece: z.infer<typeof PieceSchema>) => {
          if (!piece || typeof piece !== 'object') {
            return piece
          }

          const normalizedPiece = { ...piece }
          if (
            typeof normalizedPiece.id === 'string' &&
            normalizedPiece.id.trim()
          ) {
            normalizedPiece.id = normalizeExistingScoreId(normalizedPiece.id)
          } else if (normalizedPiece.title) {
            normalizedPiece.id = generateNormalizedScoreId(
              normalizedPiece.title,
              normalizedPiece.composer
            )
          }

          return normalizedPiece
        }
      )
    }

    // Also normalize standalone scoreId field if present
    if (typeof validated.scoreId === 'string' && validated.scoreId.trim()) {
      const sanitized = normalizeExistingScoreId(validated.scoreId)
      validated.scoreId = sanitized || undefined
    }

    // Normalize scoreTitle and scoreComposer if present (for backward compatibility)
    if (
      !validated.scoreId &&
      validated.scoreTitle &&
      typeof validated.scoreTitle === 'string'
    ) {
      const scoreComposer =
        typeof validated.scoreComposer === 'string'
          ? validated.scoreComposer
          : ''
      const normalizedScoreId = generateNormalizedScoreId(
        validated.scoreTitle as string,
        scoreComposer
      )
      // Add the normalized scoreId to the entry
      validated.scoreId = normalizedScoreId
    }

    return validated
  } catch (error) {
    console.error('Entry validation failed:', error)
    return null
  }
}

// Helper function to sanitize and validate repertoire item data
export function sanitizeRepertoireItem(
  item: unknown
): z.infer<typeof RepertoireItemSchema> | null {
  try {
    // Parse and validate
    const validated = RepertoireItemSchema.parse(item)

    // Normalize status to lowercase
    if (validated.status) {
      validated.status = validated.status.toLowerCase() as z.infer<
        typeof RepertoireItemSchema
      >['status']
    }

    // Normalize scoreId if present
    if (validated.scoreId && typeof validated.scoreId === 'string') {
      validated.scoreId = normalizeExistingScoreId(validated.scoreId)
    }

    // Map scoreId to score_id for database compatibility
    if (validated.scoreId && !validated.score_id) {
      validated.score_id = validated.scoreId
    }
    // Ensure scoreId is present for frontend compatibility
    if (validated.score_id && !validated.scoreId) {
      validated.scoreId = validated.score_id
    }

    return validated
  } catch (error) {
    console.error('Repertoire item validation failed:', error)
    return null
  }
}

export function sanitizePracticePlan(
  plan: unknown
): z.infer<typeof PracticePlanSchema> | null {
  try {
    const validated = PracticePlanSchema.parse(plan)

    if (!Array.isArray(validated.focusAreas)) {
      validated.focusAreas = []
    }

    if (!Array.isArray(validated.techniques)) {
      validated.techniques = []
    }

    if (!Array.isArray(validated.pieceRefs)) {
      validated.pieceRefs = []
    }

    if (!Array.isArray(validated.tags)) {
      validated.tags = []
    }

    if (!validated.metadata || typeof validated.metadata !== 'object') {
      validated.metadata = {}
    }

    if (
      !validated.schedule.metadata ||
      typeof validated.schedule.metadata !== 'object'
    ) {
      validated.schedule.metadata = {}
    }

    return validated
  } catch (error) {
    console.error('Practice plan validation failed:', error)
    return null
  }
}

export function sanitizePlanOccurrence(
  occurrence: unknown
): z.infer<typeof PlanOccurrenceSchema> | null {
  try {
    const validated = PlanOccurrenceSchema.parse(occurrence)

    if (!Array.isArray(validated.segments)) {
      validated.segments = []
    }

    if (!validated.targets || typeof validated.targets !== 'object') {
      validated.targets = {}
    }

    if (!Array.isArray(validated.reflectionPrompts)) {
      validated.reflectionPrompts = []
    }

    if (validated.planId && !validated.plan_id) {
      validated.plan_id = validated.planId
    }

    if (validated.plan_id && !validated.planId) {
      validated.planId = validated.plan_id
    }

    return validated
  } catch (error) {
    console.error('Plan occurrence validation failed:', error)
    return null
  }
}

// Helper function to validate sync events
export function validateSyncEvent(
  event: unknown
): z.infer<typeof SyncEventSchema> | null {
  try {
    return SyncEventSchema.parse(event)
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error('Sync event validation failed:', error.issues)
    } else {
      console.error('Sync event validation failed:', error)
    }
    return null
  }
}

// Type aliases for use in other files
export type LogbookEntry = z.infer<typeof LogbookEntrySchema>
export type RepertoireItem = z.infer<typeof RepertoireItemSchema>
export type PracticePlan = z.infer<typeof PracticePlanSchema>
export type PlanOccurrence = z.infer<typeof PlanOccurrenceSchema>
