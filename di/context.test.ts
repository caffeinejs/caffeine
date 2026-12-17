import { AsyncLocalStorage } from 'node:async_hooks'

import { describe, expect, it, vi } from 'vitest'

import { CaffeineIoC } from './container.js'
import { bindContextStorageFactory, contextKey, ContextStorage, ExecutionContext } from './context.js'

describe('ExecutionContext', () => {
  // A frame started inside another extends it without changing what the outer frame sees.
  it('reads a slot set by with, and leaves the context it came from as it was', () => {
    const kTenant = contextKey<string>('tenant')
    const inner = ExecutionContext.ROOT.with(kTenant, 'acme')

    expect(inner.get(kTenant)).toBe('acme')
    expect(ExecutionContext.ROOT.get(kTenant)).toBe(undefined)
  })

  it('reads the value set last when a slot is set again', () => {
    const kTenant = contextKey<string>('tenant')

    expect(ExecutionContext.ROOT.with(kTenant, 'outer').with(kTenant, 'inner').get(kTenant)).toBe('inner')
  })

  it('keeps two keys made with one description apart', () => {
    const first = contextKey<string>('tenant')
    const second = contextKey<string>('tenant')
    const context = ExecutionContext.ROOT.with(first, 'a')

    expect(context.get(first)).toBe('a')
    expect(context.get(second)).toBe(undefined)
  })

  it('leaves the outer context and its other slots as they were when a deeper slot is set again', () => {
    const kFirst = contextKey<number | undefined>('first')
    const kSecond = contextKey<number>('second')
    const outer = ExecutionContext.ROOT.with(kFirst, 1).with(kSecond, 2)
    const inner = outer.with(kFirst, undefined)

    expect(inner.get(kFirst)).toBe(undefined)
    expect(inner.get(kSecond)).toBe(2)
    expect(outer.get(kFirst)).toBe(1)
    expect(outer.get(kSecond)).toBe(2)
  })

  it('keeps every other slot, whichever one is set again', () => {
    const kA = contextKey<string>('a')
    const kB = contextKey<string>('b')
    const kC = contextKey<string>('c')
    const outer = ExecutionContext.ROOT.with(kA, 'a').with(kB, 'b').with(kC, 'c')
    const read = (context: ExecutionContext): unknown[] => [context.get(kA), context.get(kB), context.get(kC)]

    expect(read(outer.with(kA, 'new'))).toEqual(['new', 'b', 'c'])
    expect(read(outer.with(kB, 'new'))).toEqual(['a', 'new', 'c'])
    expect(read(outer.with(kC, 'new'))).toEqual(['a', 'b', 'new'])
    expect(read(outer)).toEqual(['a', 'b', 'c'])
  })

  // A frame that async work captured cannot be swapped: emptying its slot is what lets the value go.
  it('remove empties a slot for the context and every context with() made from it', () => {
    const kRequest = contextKey<string>('request')
    const kOther = contextKey<string>('other')
    const outer = ExecutionContext.ROOT.with(kRequest, 'served')
    const inner = outer.with(kOther, 'kept')

    outer.remove(kRequest)

    expect(outer.get(kRequest)).toBe(undefined)
    expect(inner.get(kRequest)).toBe(undefined)
    expect(inner.get(kOther)).toBe('kept')
  })

  it('remove through a context made from it empties the shared slot', () => {
    const kRequest = contextKey<string>('request')
    const kOther = contextKey<string>('other')
    const outer = ExecutionContext.ROOT.with(kRequest, 'served')
    const inner = outer.with(kOther, 'kept')

    inner.remove(kRequest)

    expect(outer.get(kRequest)).toBe(undefined)
  })

  it('remove of a key the context does not hold changes nothing', () => {
    const kRequest = contextKey<string>('request')
    const kUnset = contextKey<string>('unset')
    const context = ExecutionContext.ROOT.with(kRequest, 'served')

    context.remove(kUnset)

    expect(context.get(kRequest)).toBe('served')
  })

  // `with()` copies the slots set after a key it sets again: the copy is that context's own.
  it('a context with() made by setting an earlier key again keeps its copy', () => {
    const kA = contextKey<string>('a')
    const kB = contextKey<string>('b')
    const outer = ExecutionContext.ROOT.with(kA, 'a').with(kB, 'b')
    const copied = outer.with(kA, 'again')

    outer.remove(kB)

    expect(outer.get(kB)).toBe(undefined)
    expect(copied.get(kB)).toBe('b')
  })
})

describe('bindContextStorageFactory', () => {
  // A container takes the factory once, when it is constructed: one built before has none.
  it('gives each container constructed after it a storage of its own', async () => {
    const before = new CaffeineIoC({ decorators: false })
    bindContextStorageFactory(() => new AsyncLocalStorage<ExecutionContext>())
    const a = new CaffeineIoC({ decorators: false })
    const b = new CaffeineIoC({ decorators: false })
    await Promise.all([before.init(), a.init(), b.init()])

    expect(before.has(ContextStorage)).toBe(false)
    expect(a.get(ContextStorage)).toBeInstanceOf(AsyncLocalStorage)
    expect(a.get(ContextStorage)).not.toBe(b.get(ContextStorage))
  })
})

describe('ContextStorage', () => {
  // A package that loads its own copy of this one still injects the binding the container made.
  it('is one token across loaded copies of the package', async () => {
    vi.resetModules()
    const copy = await import('./context.js')

    expect(copy.ExecutionContext).not.toBe(ExecutionContext)
    expect(copy.ContextStorage).toBe(ContextStorage)
  })
})
