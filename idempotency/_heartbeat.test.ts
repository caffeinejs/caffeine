import { Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startHeartbeat } from './_heartbeat.js'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('startHeartbeat', () => {
  it('beats again after a beat that rejects, and stops once one resolves false', async () => {
    const beat = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(false)
    const heartbeat = startHeartbeat(Second, beat)

    await vi.advanceTimersByTimeAsync(3 * Second)
    heartbeat.stop()

    expect(beat).toHaveBeenCalledTimes(2)
  })

  it('does not beat again when stopped while a beat that rejects was out', async () => {
    let fail!: (error: Error) => void
    const beat = vi.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          fail = reject
        }),
    )
    const heartbeat = startHeartbeat(Second, beat)

    await vi.advanceTimersByTimeAsync(Second)
    heartbeat.stop()
    fail(new Error('down'))
    await vi.advanceTimersByTimeAsync(3 * Second)

    expect(beat).toHaveBeenCalledTimes(1)
  })
})
