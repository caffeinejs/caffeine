import { describe, it, expect, vi } from 'vitest'

import { RequestScopeContext } from './request_context.js'

describe('RequestScopeContext', function () {
  it('should report itself destroyed and run each hook once across repeated destroy() calls', async function () {
    const cb = vi.fn()
    const context = new RequestScopeContext()
    const instance = {}

    context.set(1, instance)
    context.registerDestroy(1, instance, cb)

    expect(context.destroyed).toBe(false)

    await context.destroy()
    await context.destroy()

    expect(context.destroyed).toBe(true)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith(instance)
    expect(context.get(1)).toBeUndefined()
  })

  it('should stay destroyed when it held no instances', async function () {
    const context = new RequestScopeContext()

    await context.destroy()

    expect(context.destroyed).toBe(true)
  })

  // A dependency has to still be usable while the hook of whatever depends on it runs, so the instance
  // created last is the first one destroyed.
  it('should destroy in reverse creation order, one hook at a time', async function () {
    const order: string[] = []
    const context = new RequestScopeContext()

    context.registerDestroy(1, { name: 'repo' }, async () => {
      order.push('repo:start')
      await Promise.resolve()
      order.push('repo:end')
    })
    context.registerDestroy(2, { name: 'service' }, async () => {
      order.push('service:start')
      await Promise.resolve()
      order.push('service:end')
    })

    await context.destroy()

    expect(order).toEqual(['service:start', 'service:end', 'repo:start', 'repo:end'])
  })

  // Two bindings can hand back the same object. Closing the resource twice is what the identity check exists
  // to prevent.
  it('should run one hook per instance when two bindings share it', async function () {
    const shared = { closed: 0 }
    const context = new RequestScopeContext()

    context.registerDestroy(1, shared, s => {
      s.closed++
    })
    context.registerDestroy(2, shared, s => {
      s.closed++
    })

    await context.destroy()

    expect(shared.closed).toBe(1)
  })

  it('should keep a hook per value when the instances are primitives', async function () {
    const seen: number[] = []
    const context = new RequestScopeContext()

    context.registerDestroy(1, 8080, v => void seen.push(v))
    context.registerDestroy(2, 8080, v => void seen.push(v))

    await context.destroy()

    expect(seen).toEqual([8080, 8080])
  })

  it('should run every remaining hook when one throws and report the failures together', async function () {
    const after = vi.fn()
    const context = new RequestScopeContext()

    context.registerDestroy(1, { name: 'first-created' }, after)
    context.registerDestroy(2, { name: 'last-created' }, () => {
      throw new Error('boom')
    })

    await expect(context.destroy()).rejects.toThrow(AggregateError)
    expect(after).toHaveBeenCalledTimes(1)
    expect(context.destroyed).toBe(true)
  })

  // A request that resolved nothing with a hook needs no promise to end.
  it('destroys at once, with nothing to wait for, when no hook was registered', function () {
    const context = new RequestScopeContext()
    context.set(1, {})

    expect(context.destroy()).toBe(undefined)
    expect(context.destroyed).toBe(true)
    expect(context.get(1)).toBe(undefined)
  })

  it('returns a promise that settles after a synchronous hook ran', async function () {
    const order: string[] = []
    const context = new RequestScopeContext()
    const instance = {}
    context.registerDestroy(1, instance, () => {
      order.push('hook')
    })

    const ending = context.destroy()
    order.push('returned')
    await ending

    expect(ending).toBeInstanceOf(Promise)
    expect(order).toEqual(['hook', 'returned'])
  })

  it('returns nothing from a second destroy', async function () {
    const context = new RequestScopeContext()
    context.registerDestroy(1, {}, () => undefined)

    await context.destroy()

    expect(context.destroy()).toBe(undefined)
  })
})
