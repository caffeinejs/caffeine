import { describe, expect, it } from 'vitest'

import { ErrFetchyInvalidTransportOptions } from './fetch_transport.js'
import { FetchTransportFactory } from './fetch_transport_factory.js'

describe('FetchTransportFactory', () => {
  // The options are checked where they are written, not on the first call a client makes.
  it('refuses a maxResponseSize that is not a whole number of bytes when it is built', () => {
    for (const maxResponseSize of [-1, 1.5, Number.NaN]) {
      expect(() => new FetchTransportFactory({ maxResponseSize })).toThrow(ErrFetchyInvalidTransportOptions)
    }
  })
})
