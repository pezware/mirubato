import { describe, expect, it } from 'vitest'
import { atTimeOfDay } from './zonedTime'

describe('atTimeOfDay', () => {
  it.each([
    ['2026-01-10', '18:30', 'Asia/Taipei', '2026-01-10T10:30:00.000Z'],
    ['2026-01-10', '18:30', 'America/New_York', '2026-01-10T23:30:00.000Z'],
    ['2026-07-10', '18:30', 'America/New_York', '2026-07-10T22:30:00.000Z'],
    // The day that the moment falls on in the zone, not in UTC
    [
      '2026-01-10T20:00:00Z',
      '09:00',
      'Asia/Taipei',
      '2026-01-11T01:00:00.000Z',
    ],
    // Clocks change at 02:00 that night
    ['2026-03-08', '09:00', 'America/New_York', '2026-03-08T13:00:00.000Z'],
    ['2026-03-08', '01:00', 'America/New_York', '2026-03-08T06:00:00.000Z'],
    ['2026-03-08', '05:00', 'America/New_York', '2026-03-08T09:00:00.000Z'],
    ['2026-01-10', '09:00', 'UTC', '2026-01-10T09:00:00.000Z'],
  ])('%s at %s in %s', (start, timeOfDay, timeZone, expected) => {
    expect(atTimeOfDay(start, timeOfDay, timeZone).toISOString()).toBe(expected)
  })
})
