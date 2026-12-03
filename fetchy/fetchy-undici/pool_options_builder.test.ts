import { describe, expect, it } from 'vitest'

import { PoolOptionsBuilder } from './pool_options_builder.js'

describe('PoolOptionsBuilder', () => {
  // As an interceptor wraps an instance: its methods then run with the proxy as `this`.
  it('builds through a proxy that forwards to it', () => {
    const builder = new Proxy(new PoolOptionsBuilder(), {})

    expect(builder.connections(2).build()).toEqual({ connections: 2 })
  })
})
