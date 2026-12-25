import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { apiClient } from '../../../api/client'
import { ACCOUNT_DELETED_KEY, useAuthStore } from '../../../stores/authStore'
import { useLogbookStore } from '../../../stores/logbookStore'
import type { LogbookEntry } from '../../../api/logbook'
import { AccountTab } from '../../profile/AccountTab'
import { DataSubjectRights } from '../DataSubjectRights'

vi.mock('../../../api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: {} }),
}))
vi.mock('../../GoogleSignInButton', () => ({ default: () => null }))

const ENTRIES = 'mirubato:logbook:entries'
const SET_ASIDE = 'mirubato:logbook:setAside:'
const entry = { id: 'entry-1', timestamp: '2026-01-01T10:00:00.000Z' }
const replacePage = vi.fn()

describe.each([
  ['the profile page', () => <AccountTab />],
  ['the privacy page', () => <DataSubjectRights />],
])('deleting an account from %s', (_name, page) => {
  beforeEach(() => {
    replacePage.mockClear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.defineProperty(window, 'location', {
      value: { ...window.location, replace: replacePage },
      configurable: true,
      writable: true,
    })
    localStorage.setItem('auth-token', 'token')
    localStorage.setItem('mirubato:user', JSON.stringify({ id: 'user-1' }))
    localStorage.setItem('i18nextLng', 'de')
    localStorage.setItem(ENTRIES, JSON.stringify([entry]))
    localStorage.setItem(`${SET_ASIDE}user-1`, 'own')
    localStorage.setItem(`${SET_ASIDE}user-2`, 'of someone else')
    useLogbookStore.setState({
      isLocalMode: false,
      entriesMap: new Map([[entry.id, entry as unknown as LogbookEntry]]),
    })
    useAuthStore.setState({
      isAuthenticated: true,
      user: { id: 'user-1', email: 'one@example.com' } as never,
    })
  })

  const confirm = () => {
    render(<MemoryRouter>{page()}</MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /delete.?account/i }))
    const button = screen.getByRole('button', {
      name: 'privacy:deleteAccount.action',
    })
    expect(button).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'DELETE' },
    })
    fireEvent.click(button)
  }

  it('deletes it on the server and then clears the device', async () => {
    vi.mocked(apiClient.delete).mockResolvedValue({ data: {} })
    confirm()

    await waitFor(() => expect(replacePage).toHaveBeenCalledWith('/'))
    expect(apiClient.delete).toHaveBeenCalledWith('/api/user/me')
    expect(localStorage.getItem('auth-token')).toBeNull()
    expect(localStorage.getItem(ENTRIES)).toBeNull()
    expect(localStorage.getItem(`${SET_ASIDE}user-1`)).toBeNull()
    expect(sessionStorage.getItem(ACCOUNT_DELETED_KEY)).toBe('true')

    // Not part of this account
    expect(localStorage.getItem('i18nextLng')).toBe('de')
    expect(localStorage.getItem(`${SET_ASIDE}user-2`)).toBe('of someone else')
  })

  it('says so and changes nothing when the server cannot do it', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(new Error('Network Error'))
    confirm()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'privacy:deleteAccount.failed'
    )
    expect(replacePage).not.toHaveBeenCalled()
    expect(localStorage.getItem('auth-token')).toBe('token')
    expect(localStorage.getItem(ENTRIES)).toBe(JSON.stringify([entry]))
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
  })
})
