import { AxiosError, type AxiosResponse } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogbookEntry } from '../../api/logbook'
import type { PlanOccurrence, PracticePlan } from '../../api/planning'
import type { RepertoireItem } from '../../api/repertoire'
import { apiClient } from '../../api/client'
import { useAuthStore } from '../../stores/authStore'
import { useLogbookStore } from '../../stores/logbookStore'
import { usePlanningStore } from '../../stores/planningStore'
import { useRepertoireStore } from '../../stores/repertoireStore'
import { buildCreatePlanDraft } from '../../tests/builders/planning.builders'
import {
  collectData,
  importData,
  parseExport,
  type DataExport,
} from '../dataTransfer'

vi.mock('../../api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

type Stored = { id: string; updatedAt?: string; deletedAt?: string | null }
interface Account {
  entries: Record<string, LogbookEntry>
  plans: Record<string, PracticePlan>
  occurrences: Record<string, PlanOccurrence>
  pieces: Record<string, RepertoireItem>
  goals: Array<{ id: string; title: string }>
}

/** What the server has stored, by account. */
let server: Record<string, Account>
let isReachable: boolean
let refusedId: string | null

const refuse = (ids: string[]) => {
  if (refusedId === null || !ids.includes(refusedId)) return
  throw new AxiosError('Bad request', undefined, undefined, undefined, {
    status: 400,
  } as AxiosResponse)
}

const account = () => {
  if (!isReachable) throw new Error('Network Error')
  const { id } = JSON.parse(localStorage.getItem('mirubato:user')!)
  return (server[id] ??= {
    entries: {},
    plans: {},
    occurrences: {},
    pieces: {},
    goals: [],
  })
}

/** Keeps the later edit, also if that is a deletion, as the server does. */
const save = <T extends Stored>(records: Record<string, T>, sent: T[] = []) =>
  sent
    .filter(record => {
      const stored = records[record.id]
      const isStale =
        stored?.updatedAt && stored.updatedAt > (record.updatedAt ?? '')
      if (!isStale) records[record.id] = record
      return isStale
    })
    .map(({ id }) => ({ entityId: id, entityType: 'x', reason: 'stale' }))

const present = <T extends Stored>(records: Record<string, T>) =>
  Object.values(records).filter(({ deletedAt }) => !deletedAt)

const post = async (url: string, body: unknown) => {
  const { entries, plans, occurrences, pieces, goals } = account()
  if (url === '/api/goals') {
    const { title } = body as { title: string }
    refuse([title])
    goals.push({ id: `server-${title}`, title })
    return { data: goals.at(-1) }
  }
  if (url === '/api/repertoire') {
    const piece = body as RepertoireItem
    refuse([piece.scoreId])
    pieces[piece.scoreId] = { ...piece, id: piece.scoreId, updatedAt: 1 }
    return { data: { item: pieces[piece.scoreId] } }
  }
  if (url === '/api/sync/pull') {
    return {
      data: {
        entries: present(entries).map(entry => ({
          ...entry,
          user_id: 'anna',
        })),
        goals: [],
        practicePlans: present(plans),
        planOccurrences: present(occurrences),
        planTemplates: [
          { id: 'mine', authorId: 'anna' },
          { id: 'other', authorId: 'ben' },
        ],
      },
    }
  }
  const { changes } = body as {
    changes: {
      entries?: LogbookEntry[]
      practicePlans?: PracticePlan[]
      planOccurrences?: PlanOccurrence[]
    }
  }
  refuse((changes.entries ?? []).map(({ id }) => id))
  refuse((changes.practicePlans ?? []).map(({ title }) => title))
  const rejected = [
    ...save(entries, changes.entries),
    ...save(plans, changes.practicePlans),
    ...save(occurrences, changes.planOccurrences),
  ]
  return { data: { success: true, rejected } }
}

const disk = new Map<string, string>()
const wait = () => new Promise(resolve => setTimeout(resolve, 0))

const signIn = async (id: string) => {
  localStorage.setItem('auth-token', `of-${id}`)
  localStorage.setItem('mirubato:user', JSON.stringify({ id }))
  useAuthStore.setState({ isAuthenticated: true, user: { id } as never })
  useLogbookStore.getState().setLocalMode(false)
  usePlanningStore.getState().setLocalMode(false)
  await useLogbookStore
    .getState()
    .syncWithServer()
    .catch(() => {})
}

/** Opens the app without anything in memory. */
const reload = () => {
  useAuthStore.setState({ isAuthenticated: false, user: null })
  useLogbookStore.setState({
    entriesMap: new Map(),
    entries: [],
    goalsMap: new Map(),
    goals: [],
    isLocalMode: true,
    error: null,
  })
  useRepertoireStore.setState({
    repertoire: new Map(),
    goals: new Map(),
    isLocalMode: true,
  })
  usePlanningStore.setState({
    plansMap: new Map(),
    occurrencesMap: new Map(),
    plans: [],
    occurrences: [],
    templates: [],
    hasLoaded: false,
    isLocalMode: true,
    error: null,
  })
}
const useNewDevice = () => {
  disk.clear()
  reload()
}

const entry = (id: string, details: Partial<LogbookEntry> = {}) =>
  ({
    id,
    timestamp: '2026-01-01T10:00:00.000Z',
    duration: 30,
    type: 'practice',
    pieces: [],
    techniques: [],
    goalIds: [],
    tags: [],
    notes: null,
    mood: null,
    metadata: { source: 'manual' },
    createdAt: '2026-01-01T10:00:00.000Z',
    updatedAt: '2026-01-01T10:00:00.000Z',
    ...details,
  }) as LogbookEntry

const goal = { id: 'goal-1', title: 'Scales', updatedAt: '2026-01-01' }
const preset = (details = {}) => ({
  id: 'preset-1',
  name: 'Waltz',
  bpm: 90,
  beatsPerMeasure: 3,
  beatValue: 4,
  volume: 50,
  selectedPattern: 'default',
  createdAt: '2026-01-01T10:00:00.000Z',
  lastModified: '2026-01-01T10:00:00.000Z',
  ...details,
})
const put = (key: string, value: unknown) =>
  localStorage.setItem(key, JSON.stringify(value))

/** Something of each kind, made while signed out. */
const fill = async () => {
  put('mirubato:logbook:entries', [entry('entry-1')])
  put('mirubato:logbook:goals', [goal])
  put('mirubato:logbook:scoreMetadata', { waltz: { title: 'Waltz' } })
  put('mirubato:repertoire:goals', [{ ...goal, id: 'piece-goal' }])
  put('mirubato:repertoire:scoreMetadata', [
    { id: 'waltz-chopin', title: 'Waltz', composer: 'Chopin' },
  ])
  put('mirubato:custom-techniques', ['trill'])
  put('mirubato:user-preferences', { customInstruments: ['Oud'] })
  put('mirubato-metronome-settings', { bpm: 77 })
  put('mirubato-metronome-presets', { 'preset-1': preset() })
  put('autoLoggingConfig', { enabled: false })
  await useRepertoireStore
    .getState()
    .addToRepertoire('waltz-chopin', 'learning')
  await useRepertoireStore
    .getState()
    .updateRepertoireNotes('waltz-chopin', 'Slower')
  await usePlanningStore
    .getState()
    .createPlan(buildCreatePlanDraft({ title: 'Morning' }))
}

const throughFile = (data: DataExport) => parseExport(JSON.stringify(data))
/** Everything in it except when and how it was made. */
const contents = ({ exportDate: _, dataSource: __, ...rest }: DataExport) =>
  JSON.parse(JSON.stringify(rest))

const plans = () => usePlanningStore.getState()
const pieces = () => useRepertoireStore.getState()

describe('all data in a file', () => {
  beforeEach(() => {
    vi.mocked(localStorage.getItem).mockImplementation(
      key => disk.get(key) ?? null
    )
    vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
      disk.set(key, value)
    })
    vi.mocked(localStorage.removeItem).mockImplementation(key => {
      disk.delete(key)
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    server = {}
    isReachable = true
    refusedId = null
    vi.mocked(apiClient.post).mockImplementation(post as never)
    vi.mocked(apiClient.get).mockImplementation((async (url: string) =>
      url === '/api/repertoire'
        ? { data: { items: Object.values(account().pieces) } }
        : { data: { goals: [...account().goals] } }) as never)
    useNewDevice()
  })

  it('comes back whole on another device without an account', async () => {
    await fill()
    const exported = await collectData()
    expect(exported).toMatchObject({
      dataSource: 'local',
      logbook: [{ id: 'entry-1' }],
      repertoire: [{ scoreId: 'waltz-chopin', personalNotes: 'Slower' }],
      practicePlans: [{ title: 'Morning' }],
      planOccurrences: [{ status: 'scheduled' }],
    })

    useNewDevice()
    expect(await importData(throughFile(exported))).toBeNull()
    reload()
    const again = await collectData()
    expect({ ...contents(again), preferences: null }).toEqual({
      ...contents(exported),
      preferences: null,
    })
  })

  it('reaches the account, and stays there', async () => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    await signIn('anna')
    expect(await importData(exported)).toBe(true)

    const { entries, plans: savedPlans, occurrences, pieces } = server.anna
    expect(Object.keys(entries)).toEqual(['entry-1'])
    expect(Object.values(savedPlans).map(({ title }) => title)).toEqual([
      'Morning',
    ])
    expect(Object.keys(occurrences)).toHaveLength(1)
    expect(pieces['waltz-chopin']).toMatchObject({
      status: 'learning',
      personalNotes: 'Slower',
    })

    useNewDevice()
    await signIn('anna')
    const again = await collectData()
    expect(again.dataSource).toBe('synced')
    expect(again.logbook).toHaveLength(1)
    expect(again.practicePlans).toHaveLength(1)
    expect(again.repertoire).toHaveLength(1)
  })

  it('goes to the account of whoever signs in later', async () => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    await signIn('anna')
    await pieces().syncLocalData()
    reload()
    localStorage.removeItem('auth-token')
    localStorage.removeItem('mirubato:user')
    await importData(exported)
    reload()
    await signIn('ben')
    await plans().loadPlanningData()
    await pieces().loadRepertoire()
    await wait()
    await pieces().syncLocalData()
    expect(Object.keys(server.ben.entries)).toHaveLength(1)
    expect(Object.keys(server.ben.plans)).toHaveLength(1)
    expect(Object.keys(server.ben.pieces)).toHaveLength(1)
    expect(server.ben.goals).toHaveLength(1)
    expect(server.anna.goals).toEqual([])
    expect(localStorage.getItem('mirubato:unsent:piece-goals:anna')).toBeNull()
  })

  it.each([
    ['2025-06-01 22:30:00', '2025-06-01T22:30:00.000Z'],
    ['1748817000000', '2025-06-01T22:30:00.000Z'],
    ['2025-09-16T18:03:00 -05:00', '2025-09-16T23:03:00.000Z'],
  ])('reads a time of an earlier version: %s', (stored, timestamp) => {
    vi.stubEnv('TZ', 'America/New_York')
    const file = JSON.stringify({
      version: '2.0',
      exportDate: '2026-01-01',
      logbook: [
        {
          ...entry('old'),
          timestamp: stored,
          type: 'LESSON',
          mood: 'SATISFIED',
        },
      ],
    })
    expect(parseExport(file).logbook).toMatchObject([
      { timestamp, type: 'lesson', mood: 'satisfied' },
    ])
    vi.unstubAllEnvs()
  })

  it('changes nothing that is here already', async () => {
    await fill()
    const exported = throughFile(await collectData())
    put('mirubato:logbook:entries', [entry('entry-1', { notes: 'Newer' })])
    await pieces().updateRepertoireNotes('waltz-chopin', 'Newer')
    const [{ id }] = plans().plans
    const [occurrence] = plans().occurrences
    await plans().updatePlan({
      ...buildCreatePlanDraft({ title: 'Newer' }),
      planId: id,
      occurrenceId: occurrence.id,
    })
    put('mirubato-metronome-settings', { bpm: 120 })
    put('mirubato-metronome-presets', {
      'preset-1': preset({ bpm: 100, lastModified: '2025-01-01' }),
    })
    put('mirubato:logbook:scoreMetadata', { waltz: { title: 'Newer' } })
    put('mirubato:user-preferences', {
      primaryInstrument: 'cello',
      customInstruments: ['Lute'],
    })
    await importData(exported)

    const after = await collectData()
    expect(after.logbook).toMatchObject([{ notes: 'Newer' }])
    expect(after.repertoire).toMatchObject([{ personalNotes: 'Newer' }])
    expect(after.practicePlans).toMatchObject([{ title: 'Newer' }])
    expect(after.planOccurrences).toHaveLength(1)
    expect(after.metronomeSettings).toEqual({ bpm: 120 })
    expect(after.metronomePresets['preset-1'].bpm).toBe(100)
    expect(after.scoreMetadata).toEqual({ waltz: { title: 'Newer' } })
    expect(after.customInstruments).toEqual(['Lute', 'Oud'])
    expect(
      JSON.parse(localStorage.getItem('mirubato:user-preferences')!)
        .primaryInstrument
    ).toBe('cello')
  })

  it('brings back what was deleted from the account', async () => {
    await fill()
    await signIn('anna')
    const exported = throughFile(await collectData())
    const [{ id }] = plans().plans
    await plans().deletePlan(id)
    server.anna.entries['entry-1'].deletedAt = '2026-01-02'
    server.anna.entries['entry-1'].updatedAt = '2026-01-02T10:00:00.000Z'
    useNewDevice()
    await signIn('anna')
    await plans().loadPlanningData()
    expect(plans().plans).toEqual([])

    expect(await importData(exported)).toBe(true)
    expect(present(server.anna.plans)).toHaveLength(1)
    expect(present(server.anna.occurrences)).toHaveLength(1)
    expect(present(server.anna.entries)).toHaveLength(1)
  })

  it('brings back a deleted metronome preset', async () => {
    await fill()
    const exported = throughFile(await collectData())
    const deletedAt = '2026-02-01T10:00:00.000Z'
    put('mirubato-metronome-presets', {
      'preset-1': preset({ deletedAt, lastModified: deletedAt }),
    })
    await importData(exported)
    const { metronomePresets } = await collectData()
    expect(metronomePresets['preset-1'].lastModified > deletedAt).toBe(true)
  })

  it('does not put an old copy over a newer one that it cannot see', async () => {
    await fill()
    await signIn('anna')
    const exported = throughFile(await collectData())
    const [plan] = Object.values(server.anna.plans)
    Object.assign(plan, {
      title: 'Newer',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    })
    useNewDevice()
    isReachable = false
    await signIn('anna')
    expect(await importData(exported)).toBe(false)
    expect(plans().plans).toHaveLength(1)

    isReachable = true
    await plans().loadPlanningData()
    expect(server.anna.plans[plan.id].title).toBe('Newer')
  })

  it('says so if the server could not be reached, and sends it later', async () => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    isReachable = false
    await signIn('anna')
    expect(await importData(exported)).toBe(false)
    expect((await collectData()).dataSource).toBe('local')

    isReachable = true
    await useLogbookStore.getState().syncWithServer()
    await plans().loadPlanningData()
    await pieces().syncLocalData()
    expect(Object.keys(server.anna.entries)).toHaveLength(1)
    expect(Object.keys(server.anna.plans)).toHaveLength(1)
    expect(Object.keys(server.anna.pieces)).toHaveLength(1)
  })

  it('holds nothing of another account, and no account ids', async () => {
    await fill()
    await signIn('anna')
    await plans().loadPlanningData()
    useNewDevice()
    await signIn('anna')
    put('mirubato-metronome-presets', {
      mine: preset({ id: 'mine', ownerId: 'anna' }),
      deleted: preset({ id: 'deleted', deletedAt: '2026-01-01' }),
      other: preset({ id: 'other', ownerId: 'ben' }),
    })
    const { profile: _, ...exported } = await collectData()
    expect(exported.logbook).toHaveLength(1)
    expect(exported.practicePlans).toHaveLength(1)
    expect(Object.keys(exported.metronomePresets)).toEqual(['mine'])
    expect(exported.planTemplates.map(({ id }) => id)).toEqual(['mine'])
    const { planTemplates: __, ...rest } = exported
    expect(JSON.stringify(rest)).not.toContain('anna')
  })

  it.each(['entry-1', 'waltz-chopin', 'Morning'])(
    'says so if the server refuses a record: %s',
    async id => {
      await fill()
      const exported = throughFile(await collectData())
      useNewDevice()
      await signIn('anna')
      refusedId = id
      expect(await importData(exported)).toBe(false)
    }
  )

  it('keeps goals that the server does not have', async () => {
    await fill()
    await signIn('anna')
    const exported = await collectData()
    await wait()
    expect(exported.repertoireGoals).toHaveLength(1)
    expect((await collectData()).repertoireGoals).toHaveLength(1)

    useNewDevice()
    await signIn('anna')
    await importData(throughFile(exported))
    await wait()
    expect((await collectData()).repertoireGoals).toHaveLength(1)
    expect(pieces().goals.size).toBe(1)
  })

  it('keeps imported goals until the server has them', async () => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    await signIn('anna')
    refusedId = 'Scales'
    expect(await importData(exported)).toBe(false)
    await pieces().loadGoals()
    await wait()
    expect(pieces().goals.size).toBe(1)
    expect(server.anna.goals).toEqual([])

    refusedId = null
    await pieces().syncLocalData()
    expect(server.anna.goals).toMatchObject([{ title: 'Scales' }])
    await pieces().syncLocalData()
    expect(server.anna.goals).toHaveLength(1)
    await pieces().loadGoals()
    await wait()
    expect(pieces().goals.size).toBe(1)
  })

  it('gives the records to the account that imports them', async () => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    await signIn('ben')
    await importData(exported)
    expect(
      JSON.parse(localStorage.getItem('mirubato-metronome-presets')!)[
        'preset-1'
      ].ownerId
    ).toBe('ben')
    for (const kind of ['plans', 'occurrences']) {
      const [stored] = JSON.parse(
        localStorage.getItem(`mirubato:planning:${kind}`)!
      )
      expect(stored.user_id).toBe('ben')
    }
  })

  it.each([
    'mirubato:planning:plans',
    'mirubato:unsent:plans:',
    'mirubato:unsent:occurrences:',
    'mirubato:unsent:pieces:',
  ])('fails if there is no room for %s', async full => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    vi.mocked(localStorage.setItem).mockImplementation((key, value) => {
      if (key === full) throw new Error('QuotaExceededError')
      disk.set(key, value)
    })
    await expect(importData(exported)).rejects.toThrow()

    // Nothing may be stored that would never be sent
    const isNoted = localStorage.getItem('mirubato:unsent:plans:') !== null
    if (!isNoted) {
      expect(localStorage.getItem('mirubato:planning:plans')).toBeNull()
    }
  })

  it('stops if another account signs in meanwhile', async () => {
    await fill()
    const exported = throughFile(await collectData())
    useNewDevice()
    await signIn('anna')
    vi.mocked(apiClient.post).mockImplementationOnce((async () => {
      put('mirubato:user', { id: 'ben' })
      localStorage.setItem('auth-token', 'of-ben')
      throw new Error('Network Error')
    }) as never)
    await expect(importData(exported)).rejects.toThrow('Another account')
    expect(pieces().repertoire.size).toBe(0)
  })

  it.each([
    ['unreadable', 'not json'],
    ['notOurs', '{"name":"package"}'],
    ['notOurs', '[]'],
    ['notOurs', '{"version":"new","exportDate":"2026-01-01"}'],
    ['tooNew', '{"version":"3.0","exportDate":"2026-01-01"}'],
  ])('refuses a file: %s', (problem, text) => {
    expect(() => parseExport(text)).toThrow(problem)
  })

  it('takes the usable records of an older or damaged file', async () => {
    const { pieces: _, techniques: __, ...bare } = entry('bare')
    const pattern = (id: string, details = {}) => ({
      [id]: preset({ id, ...details }),
    })
    const file = parseExport(
      JSON.stringify({
        version: '2.0',
        exportDate: '2026-01-01',
        profile: { id: 'anna', email: { not: 'text' } },
        logbook: [
          null,
          { id: 3 },
          { ...entry('no time'), timestamp: 'never' },
          { ...entry('numbers'), timestamp: 1767261600000, updatedAt: 1 },
          bare,
        ],
        repertoire: [
          {
            scoreId: 'waltz-chopin',
            status: 'bogus',
            difficultyRating: 99,
            referenceLinks: 'http://a',
          },
          { status: 'planned' },
        ],
        practicePlans: [{ id: 'plan-1', title: 'No schedule' }],
        planOccurrences: [{ id: 'occurrence-1', planId: 'plan-1' }],
        metronomePresets: {
          ...pattern('own', { ownerId: 'anna' }),
          ...pattern('other', { ownerId: 'ben' }),
          ...pattern('deleted', { deletedAt: '2026-01-01' }),
          ...pattern('incomplete', { bpm: undefined }),
          ...pattern('bad pattern', { customPattern: { accent: [true] } }),
        },
        customTechniques: 'trill',
        recentScoreSearches: ['bach'],
      })
    )
    expect(file.profile.email).toBeUndefined()
    expect(file.skipped).toBe(5)
    await signIn('ben')
    expect(await importData(file)).toBe(true)

    const after = await collectData()
    expect(after.logbook.map(({ id }) => id).sort()).toEqual([
      'bare',
      'numbers',
    ])
    const entries = Object.fromEntries(after.logbook.map(e => [e.id, e]))
    expect(entries.numbers.timestamp).toBe('2026-01-01T10:00:00.000Z')
    expect(entries.bare).toMatchObject({ pieces: [], techniques: [] })
    expect(after.repertoire).toMatchObject([
      { scoreId: 'waltz-chopin', status: 'planned' },
    ])
    expect(after.practicePlans).toEqual([])
    expect(after.planOccurrences).toEqual([])
    expect(
      Object.keys(
        JSON.parse(localStorage.getItem('mirubato-metronome-presets')!)
      )
    ).toEqual(['own', 'bad pattern'])
    expect(after.metronomePresets['bad pattern'].customPattern).toBeUndefined()
  })
})
