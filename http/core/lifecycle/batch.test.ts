import { describe, expect, it } from 'vitest'

import type { HTTPSetupContext } from '../../plugin.js'
import { HookBatch } from './batch.js'
import type { HookFn } from './lifecycle.js'

const kit = {} as HTTPSetupContext

describe('HookBatch', () => {
  it('keeps the hooks of one point in the order they were added', () => {
    const batch = new HookBatch(kit)
    const first = (): void => undefined
    const second = (): void => undefined

    batch.add('onBeforeHandler', first)
    batch.add('onBeforeHandler', second)
    batch.add('onReady', first)

    expect(batch.request.onBeforeHandler).toEqual([first, second])
    expect(batch.onReady).toEqual([first])
  })

  it('keeps wrap hooks apart from the request hooks', () => {
    const batch = new HookBatch(kit)
    const hook: HookFn<'wrap'> = () => next => next()

    batch.add('wrap', hook)

    expect(batch.wrap).toEqual([hook])
    expect(batch.request.onRequest).toEqual([])
  })
})
