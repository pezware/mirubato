import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useClickProtection } from './hooks'

describe('useClickProtection', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('should protect button clicks', async () => {
    const mockClick = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useClickProtection(mockClick, 200))

    act(() => {
      result.current.handleClick()
    })

    expect(result.current.isClicking).toBe(true)

    await act(async () => {
      await vi.runAllTimersAsync()
    })

    expect(mockClick).toHaveBeenCalledTimes(1)
    expect(result.current.isClicking).toBe(false)
  })

  it('should prevent rapid clicks', async () => {
    const mockClick = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useClickProtection(mockClick, 200))

    act(() => {
      result.current.handleClick()
      result.current.handleClick() // Should be ignored
      result.current.handleClick() // Should be ignored
    })

    await act(async () => {
      await vi.runAllTimersAsync()
    })

    expect(mockClick).toHaveBeenCalledTimes(1)
  })

  it('should handle async click handlers', async () => {
    const mockClick = vi
      .fn()
      .mockImplementation(
        () => new Promise(resolve => setTimeout(resolve, 100))
      )
    const { result } = renderHook(() => useClickProtection(mockClick, 200))

    act(() => {
      result.current.handleClick()
    })

    expect(result.current.isClicking).toBe(true)

    await act(async () => {
      vi.advanceTimersByTime(100)
      await vi.runAllTimersAsync()
    })

    expect(result.current.isClicking).toBe(false)
    expect(mockClick).toHaveBeenCalledTimes(1)
  })
})
