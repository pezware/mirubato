/**
 * @mirubato/utils
 *
 * Shared utilities for Mirubato services.
 * This package provides cross-platform utilities used by frontend,
 * backend workers, and other services.
 */

// Score ID normalization utilities
export {
  normalizePieceTitle,
  normalizeComposer,
  isCanonicalScoreId,
  generateNormalizedScoreId,
  parseScoreId,
  isSameScore,
  levenshteinDistance,
  calculateSimilarity,
  findSimilarPieces,
  isSameScoreWithFuzzy,
  normalizeExistingScoreId,
} from './scoreIdNormalizer'

export type { DuplicateMatch } from './scoreIdNormalizer'

// Rules for choosing between copies of a synced record
export {
  DELETION_TOLERANCE,
  decideSync,
  getEditTime,
  editTimeAfter,
  nextEditTime,
  parseSyncTime,
} from './syncRules'

export type {
  StoredSyncRecord,
  SyncDecision,
  SyncRecordData,
} from './syncRules'
