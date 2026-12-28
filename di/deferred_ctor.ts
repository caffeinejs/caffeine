import { InjectionToken } from './key.js'

interface Deferred {
  // Resolves it when it is not yet.
  target(): unknown
  onResolved(then: (target: unknown) => void): void
}

const Same = function (value: object) {
  return value
} as unknown as new (value: object) => object

// Tells a deferred injection from any other function through a private field, which no trap of a proxy sees.
class DeferredMark extends Same {
  readonly #deferred: Deferred

  constructor(proxy: object, deferred: Deferred) {
    super(proxy)
    this.#deferred = deferred
  }

  static of(value: unknown): Deferred | undefined {
    return typeof value === 'function' && #deferred in value ? value.#deferred : undefined
  }
}

/**
 * What a deferred injection stands for, resolved when it is not yet, or `value` itself when it is no deferred injection.
 */
export function deferredTarget(value: unknown): unknown {
  const deferred = DeferredMark.of(value)
  return deferred === undefined ? value : deferredTarget(deferred.target())
}

/**
 * Runs `then` with what a deferred injection stands for, once something resolves it. Never, for any other value.
 */
export function onDeferredResolved(value: unknown, then: (target: unknown) => void): void {
  DeferredMark.of(value)?.onResolved(target => {
    if (DeferredMark.of(target) === undefined) {
      then(target)
    } else {
      onDeferredResolved(target, then)
    }
  })
}

/**
 * DeferredCtor wraps a deferred key resolution.
 */
export class DeferredCtor<T> {
  private static readonly _handler: ProxyHandler<() => unknown> = {
    apply: (t, thisArg, args) => Reflect.apply(t() as Function, thisArg, args),
    construct: (t, args, newTarget) => Reflect.construct(t() as any, args, newTarget),
    defineProperty: (t, p, d) => Reflect.defineProperty(t() as object, p, d),
    deleteProperty: (t, p) => Reflect.deleteProperty(t() as object, p),
    get: (t, p, r) => Reflect.get(t() as object, p, r),
    getOwnPropertyDescriptor: (t, p) => Reflect.getOwnPropertyDescriptor(t() as object, p),
    getPrototypeOf: t => Reflect.getPrototypeOf(t() as object),
    has: (t, p) => Reflect.has(t() as object, p),
    isExtensible: t => Reflect.isExtensible(t() as object),
    ownKeys: t => Reflect.ownKeys(t() as object),
    preventExtensions: t => Reflect.preventExtensions(t() as object),
    set: (t, p, v, r) => Reflect.set(t() as object, p, v, r),
    setPrototypeOf: (t, proto) => Reflect.setPrototypeOf(t() as object, proto),
  }

  constructor(private readonly callback: () => InjectionToken<T>) {}

  createProxy(creator: (ctor: InjectionToken<T>) => T): T {
    let init = false
    let value: T
    const waiting: ((target: unknown) => void)[] = []

    const deferredObject = (): T => {
      if (!init) {
        value = creator(this.unwrap())
        init = true
        waiting.splice(0).forEach(then => then(value))
      }
      return value
    }

    // The mark is the proxy itself.
    return new DeferredMark(new Proxy(deferredObject, DeferredCtor._handler), {
      target: deferredObject,
      onResolved: then => {
        if (init) {
          then(value)
        } else {
          waiting.push(then)
        }
      },
    }) as T
  }

  unwrap(): InjectionToken<T> {
    return this.callback()
  }
}
