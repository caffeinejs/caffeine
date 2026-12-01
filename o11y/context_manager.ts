import { contextKey, ExecutionContext, type ContextStorage } from '@caffeinejs/di'
import { context, createContextKey, ROOT_CONTEXT, type Context, type ContextManager } from '@opentelemetry/api'

/** Attaches the storage the manager carries contexts on. Symbol-keyed: the feature calls it, an application does not. */
export const kAttachStorage: unique symbol = Symbol('caffeine.o11y.attachStorage')
/** Adds a source of the context active in a frame that opened none with `with()`. */
export const kAddAmbient: unique symbol = Symbol('caffeine.o11y.addAmbient')

/** The context a frame carries without a `with()` of its own, such as a request's server span; `undefined` for none. */
export type AmbientContext = (frame: ExecutionContext) => Context | undefined

const kProbe = createContextKey('caffeine.o11y.probe')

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
 * callback. `bind()` binds functions; an event emitter is returned as it is.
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
    if (typeof target !== 'function') {
      return target
    }

    const fn = target as (...args: unknown[]) => unknown
    const run = (self: unknown, args: unknown[]): unknown => this.with(context, () => fn.apply(self, args))

    return function bound(this: unknown, ...args: unknown[]): unknown {
      return run(this, args)
    } as T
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
