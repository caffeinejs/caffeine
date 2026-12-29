import { notNil } from './internal/util/assert/index.js'
import { token } from './key.js'

declare const kContextKeyType: unique symbol

/**
 * Attaches the value type to a {@link ContextKey} without widening: a `ContextKey<string>` is not a `ContextKey<string
 * | number>`.
 */
export interface ContextKeyBrand<in out T> {
  // Taken and returned, so the brand is invariant structurally too: `in out` alone does not hold through
  // `symbol & …`.
  readonly [kContextKeyType]: (value: T) => T
}

/**
 * A slot of an {@link ExecutionContext}, typed by the value it holds. Create one with {@link contextKey}.
 */
export type ContextKey<T> = symbol & ContextKeyBrand<T>

/**
 * Creates a {@link ContextKey}. Two calls with the same description make two distinct slots.
 */
export function contextKey<T>(description: string): ContextKey<T> {
  return Symbol(description) as ContextKey<T>
}

/**
 * The slots an asynchronous continuation carries in a {@link ContextStorage}. {@link ExecutionContext.with} makes a new
 * context, while {@link ExecutionContext.remove} changes every context that shares the slot.
 */
export class ExecutionContext {
  /** The context with no slot set. */
  static readonly ROOT: ExecutionContext = new ExecutionContext(undefined, undefined, undefined)

  readonly #key: symbol | undefined
  #value: unknown
  readonly #parent: ExecutionContext | undefined

  private constructor(key: symbol | undefined, value: unknown, parent: ExecutionContext | undefined) {
    this.#key = key
    this.#value = value
    this.#parent = parent
  }

  /** The value of `key` in this context, `undefined` when it is unset. */
  get<T>(key: ContextKey<T>): T | undefined {
    if (this.#key === key) {
      return this.#value as T
    }
    for (let slot = this.#parent; slot !== undefined; slot = slot.#parent) {
      if (slot.#key === key) {
        return slot.#value as T
      }
    }
    return undefined
  }

  /** Makes a context with `key` set to `value`. This one is left as it was. */
  with<T>(key: ContextKey<T>, value: T): ExecutionContext {
    // The newest slot is the one set again by nested work, such as a span inside a span.
    if (this.#key === key) {
      return new ExecutionContext(key, value, this.#parent)
    }

    let held = this.#parent
    while (held !== undefined && held.#key !== key) {
      held = held.#parent
    }
    if (held === undefined) {
      return new ExecutionContext(key, value, this)
    }

    // A key sits on the chain once, so the chain is never longer than the number of distinct keys. The slots set since
    // `held` are carried over, in any order.
    let rest = new ExecutionContext(this.#key, this.#value, held.#parent)
    for (let slot = this.#parent!; slot !== held; slot = slot.#parent!) {
      rest = new ExecutionContext(slot.#key, slot.#value, rest)
    }
    return new ExecutionContext(key, value, rest)
  }

  /** Empties the slot of `key` in place, here and in every context that shares it. */
  remove<T>(key: ContextKey<T>): void {
    if (this.#key === key) {
      this.#value = undefined
      return
    }
    for (let slot = this.#parent; slot !== undefined; slot = slot.#parent) {
      if (slot.#key === key) {
        slot.#value = undefined
        return
      }
    }
  }
}

/**
 * Carries an {@link ExecutionContext} along asynchronous continuations; an `AsyncLocalStorage` is one. To keep the
 * caller's slots, such as the request scope, build a frame on `getStore() ?? ExecutionContext.ROOT`, not on `ROOT`
 * alone.
 */
export interface ContextStorage {
  /** Runs `fn` with `context` as the store of every continuation it starts. */
  run<R>(context: ExecutionContext, fn: () => R): R

  /** The context of the current continuation, `undefined` outside every `run`. */
  getStore(): ExecutionContext | undefined
}

/** The key that injects the container's {@link ContextStorage}. */
export const ContextStorage = token<ContextStorage>(Symbol.for('@caffeinejs/di:context-storage'))

/** Makes the {@link ContextStorage} of one container. */
export type ContextStorageFactory = () => ContextStorage

let factory: ContextStorageFactory | undefined

/**
 * Sets what makes the {@link ContextStorage} of each container constructed from now on. The Node.js entry of the
 * package sets one itself.
 */
export function bindContextStorageFactory(contextStorageFactory: ContextStorageFactory): void {
  factory = notNil(contextStorageFactory, 'Parameter contextStorageFactory must not be null or undefined')
}

/** A storage from the registered factory, `undefined` when none is registered. */
export function newContextStorage(): ContextStorage | undefined {
  return factory?.()
}
