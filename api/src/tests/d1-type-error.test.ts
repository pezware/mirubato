import { describe, it, expect } from 'vitest'
import { sanitizeForD1 } from '../utils/database'

describe('D1 Type Error Prevention', () => {
  describe('sanitizeForD1', () => {
    it('should convert undefined to null', () => {
      expect(sanitizeForD1(undefined)).toBe(null)
    })

    it('should preserve null values', () => {
      expect(sanitizeForD1(null)).toBe(null)
    })

    it('should handle objects with undefined properties', () => {
      const input = {
        notes: undefined,
        mood: undefined,
        duration: 30,
        valid: 'value',
      }

      const result = sanitizeForD1(input)
      expect(result).toEqual({
        notes: null,
        mood: null,
        duration: 30,
        valid: 'value',
      })
    })

    it('should handle nested objects with undefined values', () => {
      const input = {
        entry: {
          notes: undefined,
          metadata: {
            source: 'manual',
            extra: undefined,
          },
        },
        mood: undefined,
      }

      const result = sanitizeForD1(input)
      expect(result).toEqual({
        entry: {
          notes: null,
          metadata: {
            source: 'manual',
            extra: null,
          },
        },
        mood: null,
      })
    })

    it('should handle arrays with undefined values', () => {
      const input = [undefined, 'valid', undefined, null]
      const result = sanitizeForD1(input)
      expect(result).toEqual([null, 'valid', null, null])
    })
  })
})
