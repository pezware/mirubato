import type { LogbookEntry } from '@/api/logbook'

/**
 * Type guards for instrument validation
 * Supports any instrument string (piano, guitar, violin, flute, etc.)
 */

/**
 * Convert generic instrument string to LogbookEntry instrument type
 * Now supports any instrument string
 */
export function toLogbookInstrument(
  value: string | undefined
): LogbookEntry['instrument'] {
  if (!value) return undefined
  return value.trim().toLowerCase()
}
