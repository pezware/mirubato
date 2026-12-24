import { z } from 'zod'

/**
 * Frontend validation schemas for forms
 * These match the API schemas but are tailored for client-side validation
 *
 * Note: Validation messages use i18n keys that are resolved at runtime
 * via the validationTranslator utility
 */

// Enum schemas matching API
export const LogbookEntryTypeSchema = z.enum([
  'practice',
  'performance',
  'lesson',
  'rehearsal',
  'technique',
  'status_change',
])

export const MoodSchema = z.enum([
  'frustrated',
  'neutral',
  'satisfied',
  'excited',
])

// Allow any non-empty string for instruments (supports custom instruments)
export const InstrumentSchema = z
  .string()
  .min(1, { message: 'validation:instrument.required' })
  .transform(s => s.toLowerCase())

// Piece validation schema
export const PieceSchema = z.object({
  title: z
    .string()
    .min(1, { message: 'validation:title.required' })
    .max(255, { message: 'validation:title.maxLength' }),
  composer: z
    .string()
    .max(255, { message: 'validation:composer.maxLength' })
    .nullable()
    .optional(),
  scoreId: z.string().optional(),
})

// Manual entry form validation schema
export const ManualEntryFormSchema = z.object({
  timestamp: z.string().datetime({ message: 'validation:datetime.invalid' }),
  duration: z
    .number()
    .int({ message: 'validation:duration.wholeNumber' })
    .min(1, { message: 'validation:duration.min' })
    .max(600, { message: 'validation:duration.max' }),
  type: LogbookEntryTypeSchema,
  instrument: InstrumentSchema.optional(),
  pieces: z
    .array(PieceSchema)
    .min(0)
    .max(10, { message: 'validation:pieces.max' })
    .refine(
      pieces =>
        pieces.filter(p => p.title.trim().length > 0).length > 0 ||
        pieces.length === 0,
      { message: 'validation:pieces.requireTitle' }
    ),
  techniques: z
    .array(z.string().min(1).max(100))
    .max(20, { message: 'validation:techniques.max' }),
  notes: z
    .string()
    .max(5000, { message: 'validation:notes.maxLength' })
    .nullable()
    .optional(),
  mood: MoodSchema.nullable().optional(),
  tags: z
    .array(z.string().min(1).max(50))
    .max(10, { message: 'validation:tags.max' }),
  goalIds: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})
