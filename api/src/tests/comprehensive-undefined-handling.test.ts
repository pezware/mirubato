import { describe, it, expect } from 'vitest'
import { sanitizeForD1 } from '../utils/database'

describe('Comprehensive Undefined Value Handling', () => {
  describe('sanitizeForD1 comprehensive tests', () => {
    it('should handle all possible undefined scenarios in logbook entries', () => {
      const entryWithManyUndefinedFields = {
        id: 'entry_123',
        timestamp: '2025-06-27T19:00:00.000Z',
        duration: 30,
        type: 'Practice',
        instrument: 'Guitar',
        pieces: [
          {
            title: 'Test Piece',
            composer: undefined, // ❌ Common source of D1_TYPE_ERROR
            measures: undefined, // ❌ Not set in ManualEntryForm
            tempo: undefined, // ❌ Not set in ManualEntryForm
            id: undefined, // ❌ Optional field
          },
          {
            title: 'Another Piece',
            composer: 'Bach',
            measures: undefined,
            tempo: undefined,
            id: undefined,
          },
        ],
        techniques: [],
        goalIds: [],
        notes: undefined, // ❌ Empty form field
        mood: undefined, // ❌ Empty form field
        tags: [],
        metadata: {
          source: 'manual',
          accuracy: undefined, // ❌ Optional field
          notesPlayed: undefined, // ❌ Optional field
          mistakeCount: undefined, // ❌ Optional field
        },
        createdAt: '2025-06-27T19:00:00.000Z',
        updatedAt: '2025-06-27T19:00:00.000Z',
        deletedAt: undefined, // ❌ Optional field
      }

      const sanitized = sanitizeForD1(entryWithManyUndefinedFields)

      // Verify all undefined values are converted to null
      expect(sanitized).toEqual({
        id: 'entry_123',
        timestamp: '2025-06-27T19:00:00.000Z',
        duration: 30,
        type: 'Practice',
        instrument: 'Guitar',
        pieces: [
          {
            title: 'Test Piece',
            composer: null, // ✅ Converted from undefined
            measures: null, // ✅ Converted from undefined
            tempo: null, // ✅ Converted from undefined
            id: null, // ✅ Converted from undefined
          },
          {
            title: 'Another Piece',
            composer: 'Bach',
            measures: null, // ✅ Converted from undefined
            tempo: null, // ✅ Converted from undefined
            id: null, // ✅ Converted from undefined
          },
        ],
        techniques: [],
        goalIds: [],
        notes: null, // ✅ Converted from undefined
        mood: null, // ✅ Converted from undefined
        tags: [],
        metadata: {
          source: 'manual',
          accuracy: null, // ✅ Converted from undefined
          notesPlayed: null, // ✅ Converted from undefined
          mistakeCount: null, // ✅ Converted from undefined
        },
        createdAt: '2025-06-27T19:00:00.000Z',
        updatedAt: '2025-06-27T19:00:00.000Z',
        deletedAt: null, // ✅ Converted from undefined
      })
    })

    it('should handle mixed null and undefined values correctly', () => {
      const mixedData = {
        notes: undefined, // Should become null
        mood: null, // Should stay null
        composer: undefined, // Should become null
        title: 'Valid', // Should stay as is
        metadata: {
          source: 'manual',
          extra: undefined, // Should become null
          other: null, // Should stay null
        },
      }

      const result = sanitizeForD1(mixedData)

      expect(result).toEqual({
        notes: null,
        mood: null,
        composer: null,
        title: 'Valid',
        metadata: {
          source: 'manual',
          extra: null,
          other: null,
        },
      })
    })

    it('should handle deeply nested undefined values', () => {
      const deeplyNested = {
        level1: {
          level2: {
            level3: {
              value: undefined,
              array: [undefined, 'valid', undefined],
              nested: {
                deep: undefined,
              },
            },
          },
          directUndefined: undefined,
        },
      }

      const result = sanitizeForD1(deeplyNested)

      expect(result).toEqual({
        level1: {
          level2: {
            level3: {
              value: null,
              array: [null, 'valid', null],
              nested: {
                deep: null,
              },
            },
          },
          directUndefined: null,
        },
      })
    })
  })

  describe('Edge cases', () => {
    it('should handle empty objects and arrays', () => {
      const data = {
        emptyObject: {},
        emptyArray: [],
        nullValue: null,
        undefinedValue: undefined,
        zeroValue: 0,
        emptyString: '',
        falseValue: false,
      }

      const result = sanitizeForD1(data)

      expect(result).toEqual({
        emptyObject: {},
        emptyArray: [],
        nullValue: null,
        undefinedValue: null, // ✅ Converted
        zeroValue: 0, // ✅ Preserved
        emptyString: '', // ✅ Preserved
        falseValue: false, // ✅ Preserved
      })
    })

    it('should handle circular references safely', () => {
      // This would cause infinite recursion if not handled properly
      const parent: Record<string, unknown> = { name: 'parent' }
      const child: Record<string, unknown> = { name: 'child', parent }
      parent.child = child

      // Should not throw an error
      expect(() => sanitizeForD1(parent)).not.toThrow()
    })
  })
})
