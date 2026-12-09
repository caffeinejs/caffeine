import { describe, expect, it } from 'vitest'

import { $k } from './pickers.js'

describe('kafka pickers', () => {
  it('produces correctly tagged descriptors', () => {
    expect($k.value()).toEqual({ type: 'kafka:value' })
    expect($k.key()).toEqual({ type: 'kafka:key' })
    expect($k.header('trace')).toEqual({ type: 'kafka:header', name: 'trace' })
    expect($k.message()).toEqual({ type: 'kafka:message' })
  })

  it('describes a header-bytes pick', () => {
    expect($k.headerBytes('x')).toEqual({ name: 'x', type: 'kafka:header-bytes' })
  })
})
