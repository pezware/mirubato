import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const start = vi.fn()
const node = () => ({
  connect: vi.fn(),
  start,
  stop: vi.fn(),
  frequency: {},
  gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
})
const audioContext = (state: string) =>
  class {
    state = state
    currentTime = 0
    destination = {}
    resume = () =>
      state === 'running' ? Promise.resolve() : new Promise<void>(() => {})
    createGain = node
    createOscillator = node
  }

describe('the reminder sound', () => {
  const load = () => import('./reminderChime')

  beforeEach(() => {
    vi.resetModules()
    start.mockClear()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => vi.unstubAllGlobals())

  it('plays two tones', async () => {
    vi.stubGlobal('AudioContext', audioContext('running'))
    await (await load()).playReminderChime()
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('leaves no tones waiting while the browser allows no sound', async () => {
    vi.stubGlobal('AudioContext', audioContext('suspended'))
    await expect((await load()).playReminderChime()).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
  })

  it('does not stop the timer in a browser without sound', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const chime = await load()
    expect(() => chime.prepareReminderChime()).not.toThrow()
    await expect(chime.playReminderChime()).rejects.toThrow()
  })
})
