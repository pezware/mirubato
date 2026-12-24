import { describe, expect, it } from 'vitest'
import {
  decideSync,
  editTimeAfter,
  nextEditTime,
  parseSyncTime,
} from '../syncRules'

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

describe('editTimeAfter', () => {
  it('is just after the edit it builds on, not the current time', () => {
    expect(editTimeAfter({ updatedAt: EARLY }, LATE)).toBe(
      '2026-01-01T10:00:00.001Z'
    )
  })

  it('does not build on a time that was in the future when it was saved', () => {
    expect(
      editTimeAfter({ updatedAt: '2027-01-01T00:00:00.000Z' }, EARLY)
    ).toBe('2026-01-01T10:00:00.001Z')
  })

  it('uses the time of the last save if there is no edit time', () => {
    expect(editTimeAfter({}, '2026-01-01 10:00:00')).toBe(
      '2026-01-01T10:00:00.001Z'
    )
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

  it('applies a deletion once', () => {
    const stored = { id: 'a', updatedAt: EARLY }
    const deletion = { id: 'a', deletedAt: LATE }
    expect(decideSync(live(stored), deletion)).toEqual({
      action: 'delete',
      deletedAt: LATE,
    })
    expect(decideSync({ data: stored, deletedAt: LATE }, deletion).action).toBe(
      'unchanged'
    )
    expect(decideSync(null, deletion).action).toBe('unchanged')
  })

  it('does not apply a deletion to an edit made well after it', () => {
    const deletion = { id: 'a', deletedAt: EARLY }
    expect(decideSync(live({ updatedAt: LATE }), deletion).action).toBe('stale')
    // A clock that is a little behind is no reason to keep the record
    expect(
      decideSync(live({ updatedAt: '2026-01-01T10:04:00.000Z' }), deletion)
        .action
    ).toBe('delete')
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

  describe('with a clock that runs ahead', () => {
    const NOW = Date.parse(LATE)
    const FUTURE = '2026-03-01T00:00:00.000Z'
    const sent = { id: 'a', notes: 'fast', updatedAt: FUTURE }
    const write = (
      stored: Parameters<typeof decideSync>[0],
      incoming: Record<string, unknown>,
      now: number
    ) => {
      const decision = decideSync(stored, incoming, now)
      if (decision.action !== 'write') throw new Error(decision.action)
      return decision.data
    }

    it('stores the time at which the edit arrived', () => {
      expect(write(null, sent, NOW)).toMatchObject({
        notes: 'fast',
        updatedAt: LATE,
      })
    })

    it('knows the same copy when it is sent again, also much later', () => {
      const data = write(null, sent, NOW)
      expect(decideSync(live(data), sent, NOW + 5000).action).toBe('unchanged')
      expect(
        decideSync(live(data), sent, Date.parse(FUTURE) + 5000).action
      ).toBe('unchanged')
    })

    it('lets another device edit, and the first copy does not undo that', () => {
      const first = write(null, sent, NOW)
      const edit = {
        id: 'a',
        notes: 'correct clock',
        updatedAt: '2026-01-01T11:00:10.000Z',
      }
      const second = write(live(first), edit, NOW + 10_000)
      expect(second.notes).toBe('correct clock')
      expect(decideSync(live(second), sent, NOW + 20_000).action).toBe('stale')
      expect(
        decideSync(
          { data: second, deletedAt: '2026-01-01T11:00:15.000Z' },
          sent,
          NOW + 20_000
        ).action
      ).toBe('deleted')
    })

    it('knows the copy that the old app kept with a slightly earlier time', () => {
      const kept = { ...sent, updatedAt: '2026-02-28T23:59:59.995Z' }
      const first = write(null, sent, NOW)
      const edit = { id: 'a', updatedAt: '2026-01-01T11:00:10.000Z' }
      const second = write(live(first), edit, NOW + 10_000)
      expect(decideSync(live(second), kept, NOW + 20_000).action).toBe('stale')
    })

    it('settles when two devices hold copies from different fast clocks', () => {
      const other = { ...sent, notes: 'other', updatedAt: '2026-02-01T00:00Z' }
      const first = write(null, other, NOW)
      const second = write(live(first), sent, NOW + 1000)
      expect(decideSync(live(second), other, NOW + 2000).action).toBe('stale')
      expect(decideSync(live(second), sent, NOW + 3000).action).toBe(
        'unchanged'
      )
    })

    it('accepts the next edit of the same device', () => {
      const first = write(null, sent, NOW)
      const next = { ...sent, updatedAt: '2026-03-01T00:01:00.000Z' }
      expect(decideSync(live(first), next, NOW + 60_000).action).toBe('write')
    })

    it('handles times in the future that are already stored', () => {
      const stored = {
        data: sent,
        deletedAt: null,
        savedAt: '2026-01-01 10:00:00',
      }
      expect(decideSync(stored, sent, NOW).action).toBe('unchanged')
      const edited = write(stored, { id: 'a', updatedAt: LATE }, NOW)
      expect(decideSync(live(edited), sent, NOW + 1000).action).toBe('stale')
    })

    it('does not take over how another copy was corrected', () => {
      const copy = {
        id: 'a',
        updatedAt: EARLY,
        clockFixes: [{ sent: 1, used: 2 }],
      }
      expect(write(null, copy, NOW)).toEqual({ id: 'a', updatedAt: EARLY })
    })

    it('stores a deletion with the time at which it arrived', () => {
      expect(
        decideSync(live({ updatedAt: EARLY }), { deletedAt: FUTURE }, NOW)
      ).toEqual({ action: 'delete', deletedAt: LATE })
    })
  })
})
