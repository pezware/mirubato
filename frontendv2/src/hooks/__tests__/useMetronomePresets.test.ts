import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useMetronomePresets } from '../useMetronomeSettings'
import { useAuthStore } from '../../stores/authStore'
import { userApi, type MetronomePreset } from '../../api/user'

vi.mock('../../api/user', () => ({
  userApi: { updatePreferences: vi.fn() },
}))

const PRESETS = 'mirubato-metronome-presets'
const preset = (id: string, hour = 10): MetronomePreset => ({
  id,
  name: id,
  bpm: 90,
  beatsPerMeasure: 4,
  beatValue: 4,
  volume: 70,
  selectedPattern: 'basic',
  createdAt: '2026-01-01T10:00:00.000Z',
  lastModified: `2026-01-01T${hour}:00:00.000Z`,
})
const byId = (...presets: MetronomePreset[]) =>
  Object.fromEntries(presets.map(p => [p.id, p]))

describe('metronome presets', () => {
  type Stored = Record<string, MetronomePreset>
  /** What the server holds per account, as the api keeps it. */
  let server: Record<string, Stored>

  const signIn = (id: string | null) => {
    if (id) localStorage.setItem('mirubato:user', JSON.stringify({ id }))
    else localStorage.removeItem('mirubato:user')
    act(() =>
      useAuthStore.setState({
        isAuthenticated: id !== null,
        user: id === null ? null : ({ id } as never),
      })
    )
  }
  const open = () => {
    const { result, unmount } = renderHook(() => useMetronomePresets())
    return {
      unmount,
      current: () => result.current,
      ids: () => result.current.presets.map(p => p.id).sort(),
    }
  }
  const saveSlow = (hook: ReturnType<typeof open>, name = 'Slow') => {
    let id = ''
    act(() => {
      id = hook.current().savePreset(name, {
        ...preset('x'),
        position: 'side',
        isExpanded: false,
      })
    })
    return id
  }
  const soon = (check: () => void) => waitFor(check, { timeout: 3000 })
  const settle = () =>
    act(() => new Promise<void>(resolve => setTimeout(resolve, 1300)))

  beforeEach(() => {
    localStorage.clear()
    server = {}
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(userApi.updatePreferences)
      .mockReset()
      .mockImplementation(async ({ metronomePresets = {} }) => {
        const { id } = JSON.parse(localStorage.getItem('mirubato:user')!)
        const stored = (server[id] ??= {})
        for (const sent of Object.values(metronomePresets)) {
          const before = stored[sent.id]
          if (!before || sent.lastModified > before.lastModified) {
            stored[sent.id] = sent
          }
        }
        return { metronomePresets: { ...stored } }
      })
    signIn(null)
  })

  it('sends presets made while signed out and fetches the others', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('local'))))
    server.anna = byId(preset('other-device'))
    const hook = open()
    expect(hook.ids()).toEqual(['local'])
    signIn('anna')

    await soon(() => expect(hook.ids()).toEqual(['local', 'other-device']))
    expect(Object.keys(server.anna).sort()).toEqual(['local', 'other-device'])
    expect(server.anna.local).not.toHaveProperty('ownerId')
  })

  it('stops sending when nothing changes any more', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('local'))))
    signIn('anna')
    open()
    // Once to send, and once more after taking over the answer
    await settle()
    await settle()
    const calls = vi.mocked(userApi.updatePreferences).mock.calls.length
    await settle()

    expect(userApi.updatePreferences).toHaveBeenCalledTimes(calls)
  })

  it('sends a new preset, an edit and a deletion as they are now', async () => {
    signIn('anna')
    const hook = open()
    const id = saveSlow(hook)
    await soon(() => expect(server.anna?.[id]?.bpm).toBe(90))

    act(() => hook.current().updatePreset(id, { bpm: 60 }))
    await soon(() => expect(server.anna[id].bpm).toBe(60))

    act(() => hook.current().deletePreset(id))
    expect(hook.ids()).toEqual([])
    await soon(() => expect(server.anna[id].deletedAt).toBeDefined())
  })

  it('follows an edit and a deletion on another device', async () => {
    localStorage.setItem(
      PRESETS,
      JSON.stringify(byId(preset('a'), preset('b')))
    )
    server.anna = byId(
      { ...preset('a', 11), bpm: 50 },
      { ...preset('b', 11), deletedAt: '2026-01-01T11:00:00.000Z' }
    )
    signIn('anna')
    const hook = open()

    await soon(() => expect(hook.ids()).toEqual(['a']))
    expect(hook.current().presets[0].bpm).toBe(50)
  })

  it('keeps an edit although the clock of another device was ahead', async () => {
    const ahead = new Date(Date.now() + 600_000).toISOString()
    server.anna = byId({ ...preset('a'), lastModified: ahead })
    signIn('anna')
    const hook = open()
    await soon(() => expect(hook.ids()).toEqual(['a']))

    act(() => hook.current().updatePreset('a', { bpm: 60 }))
    await soon(() => expect(server.anna.a.bpm).toBe(60))
    expect(hook.current().presets[0].bpm).toBe(60)
  })

  it('keeps an edit that is made while an older one is being sent', async () => {
    signIn('anna')
    const hook = open()
    const id = saveSlow(hook)
    const answer = vi.mocked(userApi.updatePreferences).getMockImplementation()!
    vi.mocked(userApi.updatePreferences).mockImplementationOnce(async sent => {
      const answered = await answer(sent)
      act(() => hook.current().updatePreset(id, { bpm: 61 }))
      return answered
    })

    await soon(() => expect(server.anna?.[id]?.bpm).toBe(61))
    expect(hook.current().presets[0].bpm).toBe(61)
  })

  it('keeps two accounts apart, also what was not sent yet', async () => {
    signIn('anna')
    const hook = open()
    vi.mocked(userApi.updatePreferences).mockRejectedValueOnce(
      new Error('offline')
    )
    const id = saveSlow(hook, 'of Anna')
    await soon(() => expect(hook.current().syncError).not.toBeNull())

    signIn('ben')
    await soon(() => expect(server.ben).toBeDefined())
    expect(server.ben).toEqual({})
    expect(hook.ids()).toEqual([])

    signIn('anna')
    await soon(() => expect(server.anna?.[id]?.name).toBe('of Anna'))
    expect(hook.ids()).toEqual([id])
  })

  it('sends nothing when another tab has switched the account', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('of-anna'))))
    signIn('anna')
    const hook = open()
    await soon(() => expect(server.anna?.['of-anna']).toBeDefined())
    vi.mocked(userApi.updatePreferences).mockClear()

    localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
    saveSlow(hook)
    await settle()
    expect(userApi.updatePreferences).not.toHaveBeenCalled()
  })

  it('gives presets to one account only when an answer is lost', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('a'))))
    vi.mocked(userApi.updatePreferences).mockRejectedValueOnce(
      new Error('offline')
    )
    signIn('anna')
    const hook = open()
    await soon(() => expect(hook.current().syncError).not.toBeNull())

    signIn('ben')
    await soon(() => expect(server.ben).toBeDefined())
    expect(server.ben).toEqual({})
  })

  it('keeps showing the presets of the last account when signed out', () => {
    localStorage.setItem(
      PRESETS,
      JSON.stringify({
        a: { ...preset('a'), ownerId: 'anna' },
        b: { ...preset('b'), ownerId: 'ben' },
        c: preset('c'),
      })
    )
    localStorage.setItem(
      'mirubato:logbook:synced',
      JSON.stringify({ userId: 'anna' })
    )
    expect(open().ids()).toEqual(['a', 'c'])
  })

  it('keeps presets that two open tabs save', () => {
    const first = open()
    const second = open()
    const ids = [saveSlow(first), saveSlow(second)].sort()

    const saved = JSON.parse(localStorage.getItem(PRESETS)!)
    expect(Object.keys(saved).sort()).toEqual(ids)
    expect(second.ids()).toEqual(ids)
  })

  it('does not use an answer for an account that was left meanwhile', async () => {
    signIn('anna')
    const hook = open()
    vi.mocked(userApi.updatePreferences).mockImplementationOnce(async () => {
      // Another tab, before this one notices
      localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
      return { metronomePresets: byId(preset('of-ben')) }
    })
    await settle()

    expect(hook.ids()).toEqual([])
  })

  it('loses nothing with a server that does not store presets yet', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('a'))))
    vi.mocked(userApi.updatePreferences).mockResolvedValue({})
    signIn('anna')
    const first = open()
    await settle()
    first.unmount()

    expect(open().ids()).toEqual(['a'])
  })
})
