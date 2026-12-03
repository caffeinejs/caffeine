import { describe, expect, it } from 'vitest'

import { staggered } from './streams.js'

describe('the streams of a load', () => {
  it('share the load, and start evenly over a second', () => {
    expect(staggered(1000, 64)).toEqual(
      [0, 125, 250, 375, 500, 625, 750, 875].map(delay => ({ connections: 8, rate: 125, delay })),
    )
  })

  it('keep the totals of a load that does not divide evenly', () => {
    expect(staggered(10, 4)).toEqual([
      { connections: 1, rate: 3, delay: 0 },
      { connections: 1, rate: 3, delay: 250 },
      { connections: 1, rate: 2, delay: 500 },
      { connections: 1, rate: 2, delay: 750 },
    ])
  })

  // autocannon takes a rate of 0 as no limit at all.
  it('are never left without a request to send', () => {
    expect(staggered(2, 64)).toEqual([
      { connections: 32, rate: 1, delay: 0 },
      { connections: 32, rate: 1, delay: 500 },
    ])
  })
})
