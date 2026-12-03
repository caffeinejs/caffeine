import { type Duration, Second } from '@caffeinejs/std/duration'

/** The most autocannon runs one load is split into: their starts are then 125ms apart. */
const MAX_STREAMS = 8

/** One autocannon run: its share of the load, and how long after the first one it starts. */
export interface Stream {
  readonly connections: number
  readonly rate: number
  readonly delay: Duration
}

/**
 * Splits a load into streams that start evenly over a second.
 *
 * autocannon sends each connection's requests for a second one after the other, then waits for the next second. Streams
 * started at different times send while others wait, so the whole load is close to even.
 */
export function staggered(rate: number, connections: number): Stream[] {
  const count = Math.min(MAX_STREAMS, connections, rate)
  const share = (total: number, i: number): number => Math.floor(total / count) + (i < total % count ? 1 : 0)

  return Array.from({ length: count }, (_, i) => ({
    connections: share(connections, i),
    rate: share(rate, i),
    delay: (i * Second) / count,
  }))
}
