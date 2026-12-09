import { describe, expect, it } from 'vitest'

import { ErrPipelineSealed } from './core/error/common.js'
import { UseList } from './server_definition.js'

const noop = (): void => undefined

describe('UseList', () => {
  // What a server runs is composed when it is built: an entry added later would never run, so it is refused.
  it('refuses an entry once the list is sealed', () => {
    const list = new UseList()
    list.seal()

    let thrown: unknown
    try {
      list.add(noop)
    } catch (err) {
      thrown = err
    }

    expect(thrown).toBeInstanceOf(ErrPipelineSealed)
    expect((thrown as ErrPipelineSealed).code).toBe('ERR_PIPELINE_SEALED')
  })
})
