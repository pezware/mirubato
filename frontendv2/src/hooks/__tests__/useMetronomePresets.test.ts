import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useMetronomePresets } from '../useMetronomeSettings'
import { useAuthStore } from '../../stores/authStore'
import { userApi, type MetronomePreset } from '../../api/user'

vi.mock('../../api/user', () => ({
  userApi: { getPreferences: vi.fn(), updatePreferences: vi.fn() },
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
  /** What the server holds, for the account that is signed in. */
  let server: Record<string, MetronomePreset> | undefined

  const signIn = (id: string | null) =>
    act(() =>
      useAuthStore.setState({
        isAuthenticated: id !== null,
        user: id === null ? null : ({ id } as never),
      })
    )
  const synced = () =>
    waitFor(
      () => {
        const { userId, edits } = JSON.parse(
          localStorage.getItem(`${PRESETS}-synced`) ?? '{}'
        )
        expect(userId).toBe(useAuthStore.getState().user?.id)
        expect(Object.keys(edits).sort()).toEqual(
          Object.keys(server ?? {}).sort()
        )
      },
      { timeout: 3000 }
    )
  const open = () => {
    const { result } = renderHook(() => useMetronomePresets())
    return {
      current: () => result.current,
      ids: () => result.current.presets.map(p => p.id).sort(),
    }
  }

  beforeEach(() => {
    localStorage.clear()
    server = undefined
    vi.mocked(userApi.getPreferences).mockImplementation(async () => ({
      metronomePresets: server,
    }))
    vi.mocked(userApi.updatePreferences).mockImplementation(async changes => {
      server = changes.metronomePresets
      return changes
    })
    signIn(null)
  })

  it('sends presets made while signed out, also ones marked as synced before', async () => {
    const marked = { ...preset('old'), synced: true }
    localStorage.setItem(PRESETS, JSON.stringify(byId(marked)))
    server = byId(preset('other-device'))
    const hook = open()
    signIn('anna')

    await synced()
    expect(Object.keys(server!).sort()).toEqual(['old', 'other-device'])
    expect(hook.ids()).toEqual(['old', 'other-device'])
  })

  it('sends a new preset, an edit and a deletion as they are now', async () => {
    signIn('anna')
    const hook = open()
    let id = ''
    act(() => {
      id = hook.current().savePreset('Slow', {
        ...preset('x'),
        position: 'side',
        isExpanded: false,
      })
    })
    await waitFor(() => expect(server?.[id]?.bpm).toBe(90), { timeout: 3000 })

    // Edit times have a resolution of one millisecond
    await new Promise(resolve => setTimeout(resolve, 5))
    act(() => hook.current().updatePreset(id, { bpm: 60 }))
    await waitFor(() => expect(server?.[id]?.bpm).toBe(60), { timeout: 3000 })

    act(() => hook.current().deletePreset(id))
    await waitFor(() => expect(server).toEqual({}), { timeout: 3000 })
    expect(hook.ids()).toEqual([])
  })

  it('drops a preset that was deleted on another device', async () => {
    localStorage.setItem(
      PRESETS,
      JSON.stringify(byId(preset('a'), preset('b')))
    )
    signIn('anna')
    const first = open()
    await synced()

    server = byId(preset('b'))
    const second = open()
    await waitFor(() => expect(second.ids()).toEqual(['b']), { timeout: 3000 })
    expect(Object.keys(server)).toEqual(['b'])
    expect(first).toBeDefined()
  })

  it('keeps the presets of two accounts apart', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('of-anna'))))
    signIn('anna')
    const hook = open()
    await synced()

    server = byId(preset('of-ben'))
    signIn('ben')
    await synced()
    expect(Object.keys(server)).toEqual(['of-ben'])
    expect(hook.ids()).toEqual(['of-ben'])
  })

  it('keeps the presets when the server cannot be reached', async () => {
    localStorage.setItem(PRESETS, JSON.stringify(byId(preset('a'))))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(userApi.getPreferences).mockRejectedValue(new Error('offline'))
    signIn('anna')
    const hook = open()

    await waitFor(() => expect(hook.current().syncError).not.toBeNull(), {
      timeout: 3000,
    })
    expect(hook.ids()).toEqual(['a'])
    expect(userApi.updatePreferences).not.toHaveBeenCalled()
  })
})
