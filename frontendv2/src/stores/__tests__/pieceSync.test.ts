import { AxiosError, type AxiosResponse } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CreateRepertoireInput,
  RepertoireItem,
  UpdateRepertoireInput,
} from '@/api/repertoire'

vi.mock('@/api/repertoire', () => ({
  repertoireApi: {
    list: vi.fn(),
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    dissociate: vi.fn(),
  },
}))
vi.mock('@/api/goals', () => ({
  goalsApi: { list: vi.fn(), create: vi.fn() },
}))
vi.mock('@/api/auth')
vi.mock('@/api/user')
const syncLogbook = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../logbookStore', () => ({
  useLogbookStore: {
    getState: () => ({
      createEntry: vi.fn(),
      setLocalMode: vi.fn(),
      syncWithServer: syncLogbook,
      initializeWebSocketSync: vi.fn(),
    }),
  },
}))
vi.mock('../planningStore', () => ({
  usePlanningStore: {
    getState: () => ({ setLocalMode: vi.fn(), pushLocalPlans: vi.fn() }),
  },
}))

import { authApi } from '@/api/auth'
import { goalsApi } from '@/api/goals'
import { repertoireApi } from '@/api/repertoire'
import { useAuthStore } from '../authStore'
import { importPieces } from '../pieceSync'
import { useRepertoireStore } from '../repertoireStore'

const PIECES = 'mirubato:repertoire:items'

/** What the server has stored, by account. */
let server: Record<string, Record<string, RepertoireItem>>
let isReachable: boolean
let refusedId: string | null
let refusedWith: number

const refusal = (status: number) =>
  new AxiosError('Refused', undefined, undefined, undefined, {
    status,
  } as AxiosResponse)

const account = () => {
  if (!isReachable) throw new AxiosError('Network Error')
  const { id } = JSON.parse(localStorage.getItem('mirubato:user')!)
  return (server[id] ??= {})
}
const piece = (
  scoreId: string,
  details: Partial<RepertoireItem> = {}
): RepertoireItem => ({
  id: scoreId,
  scoreId,
  status: 'planned',
  practiceCount: 0,
  totalPracticeTime: 0,
  createdAt: 1,
  updatedAt: 1,
  ...details,
})

const store = () => useRepertoireStore.getState()
const shown = () => [...store().repertoire.keys()].sort()
const onServer = (id: string) => Object.keys(server[id] ?? {}).sort()

const signIn = async (id: string) => {
  localStorage.setItem('auth-token', `of-${id}`)
  localStorage.setItem('mirubato:user', JSON.stringify({ id }))
  useAuthStore.setState({ isAuthenticated: true })
  await store().syncLocalData()
}
const signOut = () => {
  localStorage.removeItem('auth-token')
  localStorage.removeItem('mirubato:user')
  useAuthStore.setState({ isAuthenticated: false })
  store().setLocalMode(true)
}
/** Opens the app again, with nothing in memory. */
const reload = () =>
  useRepertoireStore.setState({
    repertoire: new Map(),
    goals: new Map(),
    isLocalMode: true,
  })

describe('pieces of an account', () => {
  beforeEach(() => {
    const disk = new Map<string, string>()
    vi.mocked(localStorage.getItem).mockImplementation(
      key => disk.get(key) ?? null
    )
    vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
      disk.set(key, value)
    })
    vi.mocked(localStorage.removeItem).mockImplementation(key => {
      disk.delete(key)
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    server = {}
    isReachable = true
    refusedId = null
    refusedWith = 400
    vi.mocked(repertoireApi.list)
      .mockReset()
      .mockImplementation(async () => ({ items: Object.values(account()) }))
    vi.mocked(repertoireApi.add)
      .mockReset()
      .mockImplementation(async (input: CreateRepertoireInput) => {
        const pieces = account()
        if (input.scoreId === refusedId) throw refusal(refusedWith)
        return (pieces[input.scoreId] = piece(input.scoreId, input))
      })
    vi.mocked(repertoireApi.update)
      .mockReset()
      .mockImplementation(async (id: string, input: UpdateRepertoireInput) => {
        const pieces = account()
        if (!pieces[id]) throw refusal(404)
        pieces[id] = { ...pieces[id], ...input }
        return { message: '' }
      })
    const remove = async (id: string) => {
      const pieces = account()
      if (!pieces[id]) throw refusal(404)
      delete pieces[id]
      return { message: '' } as never
    }
    vi.mocked(repertoireApi.remove).mockReset().mockImplementation(remove)
    vi.mocked(repertoireApi.dissociate).mockReset().mockImplementation(remove)
    vi.mocked(goalsApi.list).mockReset().mockResolvedValue({ goals: [] })
    vi.mocked(goalsApi.create).mockReset()
    signOut()
    reload()
  })

  it('sends pieces added signed out, also after a reload', async () => {
    await store().addToRepertoire('waltz-chopin', 'learning')
    reload()
    await signIn('anna')

    expect(server.anna['waltz-chopin'].status).toBe('learning')
    expect(shown()).toEqual(['waltz-chopin'])
    expect(store().isLocalMode).toBe(false)
  })

  it('keeps the details of a piece that the account has already', async () => {
    server.anna = {
      'waltz-chopin': piece('waltz-chopin', {
        status: 'polished',
        personalNotes: 'By heart',
      }),
    }
    await store().addToRepertoire('waltz-chopin')
    await signIn('anna')
    expect(server.anna['waltz-chopin']).toMatchObject({
      status: 'polished',
      personalNotes: 'By heart',
    })
  })

  it('sends only what was changed, so newer details stay', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    await store().updateRepertoireNotes('waltz-chopin', 'Slower')
    server.anna['waltz-chopin'].status = 'polished'
    await signIn('anna')

    expect(server.anna['waltz-chopin']).toMatchObject({
      status: 'polished',
      personalNotes: 'Slower',
    })
    expect(store().repertoire.get('waltz-chopin')?.status).toBe('polished')
  })

  it('sends notes that were cleared', async () => {
    server.anna = {
      'waltz-chopin': piece('waltz-chopin', { personalNotes: 'x' }),
    }
    await signIn('anna')
    signOut()
    await store().updateRepertoireNotes('waltz-chopin', '')
    await signIn('anna')
    expect(server.anna['waltz-chopin'].personalNotes).toBe('')
  })

  it.each(['removeFromRepertoire', 'dissociatePieceFromRepertoire'] as const)(
    'sends a piece that left while signed out: %s',
    async action => {
      server.anna = { 'waltz-chopin': piece('waltz-chopin') }
      await signIn('anna')
      signOut()
      await store()[action]('waltz-chopin')
      await signIn('anna')
      expect(onServer('anna')).toEqual([])
      expect(shown()).toEqual([])
    }
  )

  it('does not bring back a piece removed on another device', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    await store().updateRepertoireNotes('waltz-chopin', 'Slower')
    server.anna = {}
    await signIn('anna')
    expect(onServer('anna')).toEqual([])
    expect(shown()).toEqual([])
  })

  it('keeps the pieces of two accounts apart', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    await store().updateRepertoireNotes('waltz-chopin', 'Slower')
    await store().addToRepertoire('fugue-bach')

    await signIn('ben')
    expect(onServer('ben')).toEqual(['fugue-bach'])
    expect(shown()).toEqual(['fugue-bach'])
    signOut()

    await signIn('anna')
    expect(shown()).toEqual(['waltz-chopin'])
    expect(server.anna['waltz-chopin'].personalNotes).toBe('Slower')
  })

  it('sends every change of a piece that was added signed out', async () => {
    await store().addToRepertoire('waltz-chopin')
    await store().updateRepertoireNotes('waltz-chopin', 'Slower')
    await signIn('anna')
    expect(server.anna['waltz-chopin'].personalNotes).toBe('Slower')

    signOut()
    await store().updateRepertoireStatus('waltz-chopin', 'polished')
    await store().updateRepertoireNotes('waltz-chopin', 'Faster')
    await signIn('anna')
    expect(server.anna['waltz-chopin']).toMatchObject({
      status: 'polished',
      personalNotes: 'Faster',
    })
  })

  it('does not show the pieces of another account while offline', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    isReachable = false
    await expect(signIn('ben')).rejects.toThrow()
    expect(shown()).toEqual([])
  })

  it('keeps unsent pieces if the server cannot be reached', async () => {
    await store().addToRepertoire('waltz-chopin')
    isReachable = false
    await expect(signIn('anna')).rejects.toThrow('Network Error')
    expect(shown()).toEqual(['waltz-chopin'])

    isReachable = true
    await store().loadRepertoire()
    await vi.waitFor(() => expect(onServer('anna')).toEqual(['waltz-chopin']))
  })

  it.each([400, 500])('goes on if a piece is refused: %i', async status => {
    refusedWith = status
    refusedId = 'fugue-bach'
    await store().addToRepertoire('fugue-bach')
    await store().addToRepertoire('waltz-chopin')
    useRepertoireStore.setState({
      goals: new Map([['g', { id: 'g', title: 'Goal' } as never]]),
    })
    vi.mocked(goalsApi.create).mockRejectedValue(refusal(500))
    await signIn('anna')

    expect(onServer('anna')).toEqual(['waltz-chopin'])
    expect(shown()).toEqual(['fugue-bach', 'waltz-chopin'])
    expect(store().isLocalMode).toBe(false)
  })

  it('sends goals once, not on every sync', async () => {
    useRepertoireStore.setState({
      goals: new Map([['g', { id: 'g', title: 'Goal' } as never]]),
    })
    await signIn('anna')
    await store().syncLocalData()
    expect(goalsApi.create).toHaveBeenCalledTimes(1)
  })

  it('sends no goal to another account, and keeps it for its own', async () => {
    await signIn('anna')
    const goal = { id: 'g', title: 'Goal' } as never
    useRepertoireStore.setState({ goals: new Map([['g', goal]]) })
    localStorage.setItem('mirubato:repertoire:goals', JSON.stringify([goal]))
    signOut()

    await signIn('ben')
    expect(goalsApi.create).not.toHaveBeenCalled()
    expect(store().goals.size).toBe(0)
    signOut()
    await signIn('anna')
    expect(goalsApi.create).toHaveBeenCalledTimes(1)
    expect([...store().goals.keys()]).toEqual(['g'])
  })

  it('removes nothing from an account for a piece added and removed signed out', async () => {
    server.ben = { 'waltz-chopin': piece('waltz-chopin') }
    await store().addToRepertoire('waltz-chopin')
    await store().updateRepertoireNotes('waltz-chopin', 'Slower')
    await store().removeFromRepertoire('waltz-chopin')
    await signIn('ben')
    expect(onServer('ben')).toEqual(['waltz-chopin'])
  })

  it.each(['removeFromRepertoire', 'dissociatePieceFromRepertoire'] as const)(
    'starts afresh with a piece that is added again: %s',
    async action => {
      server.anna = {
        'waltz-chopin': piece('waltz-chopin', {
          status: 'dropped',
          personalNotes: 'Old',
        }),
      }
      await signIn('anna')
      signOut()
      await store()[action]('waltz-chopin')
      await store().addToRepertoire('waltz-chopin', 'learning')
      await store().updateRepertoireNotes('waltz-chopin', 'New')
      await signIn('anna')

      expect(server.anna['waltz-chopin']).toMatchObject({
        status: 'learning',
        personalNotes: 'New',
      })
      expect(repertoireApi.remove).toHaveBeenCalledTimes(1)
    }
  )

  it.each([true, false])(
    'does not blank a piece that is added a second time, signed in: %s',
    async isSignedIn => {
      server.anna = {
        'waltz-chopin': piece('waltz-chopin', { personalNotes: 'By heart' }),
      }
      await signIn('anna')
      if (!isSignedIn) signOut()
      await store().addToRepertoire('waltz-chopin')
      importPieces([piece('waltz-chopin')])
      await store().loadRepertoire()
      expect(store().repertoire.get('waltz-chopin')?.personalNotes).toBe(
        'By heart'
      )
      expect(server.anna['waltz-chopin'].personalNotes).toBe('By heart')
    }
  )

  it('lets a refused piece be changed and removed', async () => {
    refusedId = 'fugue-bach'
    await store().addToRepertoire('fugue-bach')
    await signIn('anna')
    await store().updateRepertoireNotes('fugue-bach', 'Slower')
    expect(store().repertoire.get('fugue-bach')?.personalNotes).toBe('Slower')

    await store().removeFromRepertoire('fugue-bach')
    refusedId = null
    await store().syncLocalData()
    await store().syncLocalData()
    expect(onServer('anna')).toEqual([])
    expect(shown()).toEqual([])
  })

  it('never puts older notes over newer ones', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    await store().updateRepertoireNotes('waltz-chopin', 'First')
    vi.mocked(repertoireApi.update).mockRejectedValueOnce(refusal(500))
    await signIn('anna')
    expect(server.anna['waltz-chopin'].personalNotes).toBeUndefined()

    await store().updateRepertoireNotes('waltz-chopin', 'Second')
    await store().syncLocalData()
    await store().syncLocalData()
    expect(server.anna['waltz-chopin'].personalNotes).toBe('Second')
  })

  it.each([true, false])(
    'keeps pieces from a file, signed in: %s',
    async isSignedIn => {
      server.anna = {
        'waltz-chopin': piece('waltz-chopin', { status: 'polished' }),
      }
      await signIn('anna')
      if (!isSignedIn) signOut()
      importPieces([piece('waltz-chopin'), piece('fugue-bach')])
      reload()
      await store().loadRepertoire()
      await signIn('anna')
      expect(onServer('anna')).toEqual(['fugue-bach', 'waltz-chopin'])
      expect(shown()).toEqual(['fugue-bach', 'waltz-chopin'])
      expect(server.anna['waltz-chopin'].status).toBe('polished')
    }
  )

  it('stops sending when another account signs in', async () => {
    await store().addToRepertoire('waltz-chopin')
    await store().addToRepertoire('fugue-bach')
    vi.mocked(repertoireApi.add).mockImplementationOnce(async input => {
      const added = (account()[input.scoreId] = piece(input.scoreId))
      localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
      return added
    })
    await signIn('anna')
    expect(onServer('anna')).toHaveLength(1)
    expect(onServer('ben')).toEqual([])
  })

  it('keeps a change that is made while an earlier one is sent', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    await store().updateRepertoireNotes('waltz-chopin', 'First')
    vi.mocked(repertoireApi.update).mockImplementationOnce(
      async (id, input) => {
        await store().updateRepertoireNotes(id, 'Second')
        Object.assign(server.anna[id], input)
        return { message: '' }
      }
    )
    await signIn('anna')
    expect(server.anna['waltz-chopin'].personalNotes).toBe('Second')
  })

  it('does not lose the stored pieces for a damaged one', async () => {
    await store().addToRepertoire('waltz-chopin')
    const stored = JSON.parse(localStorage.getItem(PIECES)!)
    localStorage.setItem(PIECES, JSON.stringify([null, {}, ...stored]))
    importPieces([piece('fugue-bach')])
    await store().loadRepertoire()
    expect(shown()).toEqual(['fugue-bach', 'waltz-chopin'])
  })

  it('shares one sync between two callers', async () => {
    await store().addToRepertoire('waltz-chopin')
    await Promise.all([signIn('anna'), signIn('anna')])
    expect(repertoireApi.add).toHaveBeenCalledTimes(1)
  })

  it.each(['endSession', 'logout'] as const)(
    'notes changes after %s',
    async action => {
      server.anna = { 'waltz-chopin': piece('waltz-chopin') }
      await signIn('anna')
      await useAuthStore.getState()[action]()
      expect(store().isLocalMode).toBe(true)
    }
  )

  it('starts afresh with a piece that is added again offline', async () => {
    server.anna = {
      'waltz-chopin': piece('waltz-chopin', { status: 'dropped' }),
    }
    await signIn('anna')
    store().setLocalMode(true)
    await store().removeFromRepertoire('waltz-chopin')
    await store().addToRepertoire('waltz-chopin', 'learning')
    await store().updateRepertoireNotes('waltz-chopin', 'New')
    await store().syncLocalData()
    expect(server.anna['waltz-chopin'].status).toBe('learning')
  })

  it('shows a piece that reached the server while its list was on the way', async () => {
    await signIn('anna')
    vi.mocked(repertoireApi.list).mockImplementationOnce(async () => {
      const items = Object.values(account())
      await store().addToRepertoire('waltz-chopin')
      return { items }
    })
    await store().syncLocalData()
    expect(onServer('anna')).toEqual(['waltz-chopin'])
    expect(shown()).toEqual(['waltz-chopin'])
  })

  it('keeps a piece that is added again after a refused removal', async () => {
    server.anna = {
      'waltz-chopin': piece('waltz-chopin', { status: 'dropped' }),
    }
    await signIn('anna')
    signOut()
    await store().removeFromRepertoire('waltz-chopin')
    vi.mocked(repertoireApi.remove).mockRejectedValueOnce(refusal(500))
    await signIn('anna')

    vi.mocked(repertoireApi.remove).mockRejectedValueOnce(refusal(500))
    await store().addToRepertoire('waltz-chopin', 'learning')
    await store().syncLocalData()
    expect(store().repertoire.get('waltz-chopin')?.status).toBe('learning')
    await store().syncLocalData()
    expect(server.anna['waltz-chopin'].status).toBe('learning')
  })

  it('does not add a piece to an account that signs in after its removal', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    await signIn('anna')
    signOut()
    await store().removeFromRepertoire('waltz-chopin')
    store().setLocalMode(true)
    localStorage.setItem('mirubato:user', JSON.stringify({ id: 'anna' }))
    await store().addToRepertoire('waltz-chopin', 'learning')
    vi.mocked(repertoireApi.remove).mockImplementationOnce(async id => {
      delete server.anna[id]
      localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
      return { message: '' }
    })
    await signIn('anna')
    expect(onServer('ben')).toEqual([])
    signOut()
    await signIn('anna')
    expect(server.anna['waltz-chopin'].status).toBe('learning')
  })

  it('sends a change of a refused piece at once when online', async () => {
    refusedId = 'fugue-bach'
    await store().addToRepertoire('fugue-bach')
    await signIn('anna')
    refusedId = null
    await store().updateRepertoireNotes('fugue-bach', 'Slower')
    await vi.waitFor(() =>
      expect(server.anna['fugue-bach']?.personalNotes).toBe('Slower')
    )
  })

  it('sends a piece that is added during the sync', async () => {
    vi.mocked(repertoireApi.list).mockImplementationOnce(async () => {
      await store().addToRepertoire('waltz-chopin')
      return { items: [] }
    })
    await signIn('anna')
    expect(onServer('anna')).toEqual(['waltz-chopin'])
    expect(shown()).toEqual(['waltz-chopin'])
  })

  it('ignores the answer if another account signs in meanwhile', async () => {
    server.anna = { 'waltz-chopin': piece('waltz-chopin') }
    vi.mocked(repertoireApi.list).mockImplementationOnce(async () => {
      const items = Object.values(account())
      localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
      return { items }
    })
    await signIn('anna')
    expect(shown()).toEqual([])
  })

  describe('from an earlier version of the app', () => {
    beforeEach(() => {
      localStorage.setItem(PIECES, JSON.stringify([piece('waltz-chopin')]))
    })

    it('sends the pieces that the account lacks, once', async () => {
      server.anna = { 'fugue-bach': piece('fugue-bach') }
      localStorage.setItem(
        'mirubato:repertoire:deletedItems',
        JSON.stringify(['fugue-bach'])
      )
      await signIn('anna')
      expect(onServer('anna')).toEqual(['waltz-chopin'])

      server.anna = {}
      await store().syncLocalData()
      expect(onServer('anna')).toEqual([])
    })

    it('leaves them to the account that was here before', async () => {
      localStorage.setItem(
        'mirubato:logbook:synced',
        JSON.stringify({ userId: 'anna' })
      )
      await signIn('ben')
      expect(onServer('ben')).toEqual([])
      expect(shown()).toEqual([])
      signOut()
      await signIn('anna')
      expect(onServer('anna')).toEqual(['waltz-chopin'])
    })

    it('knows the old owner although the logbook changes over first', async () => {
      localStorage.setItem(
        'mirubato:logbook:synced',
        JSON.stringify({ userId: 'anna' })
      )
      syncLogbook.mockImplementationOnce(async () => {
        localStorage.setItem(
          'mirubato:logbook:synced',
          JSON.stringify({ userId: 'ben' })
        )
      })
      vi.mocked(authApi.verifyMagicLink).mockImplementationOnce(async () => {
        localStorage.setItem('auth-token', 'of-ben')
        localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
        return { user: { id: 'ben' } } as never
      })
      await useAuthStore.getState().verifyMagicLink('link')

      expect(syncLogbook).toHaveBeenCalled()
      expect(onServer('ben')).toEqual([])
      expect(shown()).toEqual([])
      await signIn('anna')
      expect(onServer('anna')).toEqual(['waltz-chopin'])
    })

    it('sends its dissociations, and not for a piece that is back', async () => {
      server.anna = {
        'fugue-bach': piece('fugue-bach'),
        'waltz-chopin': piece('waltz-chopin'),
      }
      localStorage.setItem(
        'mirubato:repertoire:dissociatedPieces',
        JSON.stringify(['fugue-bach', 'waltz-chopin'])
      )
      await signIn('anna')
      expect(onServer('anna')).toEqual(['waltz-chopin'])
      expect(repertoireApi.dissociate).toHaveBeenCalledTimes(1)
    })

    it('does not lose one that is changed before signing in', async () => {
      await store().loadRepertoire()
      await store().updateRepertoireNotes('waltz-chopin', 'Slower')
      await signIn('anna')
      expect(server.anna['waltz-chopin'].personalNotes).toBe('Slower')
    })
  })
})
