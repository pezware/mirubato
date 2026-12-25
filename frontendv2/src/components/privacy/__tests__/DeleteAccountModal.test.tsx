import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AxiosError, type AxiosResponse } from 'axios'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { apiClient } from '../../../api/client'
import { ACCOUNT_DELETED_KEY, useAuthStore } from '../../../stores/authStore'
import { useLogbookStore } from '../../../stores/logbookStore'
import { switchAccount } from '../../../stores/logbookSyncState'
import type { LogbookEntry } from '../../../api/logbook'
import { AccountTab } from '../../profile/AccountTab'
import { DataSubjectRights } from '../DataSubjectRights'

vi.mock('../../../api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { email?: string }) =>
      options?.email ? `${key} ${options.email}` : key,
    i18n: {},
  }),
}))
vi.mock('../../GoogleSignInButton', () => ({ default: () => null }))

const ENTRIES = 'mirubato:logbook:entries'
const SET_ASIDE = 'mirubato:logbook:setAside:'
const entry = { id: 'entry-1', timestamp: '2026-01-01T10:00:00.000Z' }
const othersEntry = { ...entry, id: 'entry-of-user-2' }
const replacePage = vi.fn()

const refusal = (status: number) =>
  new AxiosError('Refused', undefined, undefined, undefined, {
    status,
  } as AxiosResponse)

describe.each([
  ['the profile page', () => <AccountTab />],
  ['the privacy page', () => <DataSubjectRights />],
])('deleting an account from %s', (_name, page) => {
  beforeEach(() => {
    vi.mocked(apiClient.delete).mockReset()
    vi.mocked(apiClient.get).mockReset()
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
    localStorage.setItem(
      `${SET_ASIDE}user-2`,
      JSON.stringify({ entries: [othersEntry], goals: [], deletions: {} })
    )
    useLogbookStore.setState({
      isLocalMode: false,
      entriesMap: new Map([[entry.id, entry as unknown as LogbookEntry]]),
    })
    useAuthStore.setState({
      isAuthenticated: true,
      user: { id: 'user-1', email: 'one@example.com' } as never,
    })
  })

  const signIn = (id: string) => {
    localStorage.setItem('auth-token', 'token')
    localStorage.setItem('mirubato:user', JSON.stringify({ id }))
  }

  const open = () => {
    render(<MemoryRouter>{page()}</MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /delete.?account/i }))
    const button = screen.getByRole('button', {
      name: 'privacy:deleteAccount.action',
    })
    expect(button).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'DELETE' },
    })
    return button
  }
  const confirm = () => fireEvent.click(open())

  it('deletes it on the server and then clears the device', async () => {
    vi.mocked(apiClient.delete).mockResolvedValue({ data: {} })
    confirm()

    await waitFor(() => expect(replacePage).toHaveBeenCalledWith('/'))
    expect(apiClient.delete).toHaveBeenCalledWith('/api/user/me', {
      params: { userId: 'user-1' },
    })
    expect(localStorage.getItem('auth-token')).toBeNull()
    expect(localStorage.getItem(ENTRIES)).toBeNull()
    expect(localStorage.getItem(`${SET_ASIDE}user-1`)).toBeNull()
    expect(sessionStorage.getItem(ACCOUNT_DELETED_KEY)).toBe('true')

    // Not part of this account
    expect(localStorage.getItem('i18nextLng')).toBe('de')
    signIn('user-2')
    const save = vi.fn()
    expect(switchAccount(new Map(), new Map(), save)).toBe(true)
    expect([...save.mock.calls[0][0].keys()]).toEqual([othersEntry.id])
    expect(localStorage.getItem(`${SET_ASIDE}user-2`)).toBeNull()
    expect(localStorage.getItem(`${SET_ASIDE}null`)).toBeNull()
  })

  it('tells the other tabs after it has cleared the device', async () => {
    vi.mocked(apiClient.delete).mockResolvedValue({ data: {} })
    const setItem = vi.mocked(localStorage.setItem)
    const store = setItem.getMockImplementation()!
    let entriesAtSignal: string | null = 'no signal'
    setItem.mockImplementation((key, value) => {
      if (key === ACCOUNT_DELETED_KEY && value === 'user-1') {
        entriesAtSignal = localStorage.getItem(ENTRIES)
      }
      store(key, value)
    })
    confirm()

    await waitFor(() => expect(replacePage).toHaveBeenCalled())
    setItem.mockImplementation(store)
    expect(entriesAtSignal).toBeNull()
  })

  it('leaves an account alone that signs in meanwhile', async () => {
    vi.mocked(apiClient.delete).mockImplementation(async () => {
      signIn('user-2')
      return { data: {} }
    })
    confirm()

    await waitFor(() => expect(replacePage).toHaveBeenCalled())
    expect(localStorage.getItem('auth-token')).toBe('token')
    expect(localStorage.getItem(ENTRIES)).not.toBeNull()
    expect(localStorage.getItem(`${SET_ASIDE}user-1`)).toBeNull()
  })

  it.each([401, 500])(
    'does not take an answer of %i for a deleted account',
    async status => {
      vi.mocked(apiClient.delete).mockRejectedValue(
        new AxiosError('Network Error')
      )
      vi.mocked(apiClient.get).mockRejectedValue(refusal(status))
      confirm()

      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(localStorage.getItem(ENTRIES)).not.toBeNull()
    }
  )

  it('asks again when another tab has switched the account', async () => {
    open()
    expect(
      screen.getByText('privacy:deleteAccount.account one@example.com')
    ).toBeInTheDocument()

    act(() =>
      useAuthStore.setState({
        user: { id: 'user-2', email: 'two@example.com' } as never,
      })
    )

    const button = screen.queryByRole('button', {
      name: 'privacy:deleteAccount.action',
    })
    if (button) {
      expect(button).toBeDisabled()
      expect(
        screen.getByText('privacy:deleteAccount.account two@example.com')
      ).toBeInTheDocument()
      fireEvent.click(button)
    }
    expect(apiClient.delete).not.toHaveBeenCalled()
  })

  it('clears the device when only the answer was lost', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(
      new AxiosError('Network Error')
    )
    vi.mocked(apiClient.get).mockRejectedValue(refusal(404))
    confirm()

    await waitFor(() => expect(replacePage).toHaveBeenCalledWith('/'))
    expect(localStorage.getItem(ENTRIES)).toBeNull()
  })

  it('asks to sign in again when the sign-in has expired', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(refusal(401))
    confirm()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'privacy:deleteAccount.expired'
    )
    expect(localStorage.getItem(ENTRIES)).toBe(JSON.stringify([entry]))
  })

  it('says so and changes nothing when the server cannot do it', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(
      new AxiosError('Network Error')
    )
    vi.mocked(apiClient.get).mockRejectedValue(new AxiosError('Network Error'))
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
