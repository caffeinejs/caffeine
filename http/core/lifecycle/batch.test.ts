import { describe, expect, it } from 'vitest'

import type { HTTPSetupContext } from '../../plugin.js'
import { closeHooks, HookBatch } from './batch.js'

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
    const hook = () => (next: () => Promise<void>) => next()

    batch.add('wrap', hook)

    expect(batch.wrap).toEqual([hook])
    expect(batch.request.onRequest).toEqual([])
  })
})

describe('closeHooks', () => {
  it('gives the onClose hooks last added first, each with the kit of its batch', async () => {
    const kits = [{}, {}] as HTTPSetupContext[]
    const seen: [name: string, kit: HTTPSetupContext][] = []
    const [one, two] = kits.map(kit => new HookBatch(kit)) as [HookBatch, HookBatch]
    one.add('onClose', kit => void seen.push(['a', kit]))
    one.add('onClose', kit => void seen.push(['b', kit]))
    two.add('onClose', kit => void seen.push(['c', kit]))
    two.add('onClose', kit => void seen.push(['d', kit]))

    for (const hook of closeHooks([one, two])) {
      await hook()
    }

    expect(seen.map(([name]) => name)).toEqual(['d', 'c', 'b', 'a'])
    // By identity: two empty kits are equal by value.
    expect(seen.map(([, kit]) => kits.indexOf(kit))).toEqual([1, 1, 0, 0])
  })
})
