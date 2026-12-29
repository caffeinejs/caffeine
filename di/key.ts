import { DeferredCtor } from './deferred_ctor.js'
import { AbstractCtor, Ctor } from './types.js'

export type Identifier = string | symbol

declare const kTokenType: unique symbol

/** Attaches to a key the type it resolves to. */
export interface TokenBrand<in out T> {
  readonly [kTokenType]: T
}

/**
 * A string or symbol branded with the type it resolves to.
 */
export type NamedToken<T> = (string & TokenBrand<T>) | (symbol & TokenBrand<T>)

type TokenKey<T, K> = [T] extends [never] ? never : unknown extends T ? never : object extends T ? never : K

/**
 * Makes a key that resolves to `T`. Leaving `T` out is a type error, and so is `any`, `unknown`, `object` or a class
 * without members.
 *
 * @example
 * ```ts
 * const kPort = token<number>('port')
 * ```
 */
export function token<T = never>(key: TokenKey<T, string>): string & TokenBrand<T>
export function token<T = never>(key: TokenKey<T, symbol>): symbol & TokenBrand<T>
export function token<T>(key: string | symbol): NamedToken<T> {
  return key as NamedToken<T>
}

/** A class used as a key, which may be abstract or deferred. */
export type TypedKey<T> = Ctor<T> | DeferredCtor<T> | AbstractCtor<T>

/** What a {@link Binding} is registered and looked up by. */
export type InjectionToken<T = unknown> = TypedKey<T> | NamedToken<T>

/**
 * The value the key `K` resolves to.
 */
export type TokenValue<K> = K extends InjectionToken<infer T> ? T : never

export function isNamedKey(dep: unknown): dep is NamedToken<unknown> {
  return (typeof dep === 'string' && dep.length > 0) || typeof dep === 'symbol'
}

export function keyStr(key?: InjectionToken | Identifier): string {
  if (key === undefined) {
    return '(undefined)'
  }

  if (key instanceof DeferredCtor) {
    return keyStr(key.unwrap())
  }

  return typeof key === 'function' ? key.name : key.toString()
}

/**
 * Whether `key` is a container key: a non-empty string, a symbol, a function or a {@link DeferredCtor}. A component
 * that is itself a function reads as a key too.
 */
export function isValidKey<T = unknown>(key: unknown): key is InjectionToken<T> {
  return (
    key !== undefined && key !== null && (isNamedKey(key) || typeof key === 'function' || key instanceof DeferredCtor)
  )
}
