import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePlanningStore } from '../planningStore'
import { apiClient } from '../../api/client'
import type { PlanOccurrence, PracticePlan } from '../../api/planning'
import { buildCreatePlanDraft } from '../../tests/builders/planning.builders'

vi.mock('../../api/client', () => ({ apiClient: { post: vi.fn() } }))

interface Account {
  plans: Record<string, PracticePlan>
  occurrences: Record<string, PlanOccurrence>
}

/** What the server has stored, by account. */
let server: Record<string, Account>
let isReachable: boolean
let refusedTitle: string | null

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
  const conflicts = []
  for (const plan of changes.practicePlans ?? []) {
    if (plan.title === refusedTitle) {
      conflicts.push({ entityId: plan.id, reason: 'Invalid recurrence rule' })
    } else {
      account.plans[plan.id] = plan
    }
  }
  for (const occurrence of changes.planOccurrences ?? []) {
    account.occurrences[occurrence.id] = occurrence
  }
  return { data: { success: true, conflicts } }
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
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(apiClient.post).mockReset().mockImplementation(answer)
    server = {}
    isReachable = true
    refusedTitle = null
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

  it('fetches from the server although plans were shown before sign-in', async () => {
    await store().loadPlanningData()
    expect(store().hasLoaded).toBe(true)
    await signIn('anna')
    expect(store().hasLoaded).toBe(false)
  })
})
