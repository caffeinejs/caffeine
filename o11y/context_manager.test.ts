import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'

import { contextKey, ExecutionContext } from '@caffeinejs/di'
import { createContextKey, ROOT_CONTEXT, type Context } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'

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

  describe('bind() on an event emitter', () => {
    type Add = 'on' | 'addListener' | 'once' | 'prependListener' | 'prependOnceListener'

    it.each<Add>(['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'])(
      'runs a listener added with %s afterwards in the bound context, outside any frame',
      method => {
        const { manager } = attached()
        const ctx = ctxOf(1)
        const emitter = manager.bind(ctx, new EventEmitter())
        let seen: Context | undefined

        emitter[method]('e', () => {
          seen = manager.active()
        })
        emitter.emit('e')

        expect(seen).toBe(ctx)
      },
    )

    it.each<Add>(['prependListener', 'prependOnceListener'])('puts a listener added with %s first', method => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())
      const order: string[] = []

      emitter.on('e', () => void order.push('first'))
      emitter[method]('e', () => void order.push('prepended'))
      emitter.emit('e')

      expect(order).toEqual(['prepended', 'first'])
    })

    it.each<Add>(['on', 'once'])('removes a listener added with %s by its original function', method => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())
      const listener = vi.fn()

      emitter[method]('e', listener)
      emitter.removeListener('e', listener)
      emitter.emit('e')

      expect(listener).not.toHaveBeenCalled()
      expect(emitter.listenerCount('e')).toBe(0)
    })

    it('lists the original functions', () => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())
      const first = (): void => undefined
      const second = (): void => undefined

      emitter.on('e', first)
      emitter.once('e', second)

      expect(emitter.listeners('e')).toEqual([first, second])
    })

    it('runs a once listener once, even when an earlier listener emits the same event again', () => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())
      const listener = vi.fn()
      let depth = 0

      emitter.on('e', () => {
        if (depth++ === 0) {
          emitter.emit('e')
        }
      })
      emitter.once('e', listener)
      emitter.emit('e')

      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('runs a raw once listener called directly with the emitter as this, and removes it', () => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())
      const listener = vi.fn()

      emitter.once('e', listener)
      ;(emitter.rawListeners('e')[0] as () => void)()

      expect(listener.mock.contexts[0]).toBe(emitter)
      expect(emitter.listenerCount('e')).toBe(0)
    })

    it.each<Add>(['on', 'once'])('refuses a listener that is not a function, added with %s', method => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())

      expect(() => emitter[method]('e', 1 as never)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    })

    // A subclass may add through another of its own methods: its own method still decides, and the listener is
    // wrapped once and added once.
    it('adds a listener once through an emitter whose own method adds through another', () => {
      class Delegating extends EventEmitter {
        override on(event: string | symbol, listener: (...args: any[]) => void): this {
          return this.addListener(`${String(event)}:delegated`, listener)
        }
      }
      const { manager } = attached()
      const ctx = ctxOf(1)
      const emitter = manager.bind(ctx, new Delegating())
      const listener = vi.fn(() => manager.active())

      emitter.on('e', listener)
      emitter.emit('e:delegated')

      expect(emitter.listenerCount('e')).toBe(0)
      expect(emitter.listenerCount('e:delegated')).toBe(1)
      expect(listener).toHaveReturnedWith(ctx)
      emitter.removeListener('e:delegated', listener)
      expect(emitter.listenerCount('e:delegated')).toBe(0)
    })

    it.each<Add>(['once', 'prependOnceListener'])('runs a raw listener added again with %s once', method => {
      const { manager } = attached()
      const emitter = manager.bind(ctxOf(1), new EventEmitter())
      const listener = vi.fn()
      emitter.on('persistent', listener)
      const raw = emitter.rawListeners('persistent')[0] as () => void

      emitter[method]('single', raw)
      emitter.emit('single')
      emitter.emit('single')

      expect(listener).toHaveBeenCalledTimes(1)
      expect(emitter.listenerCount('single')).toBe(0)
    })

    // Two applications' managers can both be handed one emitter: the first binding wins for both.
    it('keeps the first binding when another manager binds the emitter too', () => {
      const { manager, storage } = attached()
      const other = new FrameContextManager()
      other[kAttachStorage](storage)
      const first = ctxOf(1)
      const emitter = other.bind(ctxOf(2), manager.bind(first, new EventEmitter()))
      const listener = vi.fn(() => manager.active())

      emitter.on('e', listener)
      emitter.emit('e')
      emitter.off('e', listener)
      emitter.emit('e')

      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveReturnedWith(first)
    })

    it('keeps the context of the first bind', () => {
      const { manager } = attached()
      const first = ctxOf(1)
      const emitter = manager.bind(first, new EventEmitter())
      manager.bind(ctxOf(2), emitter)
      let seen: Context | undefined

      emitter.on('e', () => {
        seen = manager.active()
      })
      emitter.emit('e')

      expect(seen).toBe(first)
    })
  })
})
