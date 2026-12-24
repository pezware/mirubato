import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decideSync, type StoredSyncRecord } from '@mirubato/utils'
import type { LogbookEntry } from '../../api/logbook'
import type { SyncChanges, SyncResult } from '../../api/sync'

vi.mock('../../api/sync', () => ({
  syncApi: { pull: vi.fn(), push: vi.fn() },
}))
vi.mock('../../services/webSocketSync', () => ({
  getWebSocketSync: vi.fn(() => ({ send: vi.fn() })),
}))

import { useLogbookStore } from '../../stores/logbookStore'
import { syncApi } from '../../api/sync'

const ENTRIES_KEY = 'mirubato:logbook:entries'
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
    expect(disk['mirubato:logbook:deletedEntries']).toBeUndefined()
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
    disk['mirubato:logbook:deletedEntries'] = JSON.stringify({ e1: T0 })
    server.save('e1', { ...entry('e1', T2, 'newer') })
    await signIn('anna')

    expect(store().entriesMap.get('e1')?.notes).toBe('newer')
    expect(disk['mirubato:logbook:deletedEntries']).toBeUndefined()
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
      await signIn('anna')
      const annasServer = server
      signOut()
      await store().createEntry(entry('ignored'))
      const [signedOut] = ids().filter(id => id !== 'of-anna')
      await signIn('ben', new Server())

      expect(ids()).toEqual([signedOut])
      expect(server.entries().map(({ id }) => id)).toEqual([signedOut])

      signOut()
      await signIn('anna', annasServer)
      expect(ids()).toEqual(['of-anna'])
    })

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
