/**
 * Validation utilities
 */

// Normalize terms for consistent storage and searching
export function normalizeTerm(term: string): string {
  return term
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ') // Normalize spaces
    .replace(/['']/g, "'") // Normalize quotes
    .replace(/[""]/g, '"') // Normalize double quotes
    .replace(/[–—]/g, '-') // Normalize dashes
}
