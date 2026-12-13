import { EventEmitter } from 'node:events'

import { contextKey, ExecutionContext, type ContextStorage } from '@caffeinejs/di'
import { context, createContextKey, ROOT_CONTEXT, type Context, type ContextManager } from '@opentelemetry/api'

/** Attaches the storage the manager carries contexts on. Symbol-keyed: the feature calls it, an application does not. */
export const kAttachStorage: unique symbol = Symbol('caffeine.o11y.attachStorage')
/** Adds a source of the context active in a frame that opened none with `with()`. */
export const kAddAmbient: unique symbol = Symbol('caffeine.o11y.addAmbient')

/** The context a frame carries without a `with()` of its own, such as a request's server span; `undefined` for none. */
export type AmbientContext = (frame: ExecutionContext) => Context | undefined

const kProbe = createContextKey('caffeine.o11y.probe')

// Shared by every manager, so an emitter is bound once, whichever binds it first.
const kBound: unique symbol = Symbol('caffeine.o11y.bound')

type Listener = (...args: unknown[]) => unknown
type Wrapped = Listener & { listener?: Listener }
type AddListener = (event: string | symbol, listener: Listener) => unknown

/** Whether the OpenTelemetry API carries a context at all, and whether `manager` is the one carrying it. */
export function probeManager(manager: ContextManager): { carried: boolean; ours: boolean } {
  return context.with(ROOT_CONTEXT.setValue(kProbe, true), () => ({
    carried: context.active().getValue(kProbe) === true,
    ours: manager.active().getValue(kProbe) === true,
  }))
}

/**
 * An OpenTelemetry context manager that carries the active context on the container's `ContextStorage`, so a request's
 * frame is the only `AsyncLocalStorage` frame the request pays for.
 *
 * Until the container initializes no context is carried: `active()` is `ROOT_CONTEXT` and `with()` only runs its
 * callback. `bind()` binds functions and event emitters: an emitter's listeners added after it run in the context it
 * was first bound to.
 */
export class FrameContextManager implements ContextManager {
  // Its own slot: another manager on the same storage, such as another application's, never reads this one's contexts.
  readonly #key = contextKey<Context>('@caffeinejs/o11y:context')
  #storage: ContextStorage | undefined
  readonly #ambient: AmbientContext[] = []

  active(): Context {
    const frame = this.#storage?.getStore()
    if (frame === undefined) {
      return ROOT_CONTEXT
    }

    const own = frame.get(this.#key)
    if (own !== undefined) {
      return own
    }

    for (const source of this.#ambient) {
      const context = source(frame)
      if (context !== undefined) {
        return context
      }
    }

    return ROOT_CONTEXT
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const storage = this.#storage
    if (storage === undefined) {
      return fn.apply(thisArg, args)
    }

    const frame = (storage.getStore() ?? ExecutionContext.ROOT).with(this.#key, context)
    if (thisArg == null && args.length === 0) {
      return storage.run(frame, fn as () => ReturnType<F>)
    }

    return storage.run(frame, () => fn.apply(thisArg, args))
  }

  bind<T>(context: Context, target: T): T {
    if (target instanceof EventEmitter) {
      return this.#bindEmitter(context, target) as T
    }
    if (typeof target !== 'function') {
      return target
    }

    const fn = target as (...args: unknown[]) => unknown
    const run = (self: unknown, args: unknown[]): unknown => this.with(context, () => fn.apply(self, args))

    return function bound(this: unknown, ...args: unknown[]): unknown {
      return run(this, args)
    } as T
  }

  // Listeners added from now on run in `context`. The first binding wins. Node's removal and `listeners()` find each
  // wrapper through `.listener`, as they do for Node's own `once` wrappers.
  #bindEmitter<E extends EventEmitter>(context: Context, emitter: E): E {
    if (Object.hasOwn(emitter, kBound)) {
      return emitter
    }
    Object.defineProperty(emitter, kBound, { value: context })

    // The emitter's own methods, captured before any is replaced: a stream's `on` keeps its behavior, and a method that
    // adds through another finds that one replaced and hands it the wrapper being added, which goes through as it is.
    const on: AddListener = emitter.on.bind(emitter)
    const addListener: AddListener = emitter.addListener.bind(emitter)
    const prepend: AddListener = emitter.prependListener.bind(emitter)
    const removeListener: AddListener = emitter.removeListener.bind(emitter)
    const wrap = (_event: string | symbol, listener: Listener): Wrapped => {
      const bound: Wrapped = this.bind(context, listener)
      bound.listener = listener
      return bound
    }
    const once = (event: string | symbol, listener: Listener): Wrapped => {
      const bound = this.bind(context, listener)
      let fired = false
      const oneShot: Wrapped = (...args: unknown[]) => {
        if (fired) {
          return undefined
        }
        fired = true
        removeListener(event, oneShot)
        return bound.apply(emitter, args)
      }
      oneShot.listener = listener
      return oneShot
    }
    // The wrapper a registration is adding, for the methods it delegates to.
    let adding: Wrapped | undefined
    const patch = (name: string, add: AddListener, make: (event: string | symbol, listener: Listener) => Wrapped) => {
      const method = (event: string | symbol, listener: Listener): E => {
        // A listener that is not a function reaches Node as it is, which refuses it as it always does.
        if (typeof listener !== 'function' || listener === adding) {
          return add(event, listener) as E
        }
        const outer = adding
        adding = make(event, listener)
        try {
          return add(event, adding) as E
        } finally {
          adding = outer
        }
      }
      Object.defineProperty(emitter, name, { value: method, writable: true, configurable: true })
    }
    patch('on', on, wrap)
    patch('addListener', addListener, wrap)
    patch('prependListener', prepend, wrap)
    patch('once', on, once)
    patch('prependOnceListener', prepend, once)
    return emitter
  }

  enable(): this {
    return this
  }

  disable(): this {
    return this
  }

  [kAttachStorage](storage: ContextStorage | undefined): void {
    this.#storage = storage
  }

  [kAddAmbient](source: AmbientContext): void {
    this.#ambient.push(source)
  }
}
