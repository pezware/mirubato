import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AxiosError, type AxiosResponse } from 'axios'
import { usePlanningStore } from '../planningStore'
import { useAuthStore } from '../authStore'
import { useLogbookStore } from '../logbookStore'
import type { SyncEvent, WebSocketSync } from '../../services/webSocketSync'
import { apiClient } from '../../api/client'
import type { PlanOccurrence, PracticePlan } from '../../api/planning'
import { buildCreatePlanDraft } from '../../tests/builders/planning.builders'

vi.mock('../../api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}))

interface Account {
  plans: Record<string, PracticePlan>
  occurrences: Record<string, PlanOccurrence>
}

/** What the server has stored, by account. */
let server: Record<string, Account>
let isReachable: boolean
let refusedTitle: string | null
let invalidId: string | null

const accountId = () =>
  JSON.parse(localStorage.getItem('mirubato:user') ?? '{}').id as string

const answer = async (url: string, body: unknown) => {
  if (!isReachable) throw new Error('Network Error')
  const account = (server[accountId()] ??= { plans: {}, occurrences: {} })
  const isThere = (record: { deletedAt?: string | null }) => !record.deletedAt
  if (url === '/api/sync/pull') {
    return {
      data: {
        practicePlans: Object.values(account.plans).filter(isThere),
        planOccurrences: Object.values(account.occurrences).filter(isThere),
      },
    }
  }
  const { changes } = body as {
    changes: {
      practicePlans?: PracticePlan[]
      planOccurrences?: PlanOccurrence[]
    }
  }
  const sent = [
    ...(changes.practicePlans ?? []),
    ...(changes.planOccurrences ?? []),
  ]
  if (sent.some(({ id }) => id === invalidId)) {
    throw new AxiosError('Bad request', undefined, undefined, undefined, {
      status: 400,
    } as AxiosResponse)
  }
  const rejected: Array<{ entityId: string }> = []
  const conflicts = []
  for (const plan of changes.practicePlans ?? []) {
    if (plan.title === refusedTitle) {
      conflicts.push({ entityId: plan.id, reason: 'Invalid recurrence rule' })
    } else if (account.plans[plan.id]?.updatedAt > plan.updatedAt) {
      rejected.push({ entityId: plan.id })
    } else {
      account.plans[plan.id] = plan
    }
  }
  for (const occurrence of changes.planOccurrences ?? []) {
    account.occurrences[occurrence.id] = occurrence
  }
  return { data: { success: true, conflicts, rejected } }
}

const store = () => usePlanningStore.getState()
const titles = () =>
  store()
    .plans.map(plan => plan.title)
    .sort()
const onServer = (id: string) =>
  Object.values(server[id]?.plans ?? {})
    .filter(plan => !plan.deletedAt)
    .map(plan => plan.title)
    .sort()

const create = (title: string) =>
  store().createPlan(buildCreatePlanDraft({ title }))

const signIn = async (id: string) => {
  localStorage.setItem('auth-token', `of-${id}`)
  localStorage.setItem('mirubato:user', JSON.stringify({ id }))
  store().setLocalMode(false)
  await store().pushLocalPlans()
}
const signOut = () => {
  localStorage.removeItem('auth-token')
  localStorage.removeItem('mirubato:user')
  store().setLocalMode(true)
}
/** Opens the app again, with nothing in memory. */
const reload = () =>
  usePlanningStore.setState({
    plansMap: new Map(),
    occurrencesMap: new Map(),
    plans: [],
    occurrences: [],
    hasLoaded: false,
    isLoading: false,
    isLocalMode: true,
  })

describe('practice plans of an account', () => {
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
    vi.mocked(localStorage.key).mockImplementation(
      index => [...disk.keys()][index] ?? null
    )
    vi.spyOn(localStorage, 'length', 'get').mockImplementation(() => disk.size)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(apiClient.post).mockReset().mockImplementation(answer)
    server = {}
    isReachable = true
    refusedTitle = null
    invalidId = null
    reload()
  })

  it('keeps plans made signed out and sends them at sign-in', async () => {
    server.anna = { plans: {}, occurrences: {} }
    await create('Scales')
    reload()
    await signIn('anna')

    expect(onServer('anna')).toEqual(['Scales'])
    expect(Object.keys(server.anna.occurrences)).toHaveLength(1)
    await store().loadPlanningData()
    expect(titles()).toEqual(['Scales'])
  })

  it('also sends plans that an earlier version saved signed out', async () => {
    await create('Scales')
    localStorage.removeItem('mirubato:unsent:plans:')
    localStorage.removeItem('mirubato:unsent:occurrences:')
    await signIn('anna')
    expect(onServer('anna')).toEqual(['Scales'])
  })

  it('keeps plans made without a connection until they arrive', async () => {
    await signIn('anna')
    isReachable = false
    await create('Scales')
    await store().loadPlanningData()
    expect(titles()).toEqual(['Scales'])

    isReachable = true
    await store().loadPlanningData()
    expect(onServer('anna')).toEqual(['Scales'])
    expect(titles()).toEqual(['Scales'])

    vi.mocked(apiClient.post).mockClear()
    await store().pushLocalPlans()
    expect(apiClient.post).not.toHaveBeenCalled()
  })

  it('deletes a plan on the server later if it was deleted offline', async () => {
    await signIn('anna')
    const { plan } = await create('Scales')
    isReachable = false
    await store().deletePlan(plan.id)
    isReachable = true
    await store().loadPlanningData()

    expect(onServer('anna')).toEqual([])
    expect(titles()).toEqual([])
  })

  it('sends a check-in made offline', async () => {
    await signIn('anna')
    const { occurrence } = await create('Scales')
    isReachable = false
    await store().completeOccurrence(occurrence.id, {
      logEntryId: 'log1',
      responses: {},
    })
    isReachable = true
    await store().pushLocalPlans()
    expect(server.anna.occurrences[occurrence.id].status).toBe('completed')
  })

  it('keeps the plans of two accounts apart', async () => {
    await signIn('anna')
    await create('Of Anna')
    isReachable = false
    await create('Of Anna, unsent')
    signOut()
    isReachable = true

    await signIn('ben')
    expect(titles()).toEqual([])
    await store().loadPlanningData()
    expect(titles()).toEqual([])
    expect(onServer('ben')).toEqual([])
    signOut()

    await signIn('anna')
    await store().loadPlanningData()
    expect(titles()).toEqual(['Of Anna', 'Of Anna, unsent'])
    expect(onServer('anna')).toEqual(['Of Anna', 'Of Anna, unsent'])
  })

  it('does not give a plan edited after signing out to the next account', async () => {
    await signIn('anna')
    const { occurrence } = await create('Of Anna')
    signOut()
    await store().completeOccurrence(occurrence.id, {
      logEntryId: 'log1',
      responses: {},
    })

    await signIn('ben')
    expect(server.ben).toBeUndefined()
    signOut()
    await signIn('anna')
    expect(server.anna.occurrences[occurrence.id].status).toBe('completed')
  })

  it('ignores an answer for the account before', async () => {
    await signIn('anna')
    await create('Of Anna')
    vi.mocked(apiClient.post).mockImplementationOnce(async (url, body) => {
      const result = await answer(url, body)
      signOut()
      await signIn('ben')
      return result
    })
    await store().loadPlanningData()
    expect(titles()).toEqual([])
    expect(store().hasLoaded).toBe(false)
  })

  it('keeps a plan that is made while the others are fetched', async () => {
    await signIn('anna')
    vi.mocked(apiClient.post).mockImplementationOnce(async (url, body) => {
      const result = await answer(url, body)
      await create('Meanwhile')
      return result
    })
    await store().loadPlanningData()
    expect(titles()).toEqual(['Meanwhile'])
  })

  it('keeps a plan that the server refuses, and sends the others', async () => {
    refusedTitle = 'Refused'
    await create('Refused')
    await create('Scales')
    await signIn('anna')
    await store().loadPlanningData()

    expect(onServer('anna')).toEqual(['Scales'])
    expect(titles()).toEqual(['Refused', 'Scales'])
  })

  it('sends the latest edit of a plan that changed while another was sent', async () => {
    await signIn('anna')
    isReachable = false
    await create('First')
    const { plan } = await create('Second')
    vi.mocked(apiClient.post).mockImplementationOnce(async () => {
      await store().deletePlan(plan.id)
      throw new Error('Timeout')
    })
    await store().pushLocalPlans()
    isReachable = true
    await store().loadPlanningData()

    expect(onServer('anna')).toEqual(['First'])
    expect(titles()).toEqual(['First'])
  })

  it('keeps an edit that is made while the one before is sent', async () => {
    await signIn('anna')
    let finish = () => {}
    vi.mocked(apiClient.post).mockImplementationOnce(async (url, body) => {
      await new Promise<void>(resolve => (finish = resolve))
      return answer(url, body)
    })
    const created = create('Scales')
    await vi.waitFor(() => expect(apiClient.post).toHaveBeenCalled())
    isReachable = false
    const [occurrence] = store().occurrences
    await store().completeOccurrence(occurrence.id, {
      logEntryId: 'log1',
      responses: {},
    })
    isReachable = true
    finish()
    await created
    await store().pushLocalPlans()
    expect(server.anna.occurrences[occurrence.id].status).toBe('completed')
  })

  it('sends the rest of a plan if one of its sessions is invalid', async () => {
    await signIn('anna')
    const { plan, occurrence } = await create('Scales')
    invalidId = occurrence.id
    await store().deletePlan(plan.id)
    expect(onServer('anna')).toEqual(['Scales'])
    await store().pushLocalPlans()
    expect(onServer('anna')).toEqual([])
  })

  it('does not bring back a plan from an old copy of another tab', async () => {
    const { plan } = await create('Scales')
    const old = localStorage.getItem('mirubato:planning:plans')!
    await store().deletePlan(plan.id)
    localStorage.setItem('mirubato:planning:plans', old)
    await signIn('anna')

    expect(titles()).toEqual([])
    expect(onServer('anna')).toEqual([])
  })

  it('leaves unmarked plans of an earlier version to the account before', async () => {
    const { plan } = await create('Of Anna')
    localStorage.removeItem('mirubato:unsent:plans:')
    localStorage.removeItem('mirubato:unsent:occurrences:')
    localStorage.setItem(
      'mirubato:logbook:synced',
      JSON.stringify({ userId: 'anna' })
    )
    expect(plan.user_id).toBeUndefined()
    await signIn('ben')
    expect(titles()).toEqual([])
    expect(server.ben).toBeUndefined()

    signOut()
    await signIn('anna')
    expect(onServer('anna')).toEqual(['Of Anna'])
  })

  it('fetches the version of another device that was later', async () => {
    await signIn('anna')
    const { plan, occurrence } = await create('Scales')
    await store().loadPlanningData()
    server.anna.plans[plan.id] = {
      ...plan,
      title: 'Later',
      updatedAt: '2999-01-01T00:00:00.000Z',
    }
    await store().updatePlan({
      ...buildCreatePlanDraft({ title: 'Here' }),
      planId: plan.id,
      occurrenceId: occurrence.id,
    })
    expect(store().hasLoaded).toBe(false)
    await store().loadPlanningData()
    expect(titles()).toEqual(['Later'])
  })

  it('does not let live events replace unsent changes', async () => {
    const handlers: Record<string, (event: SyncEvent) => void> = {}
    const socket = {
      on: (type: string, handler: (event: SyncEvent) => void) =>
        (handlers[type] = handler),
      off: vi.fn(),
    } as unknown as WebSocketSync
    store().attachRealtimeHandlers(socket)
    await signIn('anna')
    const { plan, occurrence } = await create('Scales')
    const update = (record: { plan: PracticePlan }) =>
      handlers.PLAN_UPDATED({
        type: 'PLAN_UPDATED',
        ...record,
        occurrences: [occurrence],
      } as unknown as SyncEvent)

    isReachable = false
    await store().completeOccurrence(occurrence.id, {
      logEntryId: 'log1',
      responses: {},
    })
    update({ plan: { ...plan, title: 'From elsewhere' } })
    expect(titles()).toEqual(['From elsewhere'])
    expect(store().occurrencesMap.get(occurrence.id)?.status).toBe('completed')

    await store().updatePlan({
      ...buildCreatePlanDraft({ title: 'Here' }),
      planId: plan.id,
      occurrenceId: occurrence.id,
    })
    update({ plan })
    expect(titles()).toEqual(['Here'])

    await store().uncheckInOccurrence(occurrence.id)
    handlers.PLAN_OCCURRENCE_COMPLETED({
      type: 'PLAN_OCCURRENCE_COMPLETED',
      occurrence: { ...occurrence, status: 'completed' },
    } as unknown as SyncEvent)
    expect(store().occurrencesMap.get(occurrence.id)?.status).toBe('scheduled')
    store().detachRealtimeHandlers(socket)
  })

  it('gives a plan made signed out to one account only', async () => {
    await create('Scales')
    await signIn('anna')
    signOut()
    await signIn('ben')
    expect(onServer('anna')).toEqual(['Scales'])
    expect(server.ben).toBeUndefined()
  })

  it('shows no plans of the account before if it never signed out', async () => {
    await signIn('anna')
    await create('Of Anna')
    await store().loadPlanningData()
    await signIn('ben')
    expect(titles()).toEqual([])
    expect(store().hasLoaded).toBe(false)
  })

  it('keeps a deletion of the account before despite an old copy', async () => {
    const { plan } = await create('Of Anna')
    const old = localStorage.getItem('mirubato:planning:plans')!
    localStorage.setItem(
      'mirubato:logbook:synced',
      JSON.stringify({ userId: 'anna' })
    )
    await signIn('anna')
    isReachable = false
    await store().deletePlan(plan.id)
    isReachable = true
    localStorage.setItem('mirubato:planning:plans', old)
    signOut()
    await signIn('ben')
    signOut()
    await signIn('anna')
    expect(onServer('anna')).toEqual([])
  })

  it('stops at the first failure if the server cannot be reached', async () => {
    await create('First')
    await create('Second')
    vi.mocked(apiClient.post).mockRejectedValue(new AxiosError('Network Error'))
    await Promise.all([signIn('anna'), store().pushLocalPlans()])
    expect(apiClient.post).toHaveBeenCalledOnce()
  })

  it('stops sending when another account signs in', async () => {
    await signIn('anna')
    isReachable = false
    await create('First')
    await create('Second')
    isReachable = true
    vi.mocked(apiClient.post).mockImplementationOnce(async (url, body) => {
      const result = await answer(url, body)
      localStorage.setItem('mirubato:user', JSON.stringify({ id: 'ben' }))
      return result
    })
    await store().pushLocalPlans()
    expect(onServer('anna')).toHaveLength(1)
    expect(server.ben).toBeUndefined()
  })

  it('does not show a deleted plan before the server knows', async () => {
    await signIn('anna')
    const { plan } = await create('Scales')
    isReachable = false
    await store().deletePlan(plan.id)
    isReachable = true
    vi.mocked(apiClient.post).mockRejectedValueOnce(new Error('Timeout'))
    await store().loadPlanningData()
    expect(onServer('anna')).toEqual(['Scales'])
    expect(titles()).toEqual([])
  })

  it('does not bring back a plan deleted while the others are fetched', async () => {
    await signIn('anna')
    const { plan } = await create('Scales')
    vi.mocked(apiClient.post).mockImplementationOnce(async (url, body) => {
      const result = await answer(url, body)
      await store().deletePlan(plan.id)
      return result
    })
    await store().loadPlanningData()
    expect(titles()).toEqual([])
  })

  describe('with the whole sign-in', () => {
    beforeEach(() => {
      vi.spyOn(
        useLogbookStore.getState(),
        'initializeWebSocketSync'
      ).mockResolvedValue(undefined)
      vi.mocked(apiClient.get).mockImplementation(async url => ({
        data: url === '/api/user/me' ? { id: accountId() } : {},
      }))
    })

    it('sends the plans when the app opens signed in', async () => {
      await create('Scales')
      reload()
      localStorage.setItem('auth-token', 'of-anna')
      localStorage.setItem('mirubato:user', JSON.stringify({ id: 'anna' }))
      await useAuthStore.getState().refreshAuth()
      expect(onServer('anna')).toEqual(['Scales'])
    })

    it('leaves the unsent plans of others when an account is deleted', async () => {
      const unsent = (id: string) =>
        localStorage.getItem(`mirubato:unsent:plans:${id}`)
      for (const id of ['anna', 'ben']) {
        await signIn(id)
        isReachable = false
        await create(`Of ${id}`)
        isReachable = true
        if (id === 'anna') signOut()
      }
      vi.mocked(apiClient.delete).mockResolvedValue({ data: {} })
      await useAuthStore.getState().deleteAccount('ben')
      expect(unsent('ben')).toBeNull()
      expect(unsent('anna')).toContain('Of anna')
    })
  })

  it('fetches from the server although plans were shown before sign-in', async () => {
    await store().loadPlanningData()
    expect(store().hasLoaded).toBe(true)
    await signIn('anna')
    expect(store().hasLoaded).toBe(false)
  })
})
