import { Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { storeCall } from './_store_call.js'
import { ErrIdempotencyRecordUnreadable, ErrIdempotencyStore } from './errors.js'

async function caught(promise: Promise<unknown>): Promise<ErrIdempotencyStore> {
  try {
    await promise
  } catch (error) {
    return error as ErrIdempotencyStore
  }

  throw new Error('expected a rejection')
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('storeCall', () => {
  it('rejects ErrIdempotencyStore with the cause when the call throws synchronously', async () => {
    const cause = new Error('client closed')

    const error = await caught(
      storeCall('acquire', Second, () => {
        throw cause
      }),
    )

    expect(error).toBeInstanceOf(ErrIdempotencyStore)
    expect([error.code, error.operation, error.timedOut, error.cause]).toEqual([
      'ERR_IDEMPOTENCY_STORE',
      'acquire',
      false,
      cause,
    ])
  })

  it('wraps an ErrIdempotencyStore thrown synchronously for this operation, not passing the other through', async () => {
    const thrown = new ErrIdempotencyStore('extend', { timeout: Second })

    const error = await caught(
      storeCall('acquire', Second, () => {
        throw thrown
      }),
    )

    expect([error.operation, error.timedOut, error.cause]).toEqual(['acquire', false, thrown])
  })

  it('passes an ErrIdempotencyStore the call rejects with through unchanged', async () => {
    const original = new ErrIdempotencyStore('extend', { cause: new Error('down') })

    expect(await caught(storeCall('complete', Second, () => Promise.reject(original)))).toBe(original)
  })

  // Wrapped, it would tell the reader to fix the store's connection.
  it('passes an ErrIdempotencyRecordUnreadable the call rejects with through unchanged', async () => {
    const original = new ErrIdempotencyRecordUnreadable()

    expect(await caught(storeCall('acquire', Second, () => Promise.reject(original)))).toBe(original)
  })

  it('wraps another rejection in ErrIdempotencyStore for the operation', async () => {
    const cause = new Error('down')

    const error = await caught(storeCall('release', Second, () => Promise.reject(cause)))

    expect([error.operation, error.timedOut, error.cause]).toEqual(['release', false, cause])
  })

  it('rejects timedOut at the timeout, aborts the call, and hands the late answer to onLate', async () => {
    let answer!: (value: string) => void
    let signal!: AbortSignal
    const onLate = vi.fn()
    const pending = caught(
      storeCall(
        'complete',
        Second,
        s => {
          signal = s
          return new Promise<string>(resolve => {
            answer = resolve
          })
        },
        onLate,
      ),
    )

    await vi.advanceTimersByTimeAsync(Second)
    const error = await pending
    answer('late')
    await vi.advanceTimersByTimeAsync(0)

    expect([error.operation, error.timedOut, signal.aborted]).toEqual(['complete', true, true])
    expect(onLate.mock.calls).toEqual([['late']])
  })

  it('drops a rejection that comes after the timeout', async () => {
    let fail!: (error: Error) => void
    const onLate = vi.fn()
    const pending = caught(
      storeCall(
        'acquire',
        Second,
        () =>
          new Promise<string>((_resolve, reject) => {
            fail = reject
          }),
        onLate,
      ),
    )

    await vi.advanceTimersByTimeAsync(Second)
    const error = await pending
    fail(new Error('down'))
    await vi.advanceTimersByTimeAsync(0)

    expect(error.timedOut).toBe(true)
    expect(onLate).not.toHaveBeenCalled()
  })
})
