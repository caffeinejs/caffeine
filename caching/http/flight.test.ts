import { Hour, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Flight, type FlightOutcome } from './flight.js'

describe('Flight', () => {
  // A request already over has no response left to serve: it waits on nobody, and is not handed the outcome of a
  // handler run that settles after it gave up.
  it('hands a request that is already over nothing, at once', async () => {
    const flight = new Flight(new Map(), 'k', 60_000)

    const outcome = flight.wait(AbortSignal.abort())
    flight.settle('stored')

    expect(await outcome).toBeUndefined()
  })

  describe('armed late', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    function watch(flight: Flight): { outcome: FlightOutcome | undefined } {
      const seen: { outcome: FlightOutcome | undefined } = { outcome: undefined }
      void flight.done.then(outcome => (seen.outcome = outcome))
      return seen
    }

    it('waits until it is armed when given no time', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const table = new Map<string, Flight>()
      const flight = new Flight(table, 'k')
      const seen = watch(flight)

      await vi.advanceTimersByTimeAsync(1 * Hour)
      expect(seen.outcome).toBeUndefined()
      expect(table.get('k')).toBe(flight)

      flight.arm(1 * Second)
      await vi.advanceTimersByTimeAsync(1 * Second)

      expect(seen.outcome).toBe('not-stored')
      expect(table.size).toBe(0)
    })

    it('does nothing when armed after it settled', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const flight = new Flight(new Map(), 'k')

      flight.settle('stored')
      flight.arm(1 * Second)

      expect(vi.getTimerCount()).toBe(0)
    })

    it('leaves a newer flight alone when an old one is armed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const table = new Map<string, Flight>()
      const first = new Flight(table, 'k')
      first.settle('stored')
      const second = new Flight(table, 'k')
      const seen = watch(second)

      first.arm(1 * Second)
      await vi.advanceTimersByTimeAsync(2 * Second)

      expect(table.get('k')).toBe(second)
      expect(seen.outcome).toBeUndefined()
    })
  })
})
