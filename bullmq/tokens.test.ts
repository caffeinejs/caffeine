import { describe, expect, it } from 'vitest'

import { IFlowProducer } from './tokens.js'

describe('IFlowProducer', () => {
  it('is one key per instance, the default one when left out', () => {
    expect(IFlowProducer()).toBe(IFlowProducer('default'))
    expect(IFlowProducer('reports')).not.toBe(IFlowProducer())
  })
})
