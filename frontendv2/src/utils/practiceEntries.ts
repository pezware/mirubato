import type { LogbookEntry } from '@/api/logbook'
import { generateNormalizedScoreId, isSameScore } from './scoreIdNormalizer'

/**
 * Status changes are kept in the logbook as history, not as practice.
 * Entries saved before issue #602 was fixed carry a nominal 1 minute duration,
 * so totals must exclude them by type rather than rely on the duration.
 */
export function isPracticeEntry(entry: {
  type?: LogbookEntry['type'] | string
}): boolean {
  return entry.type?.toLowerCase() !== 'status_change'
}

/** Whether an entry is about a piece: by its score id, else by its pieces. */
export function isEntryOfScore(
  entry: Pick<LogbookEntry, 'scoreId' | 'pieces'>,
  scoreId: string
): boolean {
  if (entry.scoreId) return isSameScore(entry.scoreId, scoreId)
  return (entry.pieces ?? []).some(piece =>
    isSameScore(
      generateNormalizedScoreId(piece.title || '', piece.composer || ''),
      scoreId
    )
  )
}
