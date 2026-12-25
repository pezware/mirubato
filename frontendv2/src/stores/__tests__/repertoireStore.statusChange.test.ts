import { describe, it, expect, vi, beforeEach } from 'vitest'
import { goalsApi, type Goal } from '@/api/goals'
import type { LogbookEntry } from '@/api/logbook'
import type { RepertoireItem } from '@/api/repertoire'

const { createEntry } = vi.hoisted(() => ({ createEntry: vi.fn() }))

vi.mock('../logbookStore', () => ({
  useLogbookStore: { getState: () => ({ createEntry }) },
}))
vi.mock('@/api/goals', () => ({ goalsApi: { create: vi.fn() } }))
vi.mock('@/api/repertoire', () => ({
  repertoireApi: { update: vi.fn().mockResolvedValue(undefined) },
}))

import { repertoireApi } from '@/api/repertoire'
import { useRepertoireStore } from '../repertoireStore'

const scoreId = 'sonata-mozart'
const statusChange = {
  id: 'status',
  scoreId,
  type: 'status_change',
  duration: 1,
} as LogbookEntry
const practice = {
  id: 'practice',
  scoreId,
  type: 'practice',
  duration: 30,
} as LogbookEntry

describe('repertoireStore status changes (issue #602)', () => {
  beforeEach(() => {
    useRepertoireStore.setState({
      repertoire: new Map([
        [scoreId, { scoreId, status: 'learning' } as RepertoireItem],
      ]),
    })
  })

  it.each([true, false])(
    'records a status change with no practice time (local mode: %s)',
    async isLocalMode => {
      useRepertoireStore.setState({ isLocalMode })

      await useRepertoireStore
        .getState()
        .updateRepertoire(scoreId, { status: 'polished' })

      expect(createEntry).toHaveBeenCalledTimes(1)
      expect(createEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'status_change',
          duration: 0,
          scoreId,
          notes: 'Status changed: learning → polished',
        })
      )
    }
  )

  it('leaves saved status changes out of a new goal starting value', async () => {
    const byTitle = {
      ...practice,
      id: 'by-title',
      scoreId: undefined,
      pieces: [{ title: 'Sonata', composer: 'Mozart' }],
      duration: 12,
    }
    const other = { ...practice, id: 'other', scoreId: 'etude-chopin' }
    localStorage.setItem(
      'mirubato:logbook:entries',
      JSON.stringify([practice, statusChange, byTitle, other])
    )

    await expect(
      useRepertoireStore
        .getState()
        .initializeGoalWithHistory(scoreId, 'practice_time')
    ).resolves.toBe(42)

    const create = vi.mocked(goalsApi.create)
    create.mockResolvedValue({ id: 'new' } as Goal)
    useRepertoireStore.setState({ isLocalMode: false, goals: new Map() })
    await useRepertoireStore
      .getState()
      .createGoal({ title: 'Goal', type: 'practice_time', scoreId })
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ currentValue: 42 })
    )
  })

  it('sends cleared notes, and leaves notes alone in other changes', async () => {
    useRepertoireStore.setState({ isLocalMode: false })
    const update = vi.mocked(repertoireApi.update)

    await useRepertoireStore
      .getState()
      .updateRepertoire(scoreId, { personalNotes: '' })
    expect(update).toHaveBeenLastCalledWith(
      scoreId,
      expect.objectContaining({ personalNotes: '' })
    )

    await useRepertoireStore
      .getState()
      .updateRepertoire(scoreId, { difficultyRating: 3 })
    expect(update.mock.lastCall?.[1].personalNotes).toBeUndefined()
  })

  it('advances practice goals for practice only', async () => {
    const trackGoalProgress = vi.fn().mockResolvedValue(undefined)
    useRepertoireStore.setState({
      goals: new Map([
        [
          'goal',
          {
            id: 'goal',
            scoreId,
            status: 'active',
            type: 'practice_time',
          } as Goal,
        ],
      ]),
      trackGoalProgress,
    })

    await useRepertoireStore.getState().linkPracticeToGoals(statusChange)
    expect(trackGoalProgress).not.toHaveBeenCalled()

    await useRepertoireStore.getState().linkPracticeToGoals(practice)
    expect(trackGoalProgress).toHaveBeenCalledWith('goal', 30, undefined)
  })
})
