import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decideSync, type StoredSyncRecord } from '@mirubato/utils'
import type { LogbookEntry } from '../../api/logbook'
import type { SyncChanges, SyncResult } from '../../api/sync'

vi.mock('../../api/sync', () => ({
  syncApi: { pull: vi.fn(), push: vi.fn() },
}))
const { socket } = vi.hoisted(() => ({
  socket: {
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(),
    connect: vi.fn(async () => true),
    disconnect: vi.fn(),
    resetOfflineQueue: vi.fn(),
  },
}))
vi.mock('../../services/webSocketSync', () => ({
  getWebSocketSync: () => socket,
}))

import {
  showChangesOfOtherTab,
  useLogbookStore,
} from '../../stores/logbookStore'
import { syncApi } from '../../api/sync'

const ENTRIES_KEY = 'mirubato:logbook:entries'
const GOALS_KEY = 'mirubato:logbook:goals'
const DELETIONS_KEY = 'mirubato:logbook:deletions'
const T0 = '2026-01-01T10:00:00.000Z'
const T1 = '2026-01-01T11:00:00.000Z'
const T2 = '2026-01-01T12:00:00.000Z'

const entry = (id: string, updatedAt = T0, notes = 'first'): LogbookEntry => ({
  id,
  timestamp: T0,
  duration: 30,
  type: 'practice',
  instrument: 'piano',
  pieces: [],
  techniques: [],
  goalIds: [],
  tags: [],
  notes,
  mood: null,
  metadata: { source: 'manual' },
  createdAt: T0,
  updatedAt,
})

/** The server of one account, with the same rules as the real one. */
class Server {
  records = new Map<string, StoredSyncRecord>()
  refuses = new Set<string>()

  save(id: string, data: Record<string, unknown>) {
    const decision = decideSync(this.records.get(id) ?? null, data)
    if (decision.action === 'write') {
      this.records.set(id, { data: decision.data, deletedAt: null })
    } else if (decision.action === 'delete') {
      const { data: stored } = this.records.get(id)!
      this.records.set(id, { data: stored, deletedAt: decision.deletedAt })
    }
    return decision.action
  }

  push({ changes }: SyncChanges): SyncResult {
    if (changes.entries.some(({ id }) => this.refuses.has(id))) {
      throw Object.assign(new Error('Bad request'), {
        response: { status: 400 },
      })
    }
    const rejected: SyncResult['rejected'] = []
    for (const record of changes.entries) {
      const reason = this.save(record.id, { ...record })
      if (reason === 'stale' || reason === 'deleted') {
        rejected.push({
          entityId: record.id,
          entityType: 'logbook_entry',
          reason,
        })
      }
    }
    return { success: true, syncToken: '', conflicts: [], rejected }
  }

  entries() {
    return [...this.records.values()]
      .filter(record => !record.deletedAt)
      .map(record => record.data as unknown as LogbookEntry)
  }
}

describe('logbook sync', () => {
  let disk: Record<string, string>
  let server: Server
  const pull = vi.mocked(syncApi.pull)
  const push = vi.mocked(syncApi.push)
  const store = () => useLogbookStore.getState()
  const ids = () => [...store().entriesMap.keys()].sort()
  const onDisk = () =>
    (JSON.parse(disk[ENTRIES_KEY] ?? '[]') as LogbookEntry[])
      .map(({ id }) => id)
      .sort()
  const sent = () => push.mock.calls.map(([{ changes }]) => changes.entries)

  /** Opens the app anew: only what is on disk is left. */
  const reopen = () =>
    useLogbookStore.setState({
      entriesMap: new Map(),
      entries: [],
      goalsMap: new Map(),
      goals: [],
      isRealtimeSyncEnabled: false,
    })
  const signIn = (userId: string, account = server) => {
    server = account
    disk['auth-token'] = 'token'
    disk['mirubato:user'] = JSON.stringify({ id: userId })
    store().setLocalMode(false)
    return store().syncWithServer()
  }
  const signOut = () => {
    delete disk['auth-token']
    delete disk['mirubato:user']
    store().setLocalMode(true)
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    disk = {}
    vi.mocked(localStorage.getItem).mockImplementation(key => disk[key] ?? null)
    vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
      disk[key] = value
    })
    vi.mocked(localStorage.removeItem).mockImplementation(key => {
      delete disk[key]
    })
    server = new Server()
    pull.mockReset().mockImplementation(async () => ({
      entries: structuredClone(server.entries()),
      goals: [],
      syncToken: '',
      timestamp: '',
      lastSeq: 7,
    }))
    push
      .mockReset()
      .mockImplementation(async changes =>
        server.push(structuredClone(changes))
      )
    reopen()
    store().setLocalMode(true)
  })

  it('fetches before it sends', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1', T1, 'old'), entry('mine')])
    server.save('e1', { ...entry('e1', T2, 'newer') })
    await signIn('anna')

    expect(store().entriesMap.get('e1')?.notes).toBe('newer')
    expect(sent()).toEqual([[expect.objectContaining({ id: 'mine' })]])
    expect(pull.mock.invocationCallOrder[0]).toBeLessThan(
      push.mock.invocationCallOrder[0]
    )
    expect(disk['mirubato:lastSeq']).toBe('7')
  })

  it('sends nothing when nothing changed, also after opening the app again', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
    await signIn('anna')
    push.mockClear()

    await store().pushLocalEntriesToServer()
    reopen()
    await store().syncWithServer()
    expect(push).not.toHaveBeenCalled()
    expect(onDisk()).toEqual(['e1', 'e2'])
  })

  it('sends only the entry that changed', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
    await signIn('anna')
    push.mockClear()
    await store().updateEntry('e2', { notes: 'edited' })
    await store().pushLocalEntriesToServer()

    expect(sent()).toEqual([
      [expect.objectContaining({ id: 'e2', notes: 'edited' })],
    ])
  })

  it('sends an edit later that could not be sent', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    await signIn('anna')
    push.mockRejectedValueOnce(new Error('Network Error'))
    await store().updateEntry('e1', { notes: 'offline' })
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
    reopen()

    await store().syncWithServer()
    expect(server.entries()[0].notes).toBe('offline')
  })

  it('removes an entry that another device deleted, and does not restore it', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
    await signIn('anna')
    server.save('e1', { deletedAt: T1 })
    await store().syncWithServer()

    expect(ids()).toEqual(['e2'])
    expect(onDisk()).toEqual(['e2'])
    expect(server.entries().map(({ id }) => id)).toEqual(['e2'])
  })

  it('sends entries again that the server lost', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    await signIn('anna')
    server.records.clear()
    await store().syncWithServer()

    expect(server.entries()).toHaveLength(1)
  })

  it('keeps a deletion until the server has it', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    await signIn('anna')
    push.mockRejectedValueOnce(new Error('Network Error'))
    await store().deleteEntry('e1')
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))

    // Neither the server's copy nor a bulk sync brings it back
    store().mergeEntriesFromSync([entry('e1')])
    expect(ids()).toEqual([])
    await store().syncWithServer()
    expect(ids()).toEqual([])
    expect(server.entries()).toEqual([])
    expect(disk[DELETIONS_KEY]).toBeUndefined()
  })

  it('sends a deletion once, with the time at which it happened', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    await signIn('anna')
    push.mockClear()
    await store().deleteEntry('e1')
    await store().pushLocalEntriesToServer()
    // Another device edits it afterwards, which restores it
    server.save('e1', {
      ...entry('e1', new Date(Date.now() + 1000).toISOString(), 'restored'),
    })
    await store().syncWithServer()

    expect(push).toHaveBeenCalledTimes(1)
    expect(store().entriesMap.get('e1')?.notes).toBe('restored')
  })

  it('brings back an entry that was edited well after its deletion', async () => {
    disk[DELETIONS_KEY] = JSON.stringify({ e1: T0 })
    server.save('e1', { ...entry('e1', T2, 'newer') })
    await signIn('anna')

    expect(store().entriesMap.get('e1')?.notes).toBe('newer')
    expect(disk[DELETIONS_KEY]).toBeUndefined()
  })

  it('takes over the newer copy although this clock runs ahead', async () => {
    const ahead = new Date(Date.now() + 3_600_000).toISOString()
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1', ahead, 'mine')])
    await signIn('anna')
    server.save('e1', {
      ...entry('e1', new Date(Date.now() + 1000).toISOString(), 'theirs'),
    })
    await store().syncWithServer()

    expect(store().entriesMap.get('e1')?.notes).toBe('theirs')
  })

  it('fetches the newer copy when a change turns out to be old', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    await signIn('anna')
    const later = new Date(Date.now() + 30_000).toISOString()
    server.save('e1', { ...entry('e1', later, 'theirs') })
    await store().updateEntry('e1', { notes: 'mine' })
    await store().pushLocalEntriesToServer()

    expect(store().entriesMap.get('e1')?.notes).toBe('theirs')
  })

  it('still sends the others when the server refuses one entry', async () => {
    disk[ENTRIES_KEY] = JSON.stringify(
      ['a', 'b', 'bad', 'c', 'd'].map(id => entry(id))
    )
    server.refuses.add('bad')
    expect(await signIn('anna')).toEqual({ pushed: 4, failed: 1 })

    expect(server.entries()).toHaveLength(4)
    expect(ids()).toContain('bad')
  })

  it('reads deletions that an earlier version stored', async () => {
    server.save('e1', { ...entry('e1') })
    disk['mirubato:logbook:deletedEntries'] = JSON.stringify(['e1'])
    await signIn('anna')

    expect(ids()).toEqual([])
    expect(server.entries()).toEqual([])
    expect(disk['mirubato:logbook:deletedEntries']).toBeUndefined()
  })

  it('sends an edit and a deletion made while a sync was running', async () => {
    disk[ENTRIES_KEY] = JSON.stringify(['e1', 'e2', 'e3'].map(id => entry(id)))
    await signIn('anna')
    let answer = () => {}
    push.mockImplementationOnce(async changes => {
      const result = server.push(structuredClone(changes))
      await new Promise<void>(resolve => (answer = resolve))
      return result
    })
    push.mockClear()
    await store().updateEntry('e1', { notes: 'one' })
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    await store().updateEntry('e1', { notes: 'two' })
    await store().deleteEntry('e2')
    answer()
    await store().pushLocalEntriesToServer()

    expect(
      server
        .entries()
        .map(({ id, notes }) => `${id} ${notes}`)
        .sort()
    ).toEqual(['e1 two', 'e3 first'])
    expect(onDisk()).toEqual(['e1', 'e3'])
  })

  it('keeps an edit made while the server answers that the entry was deleted', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    await signIn('anna')
    server.save('e1', { deletedAt: new Date(Date.now() + 500).toISOString() })
    push.mockImplementationOnce(async changes => {
      const result = server.push(structuredClone(changes))
      server.records.clear() // so that the next edit is accepted
      void store().updateEntry('e1', { notes: 'two' })
      return result
    })
    await store().updateEntry('e1', { notes: 'one' })
    await store().pushLocalEntriesToServer()
    await store().pushLocalEntriesToServer()

    expect(store().entriesMap.get('e1')?.notes).toBe('two')
    expect(server.entries().map(({ notes }) => notes)).toEqual(['two'])
  })

  it('keeps an entry that the server refuses, and tries it again', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('bad')])
    disk[DELETIONS_KEY] = JSON.stringify({ gone: T1 })
    server.save('gone', { ...entry('gone') })
    server.refuses = new Set(['bad', 'gone'])
    await signIn('anna')
    server.refuses.clear()
    await store().pushLocalEntriesToServer()

    expect(server.entries().map(({ id }) => id)).toEqual(['bad'])
  })

  it('sends again what the server said it did not save', async () => {
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
    push.mockResolvedValueOnce({ success: false, syncToken: '', conflicts: [] })
    await expect(signIn('anna')).rejects.toThrow()
    await store().pushLocalEntriesToServer()

    expect(server.entries()).toHaveLength(1)
  })

  it('sends goals once, also next to a refused entry', async () => {
    const goal = { id: 'g1', title: 'Scales', createdAt: T0, updatedAt: T0 }
    disk[GOALS_KEY] = JSON.stringify([goal])
    disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('bad')])
    await store().loadGoals()
    server.refuses.add('bad')
    await signIn('anna')
    const goals = () =>
      push.mock.calls.flatMap(([{ changes }], index) =>
        push.mock.settledResults[index].type === 'fulfilled'
          ? changes.goals
          : []
      )
    expect(goals()).toEqual([goal])

    await store().pushLocalEntriesToServer()
    expect(goals()).toEqual([goal])
  })

  it('lets the server decide between a deletion and an edit made just after it', async () => {
    const now = Date.now()
    const at = (ms: number) => new Date(now + ms).toISOString()
    disk[DELETIONS_KEY] = JSON.stringify({ e1: at(-40_000) })
    server.save('e1', { ...entry('e1', at(-10_000)) })
    await signIn('anna')

    expect(server.entries()).toEqual([])
    expect(ids()).toEqual([])
  })

  describe('when a deletion arrives over the live connection', () => {
    it('does not bring the entry back from a fetch that began before', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
      await signIn('anna')
      pull.mockImplementationOnce(async () => {
        const entries = structuredClone(server.entries())
        server.save('e1', { deletedAt: T1 })
        store().removeEntryFromSync('e1')
        return { entries, goals: [], syncToken: '', timestamp: '' }
      })
      await store().syncWithServer()

      expect(onDisk()).toEqual(['e2'])
    })

    it('asks the server again about an edit that was just being sent', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      push.mockImplementationOnce(async changes => {
        const result = server.push(structuredClone(changes))
        server.save('e1', { deletedAt: new Date().toISOString() })
        store().removeEntryFromSync('e1')
        return result
      })
      await store().updateEntry('e1', { notes: 'edited' })
      await store().pushLocalEntriesToServer()
      await store().pushLocalEntriesToServer()

      expect(server.entries()).toEqual([])
      expect(onDisk()).toEqual([])
    })

    it('removes the entry, also after opening the app again', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      store().removeEntryFromSync('e1')

      expect(ids()).toEqual([])
      expect(onDisk()).toEqual([])
    })

    it('removes an entry that itself arrived that way', async () => {
      await signIn('anna')
      store().addEntryFromSync(entry('e1', '2026-01-01T10:00:00Z'))
      store().removeEntryFromSync('e1')

      expect(onDisk()).toEqual([])
    })

    it('keeps a later edit that was not sent yet', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      push.mockRejectedValueOnce(new Error('Network Error'))
      await store().updateEntry('e1', { notes: 'later' })
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
      server.save('e1', { deletedAt: T1 })
      store().removeEntryFromSync('e1')
      await store().pushLocalEntriesToServer()

      expect(server.entries().map(({ notes }) => notes)).toEqual(['later'])
      expect(onDisk()).toEqual(['e1'])
    })

    it('gives up an earlier edit that was not sent yet', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      push.mockRejectedValueOnce(new Error('Network Error'))
      await store().updateEntry('e1', { notes: 'earlier' })
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
      server.save('e1', {
        deletedAt: new Date(Date.now() + 1000).toISOString(),
      })
      store().removeEntryFromSync('e1')
      await store().pushLocalEntriesToServer()

      expect(server.entries()).toEqual([])
      expect(onDisk()).toEqual([])
    })
  })

  describe('when the storage is full or damaged', () => {
    it('still sends the entries', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('mine')])
      server.save('theirs', { ...entry('theirs') })
      vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
        if (key.startsWith('mirubato:logbook')) throw new Error('Quota')
        disk[key] = value
      })
      await signIn('anna')

      expect(server.entries()).toHaveLength(2)
      expect(onDisk()).toEqual(['mine'])
    })

    it('does not show an entry that could not be stored', async () => {
      vi.mocked(localStorage.setItem).mockImplementation(() => {
        throw new Error('Quota')
      })
      await expect(store().createEntry(entry('ignored'))).rejects.toThrow()
      expect(ids()).toEqual([])
    })

    it('syncs the entries although the goals cannot be read', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      disk[GOALS_KEY] = '{damaged'
      await signIn('anna')

      expect(server.entries()).toHaveLength(1)
    })
  })

  describe('when a stored entry is damaged', () => {
    const damaged = { ...entry('odd'), pieces: { title: 'Nocturne' } }

    it('keeps the others when something is saved', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), damaged, entry('e2')])
      await store().loadEntries()
      await store().createEntry(entry('ignored'))

      expect(onDisk()).toHaveLength(4)
    })

    it('goes on with what is in memory when nothing can be read', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
      await store().loadEntries()
      disk[ENTRIES_KEY] = disk[ENTRIES_KEY].slice(0, -5)
      await store().createEntry(entry('ignored'))

      expect(onDisk()).toHaveLength(3)
    })

    it('puts what cannot be read aside before writing over it', async () => {
      disk[ENTRIES_KEY] = '[{"id":"e1"'
      await store().createEntry(entry('ignored'))

      expect(disk['mirubato:logbook:damaged']).toBe('[{"id":"e1"')
    })

    it('leaves out records without an id when importing', async () => {
      await store().importEntries([
        entry('e1'),
        { notes: 'no id' } as unknown as LogbookEntry,
      ])
      expect(onDisk()).toEqual(['e1'])
    })
  })

  describe('importing an export file', () => {
    it('does not undo what happened since, when signing in later', async () => {
      server.save('e1', { ...entry('e1', T2, 'newer') })
      server.save('e2', { ...entry('e2') })
      server.save('e2', { deletedAt: T1 })
      await store().importEntries([entry('e1'), entry('e2'), entry('e3')])
      await signIn('anna')

      expect(ids()).toEqual(['e1', 'e3'])
      expect(store().entriesMap.get('e1')?.notes).toBe('newer')
      expect(server.entries()).toHaveLength(2)
    })

    it('fetches first when signed in', async () => {
      disk[ENTRIES_KEY] = '[]'
      await signIn('anna')
      server.save('e1', { ...entry('e1', T2, 'newer') })
      await store().importEntries([entry('e1')])
      await store().syncWithServer()

      expect(server.entries()[0].notes).toBe('newer')
      expect(store().entriesMap.get('e1')?.notes).toBe('newer')
    })

    it('does not undo a newer edit when it could not fetch first', async () => {
      disk[ENTRIES_KEY] = '[]'
      await signIn('anna')
      server.save('e1', { ...entry('e1', T2, 'newer') })
      pull.mockRejectedValueOnce(new Error('Network Error'))
      await store().importEntries([entry('e1')])
      await store().syncWithServer()

      expect(server.entries()[0].notes).toBe('newer')
    })

    it.each(['signed in', 'signed out'])(
      'brings back an entry that was deleted here, %s',
      async state => {
        disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
        await signIn('anna')
        if (state === 'signed out') signOut()
        await store().deleteEntry('e1')
        await new Promise(resolve => setTimeout(resolve, 5))
        await store().importEntries([entry('e1')])
        await signIn('anna')

        expect(server.entries()).toHaveLength(1)
        expect(onDisk()).toEqual(['e1'])
        expect(disk[DELETIONS_KEY]).toBeUndefined()
      }
    )
  })

  describe('with two tabs', () => {
    /** Does something as another tab, then returns to this one's memory. */
    const inOtherTab = async (act: () => Promise<unknown>) => {
      const { entriesMap, entries, goalsMap, goals } = store()
      reopen()
      await act()
      await store()
        .pushLocalEntriesToServer()
        .catch(() => {})
      useLogbookStore.setState({ entriesMap, entries, goalsMap, goals })
    }

    beforeEach(async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
      await signIn('anna')
      await store().loadEntries()
    })

    it('does not cancel a deletion that the other tab could not send', async () => {
      push.mockRejectedValue(new Error('Network Error'))
      await inOtherTab(() => store().deleteEntry('e1'))
      push.mockImplementation(async changes => server.push(changes))
      expect(ids()).toEqual(['e1', 'e2'])
      await store().createEntry(entry('ignored'))
      await store().syncWithServer()

      expect(ids()).not.toContain('e1')
      expect(server.entries().map(({ id }) => id)).not.toContain('e1')
    })

    it('does not overwrite an edit of the other tab', async () => {
      push.mockRejectedValue(new Error('Network Error'))
      await inOtherTab(() => store().updateEntry('e1', { notes: 'other tab' }))
      push.mockImplementation(async changes => server.push(changes))
      await store().updateEntry('e2', { notes: 'this tab' })
      await store().pushLocalEntriesToServer()

      expect(
        server
          .entries()
          .map(({ notes }) => notes)
          .sort()
      ).toEqual(['other tab', 'this tab'])
    })

    it('shows what the other tab stored', async () => {
      await inOtherTab(() => store().updateEntry('e1', { notes: 'other tab' }))
      showChangesOfOtherTab({ key: ENTRIES_KEY })

      expect(store().entriesMap.get('e1')?.notes).toBe('other tab')
    })

    it('does not send the account of before to the one that signed in there', async () => {
      const goal = { id: 'g1', title: 'Scales', createdAt: T0, updatedAt: T0 }
      disk[GOALS_KEY] = JSON.stringify([goal])
      signOut()
      await store().loadGoals()
      await signIn('anna')
      push.mockClear()
      await inOtherTab(() => signIn('ben', new Server()))
      await store().pushLocalEntriesToServer()
      await store().syncWithServer()
      showChangesOfOtherTab({ key: ENTRIES_KEY })

      expect(server.records.size).toBe(0)
      expect(push).not.toHaveBeenCalled()
      expect(ids()).toEqual([])
    })
  })

  describe('on this device', () => {
    it('keeps the stored logbook when an entry is added before it is loaded', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
      await store().createEntry(entry('ignored'))

      expect(onDisk()).toHaveLength(3)
    })

    it('keeps an entry that is added right after an edit', async () => {
      vi.useFakeTimers()
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await store().loadEntries()
      await store().updateEntry('e1', { notes: 'edited' })
      await store().createEntry(entry('ignored'))
      vi.advanceTimersByTime(1000)
      vi.useRealTimers()

      expect(onDisk()).toHaveLength(2)
    })
  })

  describe('with two accounts', () => {
    it("does not send one account's entries to the other", async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('of-anna')])
      disk[GOALS_KEY] = JSON.stringify([
        { id: 'g1', title: 'Scales', createdAt: T0, updatedAt: T0 },
      ])
      await store().loadGoals()
      await signIn('anna')
      const annasServer = server
      signOut()
      await store().createEntry(entry('ignored'))
      const [signedOut] = ids().filter(id => id !== 'of-anna')
      await signIn('ben', new Server())

      expect(ids()).toEqual([signedOut])
      expect(store().goals).toEqual([])
      expect(disk[GOALS_KEY]).toBe('[]')
      expect(server.entries().map(({ id }) => id)).toEqual([signedOut])

      signOut()
      await signIn('anna', annasServer)
      expect(ids()).toEqual(['of-anna'])
    })

    it('switches before the first change is sent, also without a full sync', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      push.mockRejectedValueOnce(new Error('Network Error'))
      await store().updateEntry('e1', { notes: 'of anna' })
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
      signOut()

      server = new Server()
      disk['auth-token'] = 'token'
      disk['mirubato:user'] = JSON.stringify({ id: 'ben' })
      store().setLocalMode(false)
      await store().pushLocalEntriesToServer()
      expect(server.records.size).toBe(0)
    })

    it('stops a sync when another account signs in during it', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      await store().updateEntry('e1', { notes: 'of anna' })
      await store().pushLocalEntriesToServer()
      push.mockClear()
      delete disk['mirubato:lastSeq']
      pull.mockImplementationOnce(async () => {
        disk['mirubato:user'] = JSON.stringify({ id: 'ben' })
        return {
          entries: [],
          goals: [],
          syncToken: '',
          timestamp: '',
          lastSeq: 9,
        }
      })

      await expect(store().syncWithServer()).rejects.toThrow()
      expect(push).not.toHaveBeenCalled()
      expect(disk['mirubato:lastSeq']).toBeUndefined()
      expect(onDisk()).toEqual(['e1'])
    })

    it('does not use the live connection of the account before', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      await store().enableRealtimeSync()
      const [, receive] = socket.on.mock.calls.find(
        ([type]) => type === 'ENTRY_UPDATED'
      ) as [string, (event: unknown) => void]
      receive({ entry: entry('e2') })
      expect(onDisk()).toEqual(['e1', 'e2'])

      disk['mirubato:user'] = JSON.stringify({ id: 'ben' })
      receive({ entry: entry('e3') })
      expect(onDisk()).toEqual(['e1', 'e2'])
      socket.send.mockClear()
      await store().createEntry(entry('ignored'))
      expect(socket.send).not.toHaveBeenCalled()

      await signIn('ben', new Server())
      expect(socket.resetOfflineQueue).toHaveBeenCalled()
      expect(store().isRealtimeSyncEnabled).toBe(false)
    })

    it('finishes a switch that was interrupted', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      await signIn('anna')
      const annasServer = server
      push.mockRejectedValue(new Error('Network Error'))
      await store().updateEntry('e1', { notes: 'of anna' })
      await store()
        .pushLocalEntriesToServer()
        .catch(() => {})
      push.mockImplementation(async changes => server.push(changes))
      const write = vi.mocked(localStorage.setItem).getMockImplementation()!
      vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
        if (key === GOALS_KEY) throw new Error('Quota')
        write(key, value)
      })
      await expect(signIn('ben', new Server())).rejects.toThrow()
      vi.mocked(localStorage.setItem).mockImplementation(write)
      await signIn('ben', server)
      expect(server.records.size).toBe(0)

      await signIn('anna', annasServer)
      expect(annasServer.entries()[0].notes).toBe('of anna')
    })

    it('does not go on for an account that signs in after the sync began', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
      await signIn('anna')
      server = new Server()
      const sync = store().syncWithServer()
      // Between the check of the account and the first request
      const write = vi.mocked(localStorage.setItem).getMockImplementation()!
      vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
        write(key, value)
        disk['mirubato:user'] = JSON.stringify({ id: 'ben' })
      })

      await expect(sync).rejects.toThrow()
      expect(server.records.size).toBe(0)
    })

    it('trusts the token about which account it is', async () => {
      const token = (sub: string) => `x.${btoa(JSON.stringify({ sub }))}.x`
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
      disk['auth-token'] = token('anna')
      disk['mirubato:user'] = JSON.stringify({ id: 'anna' })
      store().setLocalMode(false)
      await store().syncWithServer()
      server = new Server()
      disk['auth-token'] = token('ben')
      await store().updateEntry('e1', { notes: 'of anna' })
      await store().pushLocalEntriesToServer()

      expect(server.records.size).toBe(0)
    })

    it('keeps an entry apart that was made during a sync that failed', async () => {
      disk[ENTRIES_KEY] = '[]'
      await signIn('anna')
      let fail = () => {}
      pull.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = () => reject(new Error('Network Error'))
          })
      )
      const sync = store().syncWithServer()
      await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(2))
      await store().createEntry(entry('ignored'))
      signOut()
      fail()
      await expect(sync).rejects.toThrow()

      await signIn('ben', new Server())
      expect(server.records.size).toBe(0)
    })

    it.each(['first', 'returning'])(
      'keeps the entries of a %s account apart although its fetch failed',
      async kind => {
        disk[ENTRIES_KEY] = JSON.stringify([entry('e1')])
        if (kind === 'returning') {
          await signIn('anna')
          push.mockRejectedValue(new Error('Network Error'))
          await store().updateEntry('e1', { notes: 'of anna' })
          await store()
            .pushLocalEntriesToServer()
            .catch(() => {})
          push.mockImplementation(async changes => server.push(changes))
          signOut()
          await signIn('ben', new Server())
          signOut()
        }
        pull.mockRejectedValueOnce(new Error('Network Error'))
        await expect(signIn('anna', new Server())).rejects.toThrow()
        signOut()

        await signIn('ben', new Server())
        expect(server.records.size).toBe(0)
        signOut()
        await signIn('anna', new Server())
        expect(server.entries()).toHaveLength(1)
      }
    )

    it('sets aside what an account could not send, until it returns', async () => {
      disk[ENTRIES_KEY] = JSON.stringify([entry('e1'), entry('e2')])
      await signIn('anna')
      const annasServer = server
      push.mockRejectedValue(new Error('Network Error'))
      await store().updateEntry('e1', { notes: 'offline' })
      await store().deleteEntry('e2')
      await store()
        .pushLocalEntriesToServer()
        .catch(() => {})
      push.mockImplementation(async changes => server.push(changes))
      signOut()

      await signIn('ben', new Server())
      expect(ids()).toEqual([])
      expect(server.records.size).toBe(0)

      signOut()
      await signIn('anna', annasServer)
      expect(annasServer.entries().map(({ notes }) => notes)).toEqual([
        'offline',
      ])
    })
  })
})
