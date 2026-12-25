import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ManualEntryForm from '../ManualEntryForm'
import { useLogbookStore } from '../../stores/logbookStore'
import { generateNormalizedScoreId } from '../../utils/scoreIdNormalizer'
import type { LogbookEntry } from '../../api/logbook'

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: {} }),
}))

const ENTRIES = 'mirubato:logbook:entries'
const entry: LogbookEntry = {
  id: 'entry-1',
  timestamp: '2026-01-01T10:00:00.000Z',
  duration: 30,
  type: 'practice',
  instrument: 'piano',
  pieces: [
    {
      id: 'etude-chopin',
      title: 'Etude',
      composer: 'Frédéric Chopin',
      measures: '1-16',
      tempo: 80,
    },
    { id: 'gigue-bach', title: 'Gigue', composer: 'Bach', measures: '50-60' },
  ],
  techniques: [],
  scoreId: generateNormalizedScoreId('Etude', 'Frédéric Chopin'),
  goalIds: ['goal-1'],
  notes: 'Slowly',
  mood: 'satisfied',
  tags: ['morning'],
  metadata: { source: 'practice_plan', planId: 'plan-1' },
  createdAt: '2026-01-01T10:30:00.000Z',
  updatedAt: '2026-01-01T10:30:00.000Z',
}

describe('editing a logbook entry', () => {
  const onSave = vi.fn()

  beforeEach(() => {
    onSave.mockClear()
    localStorage.setItem(ENTRIES, JSON.stringify([entry]))
    useLogbookStore.setState({
      isLocalMode: true,
      entriesMap: new Map([[entry.id, entry]]),
    })
    render(<ManualEntryForm entry={entry} onClose={vi.fn()} onSave={onSave} />)
  })

  const save = async () => {
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    return useLogbookStore.getState().entriesMap.get(entry.id)
  }

  it('keeps everything that the form does not show', async () => {
    fireEvent.change(screen.getByDisplayValue('Slowly'), {
      target: { value: 'Faster' },
    })

    expect(await save()).toEqual({
      ...entry,
      notes: 'Faster',
      updatedAt: expect.any(String),
    })
  })

  it('does not mix up the pieces when the first one is cleared', async () => {
    fireEvent.change(screen.getByDisplayValue('Etude'), {
      target: { value: '' },
    })

    expect((await save())!.pieces).toEqual([entry.pieces[1]])
  })

  it('does not link a new title to the piece before', async () => {
    fireEvent.change(screen.getByDisplayValue('Etude'), {
      target: { value: 'Ballade' },
    })

    const saved = (await save())!
    expect(saved.scoreId).toBeUndefined()
    expect(saved.pieces[0]).toEqual({
      title: 'Ballade',
      composer: 'Frédéric Chopin',
      measures: '1-16',
      tempo: 80,
    })
  })
})
