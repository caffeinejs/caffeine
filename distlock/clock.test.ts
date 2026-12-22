import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { systemClock } from './clock.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('systemClock', () => {
  it('schedules timers that never keep the process alive', () => {
    const handle = systemClock.setTimeout(() => {}, 1 * Second)

    expect((handle as NodeJS.Timeout).hasRef()).toBe(false)

    systemClock.clearTimeout(handle)
  })

  it("reads the runtime's timers and time on each call, so fake timers drive it", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fn = vi.fn()

    systemClock.setTimeout(fn, 100 * Millisecond)

    await vi.advanceTimersByTimeAsync(99 * Millisecond)
    expect(fn).toHaveBeenCalledTimes(0)

    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(systemClock.now()).toBe(Date.now())
  })
})
