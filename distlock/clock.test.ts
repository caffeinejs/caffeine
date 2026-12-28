import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { systemClock } from './clock.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('systemClock', () => {
  it.each([undefined, { ref: false }])('schedules a timer that does not keep the process alive, given %o', options => {
    const handle = systemClock.setTimeout(() => {}, 1 * Second, options)

    expect((handle as NodeJS.Timeout).hasRef()).toBe(false)

    systemClock.clearTimeout(handle)
  })

  it('schedules a timer that keeps the process alive when asked to with ref', () => {
    const handle = systemClock.setTimeout(() => {}, 1 * Second, { ref: true })

    expect((handle as NodeJS.Timeout).hasRef()).toBe(true)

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
