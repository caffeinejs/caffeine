import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { backendCall } from './_backend_call.js'
import { track } from './backend.testkit.js'
import { systemClock } from './clock.js'
import { ErrLockBackendTimeout } from './errors.js'

const T = 60 * Millisecond

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('backendCall', () => {
  it('resolves with the call answer and clears its timer', async () => {
    const result = await backendCall(systemClock, 'acquire', 'k', T, undefined, () => Promise.resolve('answer'))

    expect(result).toBe('answer')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects with ErrLockBackendTimeout at the timeout and aborts the call signal with it', async () => {
    let callSignal: AbortSignal | undefined
    const result = track(
      backendCall(systemClock, 'extend', 'k', T, undefined, signal => {
        callSignal = signal
        return Promise.withResolvers<string>().promise
      }),
    )

    await vi.advanceTimersByTimeAsync(T - 1)
    expect(result.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(result.settled).toBe(true)
    expect(result.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(callSignal?.reason).toBe(result.error)
  })

  it('rejects with the reason of a signal already aborted, without calling', async () => {
    const reason = new Error('gone')
    const call = vi.fn(() => Promise.resolve('answer'))

    await expect(backendCall(systemClock, 'acquire', 'k', T, AbortSignal.abort(reason), call)).rejects.toBe(reason)

    expect(call).not.toHaveBeenCalled()
  })

  it('rejects with the caller reason when the signal aborts mid-call', async () => {
    const reason = new Error('caller gave up')
    const caller = new AbortController()
    let callSignal: AbortSignal | undefined
    const result = track(
      backendCall(systemClock, 'acquire', 'k', T, caller.signal, signal => {
        callSignal = signal
        return Promise.withResolvers<string>().promise
      }),
    )

    caller.abort(reason)
    await vi.advanceTimersByTimeAsync(0)

    expect(result.error).toBe(reason)
    expect(callSignal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hands a value that answers after the timeout to onLate', async () => {
    const answer = Promise.withResolvers<string>()
    const onLate = vi.fn()
    const result = track(backendCall(systemClock, 'acquire', 'k', T, undefined, () => answer.promise, onLate))

    await vi.advanceTimersByTimeAsync(T)
    expect(result.error).toBeInstanceOf(ErrLockBackendTimeout)

    answer.resolve('late')
    await vi.advanceTimersByTimeAsync(0)

    expect(onLate).toHaveBeenCalledTimes(1)
    expect(onLate).toHaveBeenCalledWith('late')
  })

  it('drops a rejection that comes after the timeout', async () => {
    const answer = Promise.withResolvers<string>()
    const onLate = vi.fn()
    const result = track(backendCall(systemClock, 'acquire', 'k', T, undefined, () => answer.promise, onLate))

    await vi.advanceTimersByTimeAsync(T)
    answer.reject(new Error('backend down'))
    await vi.advanceTimersByTimeAsync(0)

    expect(result.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(onLate).not.toHaveBeenCalled()
  })

  it('rejects with the error of a call that throws synchronously', async () => {
    const error = new Error('client closed')

    await expect(
      backendCall(systemClock, 'release', 'k', T, undefined, () => {
        throw error
      }),
    ).rejects.toBe(error)

    expect(vi.getTimerCount()).toBe(0)
  })
})
