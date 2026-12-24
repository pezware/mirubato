import { render, screen } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import type { LogbookEntry } from '@/api/logbook'

import '@/tests/mocks/i18n'

vi.mock('@/stores/logbookStore', () => ({ useLogbookStore: () => ({}) }))
vi.mock('@/stores/repertoireStore', () => ({ useRepertoireStore: () => ({}) }))
vi.mock('../practice-reports/EditPieceModal', () => ({
  EditPieceModal: () => null,
}))
vi.mock('./PieceTimeline', () => ({ PieceTimeline: () => null }))
vi.mock('@/components/logbook/LogbookSplitView', () => ({
  LogbookSplitView: ({ entries }: { entries: LogbookEntry[] }) => (
    <ul>
      {entries.map(entry => (
        <li key={entry.id}>{entry.notes}</li>
      ))}
    </ul>
  ),
}))

import { PieceDetailView } from './PieceDetailView'

describe('PieceDetailView (issue #602)', () => {
  it('lists status changes in the history but not in the totals', () => {
    const timestamp = new Date().toISOString()
    render(
      <PieceDetailView
        item={{
          scoreId: 'sonata-mozart',
          scoreTitle: 'Sonata',
          scoreComposer: 'Mozart',
          status: 'polished',
        }}
        sessions={[
          {
            id: 'status',
            timestamp,
            duration: 1,
            type: 'status_change',
            notes: 'Status changed: learning → polished',
          },
          { id: 'practice', timestamp, duration: 30, type: 'practice' },
        ]}
        onLogPractice={vi.fn()}
        onEditNotes={vi.fn()}
      />
    )

    const stats = screen.getByTestId('piece-summary-stats')
    expect(stats).toHaveTextContent('30m')
    expect(stats).not.toHaveTextContent('31m')
    expect(
      screen.getByText('Status changed: learning → polished')
    ).toBeInTheDocument()
  })
})
