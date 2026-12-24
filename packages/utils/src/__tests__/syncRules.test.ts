import { describe, expect, it } from 'vitest'
import { decideSync, nextEditTime, parseSyncTime } from '../syncRules'

const EARLY = '2026-01-01T10:00:00.000Z'
const LATE = '2026-01-01T11:00:00.000Z'
const live = (data: Record<string, unknown>) => ({ data, deletedAt: null })

describe('parseSyncTime', () => {
  it.each([
    ['ISO', '2026-01-01T10:00:00.000Z'],
    ['ISO with offset', '2026-01-01T12:00:00+02:00'],
    ['SQLite, which is UTC', '2026-01-01 10:00:00'],
    ['milliseconds', Date.UTC(2026, 0, 1, 10)],
  ])('reads %s', (_name, value) => {
    expect(parseSyncTime(value)).toBe(Date.UTC(2026, 0, 1, 10))
  })

  it.each([undefined, null, '', 'yesterday', Number.NaN, {}])(
    'returns null for %s',
    value => {
      expect(parseSyncTime(value)).toBeNull()
    }
  )
})

describe('nextEditTime', () => {
  it('uses the current time', () => {
    expect(nextEditTime({ updatedAt: EARLY }, Date.parse(LATE))).toBe(LATE)
  })

  it('passes an edit from a device whose clock runs ahead', () => {
    const next = nextEditTime({ updatedAt: LATE }, Date.parse(EARLY))
    expect(Date.parse(next)).toBe(Date.parse(LATE) + 1)
  })
})

describe('decideSync', () => {
  it('writes a record that is not stored yet', () => {
    const data = { id: 'a', updatedAt: EARLY }
    expect(decideSync(null, data)).toEqual({ action: 'write', data })
  })

  it('keeps the newer edit, whichever arrives last', () => {
    const early = { id: 'a', updatedAt: EARLY }
    const late = { id: 'a', updatedAt: LATE }
    expect(decideSync(live(early), late).action).toBe('write')
    expect(decideSync(live(late), early).action).toBe('stale')
  })

  it('always applies a deletion, but only once', () => {
    const stored = { id: 'a', updatedAt: LATE }
    const deletion = { id: 'a', deletedAt: EARLY }
    expect(decideSync(live(stored), deletion).action).toBe('delete')
    expect(
      decideSync({ data: stored, deletedAt: EARLY }, deletion).action
    ).toBe('unchanged')
    expect(decideSync(null, deletion).action).toBe('unchanged')
  })

  it('restores a deleted record only for an edit made after both', () => {
    const stored = { data: { id: 'a', updatedAt: LATE }, deletedAt: EARLY }
    expect(decideSync(stored, { id: 'a', updatedAt: LATE }).action).toBe(
      'deleted'
    )
    expect(decideSync(stored, { id: 'a' }).action).toBe('deleted')
    expect(
      decideSync(stored, { id: 'a', updatedAt: '2026-01-01T11:00:00.001Z' })
        .action
    ).toBe('write')
  })

  it('completes the stored copy of the same edit without replacing values', () => {
    const stored = {
      updatedAt: EARLY,
      notes: 'kept',
      mood: null,
      pieces: [{ title: 'Nocturne' }],
      tags: ['a'],
    }
    const incoming = {
      updatedAt: EARLY,
      notes: 'other',
      mood: 'excited',
      scoreId: 'x',
      pieces: [{ title: 'Nocturne', tempo: 72 }],
      tags: [],
    }
    expect(decideSync(live(stored), incoming)).toEqual({
      action: 'write',
      data: {
        updatedAt: EARLY,
        notes: 'kept',
        mood: 'excited',
        scoreId: 'x',
        pieces: [{ title: 'Nocturne', tempo: 72 }],
        tags: ['a'],
      },
    })
  })

  it('does not rewrite the same edit for a missing or empty field', () => {
    const stored = { updatedAt: EARLY, notes: 'kept' }
    const incoming = { updatedAt: EARLY, mood: null, scoreId: undefined }
    expect(decideSync(live(stored), incoming).action).toBe('unchanged')
  })

  it('lets the last one win for records without edit times', () => {
    expect(decideSync(live({ theme: 'dark' }), { theme: 'light' })).toEqual({
      action: 'write',
      data: { theme: 'light' },
    })
    expect(decideSync(live({ theme: 'dark' }), { theme: 'dark' }).action).toBe(
      'unchanged'
    )
  })
})
