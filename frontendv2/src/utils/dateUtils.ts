// Re-export all date utilities from @mirubato/ui
// This file maintains backward compatibility for existing imports
export {
  formatDuration,
  formatDurationLong,
  formatTime,
  formatDateTime,
  formatDateSeparator,
  formatRelativeTime,
  capitalizeTimeString,
  getDateLocale,
  // Timer utilities (for raw seconds)
  formatTimerDisplay,
  formatTimerCompact,
} from '@mirubato/ui'
