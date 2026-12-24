import type { LogbookEntry } from '@/api/logbook'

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
