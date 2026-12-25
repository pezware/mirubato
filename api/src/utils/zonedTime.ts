/** How far the clocks in a time zone are ahead of UTC, in milliseconds. */
function offsetAt(time: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(time)
  const read = (type: string) =>
    Number(parts.find(part => part.type === type)?.value)
  const local = Date.UTC(
    read('year'),
    read('month') - 1,
    read('day'),
    read('hour'),
    read('minute')
  )
  return local - Math.floor(time / 60_000) * 60_000
}

/**
 * The moment when clocks in a time zone show `timeOfDay` ("18:30") on the day
 * of `start`: a date, or a moment that falls on some day in that zone.
 */
export function atTimeOfDay(
  start: string,
  timeOfDay: string,
  timeZone: string
): Date {
  const [hours, minutes] = timeOfDay.split(':').map(Number)
  const startTime = new Date(start).getTime()
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(start)
  const day = new Date(
    isDateOnly ? startTime : startTime + offsetAt(startTime, timeZone)
  )
  day.setUTCHours(hours, minutes, 0, 0)

  const wanted = day.getTime()
  const guess = wanted - offsetAt(wanted, timeZone)
  // The clocks may change between the two
  return new Date(wanted - offsetAt(guess, timeZone))
}
