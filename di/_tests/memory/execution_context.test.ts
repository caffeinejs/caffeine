import { describe, expect, it } from 'vitest'

import { contextKey, ExecutionContext } from '../../context.js'
import { trackForCollection } from './_assert_collected.js'

// Collects until `isCollected` says so, or the budget is spent. Each collection opens a turn of its own: checking a
// `WeakRef` keeps its target alive until the turn it is checked in ends.
async function collected(isCollected: () => boolean): Promise<boolean> {
  const deadline = performance.now() + 10_000
  do {
    await new Promise(resolve => setImmediate(resolve))
    globalThis.gc!()
    if (isCollected()) {
      return true
    }
  } while (performance.now() < deadline)
  return false
}

describe('ExecutionContext memory', { timeout: 30_000 }, () => {
  // Work that reschedules itself from inside its own frame would otherwise keep every value it ever set.
  it('releases a value set again in a context that outlives the one it was set in', async () => {
    const kValue = contextKey<object>('value')
    const kOther = contextKey<string>('other')
    const current = {}
    let isCollected!: () => boolean

    const derive = (): ExecutionContext => {
      const replaced = {}
      isCollected = trackForCollection(replaced)
      return ExecutionContext.ROOT.with(kValue, replaced).with(kOther, 'kept').with(kValue, current)
    }
    const derived = derive()

    expect(await collected(isCollected)).toBe(true)
    expect(derived.get(kValue)).toBe(current)
    expect(derived.get(kOther)).toBe('kept')
  })

  it('releases a value set again at once', async () => {
    const kValue = contextKey<object>('value')
    const current = {}
    let isCollected!: () => boolean

    const derive = (): ExecutionContext => {
      const replaced = {}
      isCollected = trackForCollection(replaced)
      return ExecutionContext.ROOT.with(kValue, replaced).with(kValue, current)
    }
    const derived = derive()

    expect(await collected(isCollected)).toBe(true)
    expect(derived.get(kValue)).toBe(current)
  })

  // A timer that captured a frame keeps that frame: only emptying the slot lets its value go.
  it('lets a removed value be collected while a context made from it lives', async () => {
    const kValue = contextKey<object>('value')
    const kOther = contextKey<number>('other')
    let isCollected!: () => boolean

    const derive = (): { outer: ExecutionContext; inner: ExecutionContext } => {
      const value = {}
      isCollected = trackForCollection(value)
      const outer = ExecutionContext.ROOT.with(kValue, value)
      return { outer, inner: outer.with(kOther, 1) }
    }
    const { outer, inner } = derive()

    outer.remove(kValue)

    expect(await collected(isCollected)).toBe(true)
    expect(inner.get(kOther)).toBe(1)
  })

  // Here for the process: the default stack of a fork, a quarter of a worker thread's, is the one an application has.
  it('reads and sets any slot however many others are set', () => {
    const kFirst = contextKey<string>('first')
    const kLast = contextKey<string>('last')
    const kUnset = contextKey<string>('unset')
    let context = ExecutionContext.ROOT.with(kFirst, 'old')
    for (let i = 0; i < 20_000; i++) {
      context = context.with(contextKey<number>('slot'), i)
    }
    context = context.with(kLast, 'set')
    const read = (from: ExecutionContext): unknown[] => [from.get(kFirst), from.get(kLast), from.get(kUnset)]

    expect(read(context)).toEqual(['old', 'set', undefined])
    expect(read(context.with(kFirst, 'new'))).toEqual(['new', 'set', undefined])
  })
})
