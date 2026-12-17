import { describe, expect, it } from 'vitest'

import { $flowProducer } from './tokens.js'

describe('$flowProducer', () => {
  it('is one key per instance, the default one when left out', () => {
    expect($flowProducer()).toBe($flowProducer('default'))
    expect($flowProducer('reports')).not.toBe($flowProducer())
  })
})
