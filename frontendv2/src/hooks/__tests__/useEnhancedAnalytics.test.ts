import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { LogbookEntry } from '@/api/logbook'
import { reportsCache } from '@/utils/reportsCacheManager'
import {
  useEnhancedAnalytics,
  calculatePeriodComparative,
  calculateTimeSeriesDataByPeriod,
} from '../useEnhancedAnalytics'

const buildEntry = (overrides: Partial<LogbookEntry>): LogbookEntry => {
  const now = new Date().toISOString()
  return {
    id: 'entry',
    timestamp: now,
    duration: 30,
    type: 'practice',
    instrument: 'piano',
    pieces: [{ title: 'Sonata', composer: 'Mozart' }],
    techniques: [],
    goalIds: [],
    tags: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

// Status changes as they were saved before the fix: one minute each
const practice = buildEntry({ id: 'practice' })
const entries = [
  practice,
  buildEntry({ id: 'status-1', type: 'status_change', duration: 1 }),
  buildEntry({ id: 'status-2', type: 'status_change', duration: 1 }),
]

const analyse = (input: LogbookEntry[]) =>
  renderHook(() =>
    useEnhancedAnalytics({
      entries: input,
      filters: [],
      entriesHash: input.map(e => e.id).join(),
    })
  ).result.current

describe('useEnhancedAnalytics with status changes (issue #602)', () => {
  beforeEach(() => reportsCache.clear())

  it('does not count saved status changes as practice', () => {
    const analytics = analyse(entries)

    expect(analytics.todayTotal).toBe(30)
    expect(analytics.todayCount).toBe(1)
    expect(analytics.weekTotal).toBe(30)
    expect(analytics.pieceStats.get('Mozart - Sonata')).toMatchObject({
      count: 1,
      totalDuration: 30,
    })
    expect(analytics.timeSeriesData?.map(d => d.value)).toEqual([30])
    expect(analytics.distributionData?.byType.map(d => d.label)).toEqual([
      'practice',
    ])
    expect(analytics.summaryStats?.averageDuration).toBe(30)
  })

  it('keeps status changes in the entries shown in the history', () => {
    expect(analyse(entries).filteredEntries).toHaveLength(3)
  })

  it('does not start a streak from a status change alone', () => {
    expect(analyse([entries[1]]).currentStreak).toBe(0)
  })

  it('excludes status changes from the period chart and comparison', () => {
    expect(
      calculateTimeSeriesDataByPeriod(entries, 'month').map(d => d.value)
    ).toEqual([30])
    expect(calculatePeriodComparative(entries, 'week')[0].current).toBe(30)
  })
})
