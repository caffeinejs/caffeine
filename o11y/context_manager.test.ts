import { AsyncLocalStorage } from 'node:async_hooks'

import { contextKey, ExecutionContext } from '@caffeinejs/di'
import { createContextKey, ROOT_CONTEXT, type Context } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'

import { FrameContextManager, kAddAmbient, kAttachStorage } from './context_manager.js'

const kValue = createContextKey('t')

function ctxOf(n: number): Context {
  return ROOT_CONTEXT.setValue(kValue, n)
}

function attached(): { manager: FrameContextManager; storage: AsyncLocalStorage<ExecutionContext> } {
  const storage = new AsyncLocalStorage<ExecutionContext>()
  const manager = new FrameContextManager()
  manager[kAttachStorage](storage)

  return { manager, storage }
}

describe('FrameContextManager', () => {
  it('is ROOT_CONTEXT outside every frame', () => {
    const { manager } = attached()

    expect(manager.active()).toBe(ROOT_CONTEXT)
  })

  it('keeps a context active across an await inside with()', async () => {
    const { manager } = attached()
    const ctx = ctxOf(1)

    const seen = await manager.with(ctx, async () => {
      await Promise.resolve()
      return manager.active()
    })

    expect(seen).toBe(ctx)
  })

  it('restores the outer context once with() returns', () => {
    const { manager } = attached()
    const a = ctxOf(1)
    const b = ctxOf(2)

    const [inner, after] = manager.with(a, () => {
      const seen = manager.with(b, () => manager.active())
      return [seen, manager.active()]
    })

    expect(inner).toBe(b)
    expect(after).toBe(a)
  })

  it("opens its frame over the caller's, so the caller's slots stay readable", () => {
    const { manager, storage } = attached()
    const key = contextKey<string>('caller')

    const value = storage.run(ExecutionContext.ROOT.with(key, 'v'), () =>
      manager.with(ctxOf(1), () => storage.getStore()?.get(key)),
    )

    expect(value).toBe('v')
  })

  it('calls the callback with thisArg and the arguments, and returns its result', () => {
    const { manager } = attached()
    const self = { name: 'self' }
    const calls: unknown[][] = []

    const result = manager.with(
      ctxOf(1),
      function (this: typeof self, a: number, b: string) {
        calls.push([this, a, b])
        return 'result'
      },
      self,
      1,
      'two',
    )

    expect(result).toBe('result')
    expect(calls.length).toBe(1)
    expect(calls[0]?.[0]).toBe(self)
    expect(calls[0]?.slice(1)).toEqual([1, 'two'])
  })

  it('falls back to the ambient context of a frame, and an inner with() wins over it', () => {
    const { manager, storage } = attached()
    const slot = contextKey<boolean>('ambient')
    const amb = ctxOf(1)
    const ctx = ctxOf(2)
    manager[kAddAmbient](frame => (frame.get(slot) === true ? amb : undefined))

    const [inFrame, inWith] = storage.run(ExecutionContext.ROOT.with(slot, true), () => [
      manager.active(),
      manager.with(ctx, () => manager.active()),
    ])
    const elsewhere = storage.run(ExecutionContext.ROOT, () => manager.active())

    expect(inFrame).toBe(amb)
    expect(inWith).toBe(ctx)
    expect(elsewhere).toBe(ROOT_CONTEXT)
  })

  it('bind() runs a function in the bound context and leaves a non-function alone', () => {
    const { manager } = attached()
    const ctx = ctxOf(1)
    const obj = { not: 'a function' }

    const bound = manager.bind(ctx, () => manager.active())

    expect(bound()).toBe(ctx)
    expect(manager.bind(ctx, obj)).toBe(obj)
  })

  it('carries nothing before a storage is attached', () => {
    const manager = new FrameContextManager()

    expect(manager.with(ctxOf(1), () => manager.active())).toBe(ROOT_CONTEXT)
  })

  it('enable() and disable() return the manager', () => {
    const { manager } = attached()

    expect(manager.enable()).toBe(manager)
    expect(manager.disable()).toBe(manager)
  })
})
