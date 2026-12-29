import { DeferredCtor } from './deferred_ctor.js'
import { ErrMissingInjectionKey } from './errors.js'
import { BuiltInResolvers } from './injection_resolver.js'
import { errMessage } from './internal/util/errutil/index.js'
import { InjectionToken, isValidKey } from './key.js'
import type { Provider } from './provider.js'
import type { Annotation } from './reflect.js'

declare const kInjectionResult: unique symbol

/** Marks a value as an injection descriptor rather than a nested spec. {@link defineInjection} sets it. */
export const kInjectionDescriptor: unique symbol = Symbol('@caffeinejs/di:injection-descriptor')

/**
 * What to look up for an injection, and the resolvers it goes through. `T` is the value the consumer receives, not the
 * one of the key.
 */
export type InjectionDescriptor<T = unknown> = {
  key?: InjectionToken<any>

  /** Asks for the bindings that carry this label. Read only without a `key`. */
  label?: symbol

  /** Asks for the bindings whose class carries this annotation. Read only without a `key` or a `label`. */
  annotation?: symbol | Annotation<unknown, never>

  /** Whether the dependency may be missing. */
  optional?: boolean

  /**
   * The resolvers the injection goes through, the first one outermost. The one that decides the value runs last,
   * wherever it is declared.
   */
  resolvers?: readonly InjectionResolverRef[]

  readonly [kInjectionResult]?: T
}

/**
 * A resolver an injection goes through: the name given to `bindResolver`, and the arguments its factory receives.
 */
export type InjectionResolverRef = {
  name: symbol
  args?: unknown
}

/** The parsed form of an {@link ObjectInjectionSpec}. */
export interface ObjectInjections {
  children: Record<string | symbol, ObjectInjection>
}

/** One property of an {@link ObjectInjections}. */
export type ObjectInjection = InjectionDescriptor | ObjectInjections

/** A dependency: a key, or what an `$i` helper returns. */
export type Injection<T = unknown> = InjectionToken<T> | InjectionDescriptor<T>

/** What an `$i` helper returns. A helper for a custom resolver makes one with {@link defineInjection}. */
export type InjectionResult<T> = InjectionDescriptor<T> & {
  readonly [kInjectionResult]: T
  readonly [kInjectionDescriptor]: true
}

/**
 * One injection per parameter, in order: a token, or what an `$i` helper returns. `$i.optional(X)` fits only a
 * parameter that accepts `undefined`.
 */
export type InjectionsFor<A extends readonly unknown[]> = {
  [K in keyof A]: InjectionToken<A[K]> | InjectionResult<A[K]>
}

/**
 * The value produced when `I` is resolved: the instance of a token, or the
 * encoded result type of an {@link InjectionDescriptor}.
 */
export type ResolveInjection<I> =
  I extends InjectionToken<infer T>
    ? T
    : I extends { readonly [kInjectionResult]: infer T }
      ? T
      : I extends InjectionDescriptor<infer T>
        ? T
        : never

/**
 * What `T` becomes once it is collected: a {@link Provider} stays on the outside, and its `get()` returns the array.
 */
type CollectedInjection<T> = T extends Provider<infer U> ? Provider<U[]> : T[]

/** What `T` becomes once it is optional: a {@link Provider} stays, and its `get()` may return `undefined`. */
type OptionalInjection<T> = T extends Provider<infer U> ? Provider<U | undefined> : T | undefined

/** What `$i.object` takes: each property is a token, what an `$i` helper returns, or a nested spec. */
export type ObjectInjectionSpec = {
  [prop: string | symbol]: InjectionToken<any> | InjectionResult<any> | ObjectInjectionSpec
}

/** The object `$i.object` injects for the spec `S`. */
export type InjectedOf<S> = { [K in keyof S]: InjectedField<S[K]> }

/**
 * Whether the descriptor names the given resolver.
 */
export function namesResolver(descriptor: InjectionDescriptor<any>, name: symbol): boolean {
  return descriptor.resolvers?.some(resolver => resolver.name === name) ?? false
}

/**
 * The arguments carried by the given resolver, or `undefined` when the descriptor does not name it.
 */
export function resolverArgs(descriptor: InjectionDescriptor<any>, name: symbol): unknown {
  return descriptor.resolvers?.find(resolver => resolver.name === name)?.args
}

/**
 * Whether the descriptor asks for the bindings carrying a label or an annotation, which is always a collection.
 */
function selectsMembers({ key, label, annotation }: InjectionDescriptor<any>): boolean {
  return (key === undefined || key === null) && (label !== undefined || annotation !== undefined)
}

/** Whether the descriptor resolves to a collection rather than to one instance. */
export function collectsMany(descriptor: InjectionDescriptor<any>): boolean {
  return (
    selectsMembers(descriptor) ||
    namesResolver(descriptor, BuiltInResolvers.MANY) ||
    namesResolver(descriptor, BuiltInResolvers.MAP)
  )
}

function withResolvers<T>(descriptor: InjectionDescriptor<any>, ...added: InjectionResolverRef[]): InjectionResult<T> {
  return encode({ ...descriptor, resolvers: [...(descriptor.resolvers ?? []), ...added] })
}

function encode<T>(descriptor: InjectionDescriptor<any>): InjectionResult<T> {
  // Non-enumerable: the mark is not data, so it stays out of deep-equality, `Object.entries` and any dump of a
  // descriptor. A spread therefore drops it, which is why every helper ends by encoding rather than by spreading.
  return Object.defineProperty(descriptor, kInjectionDescriptor, { value: true }) as InjectionResult<T>
}

/**
 * Marks a descriptor as an injection that resolves to `T`. A helper for a resolver bound with `bindResolver` returns
 * it, so that it is accepted wherever the `$i` helpers are.
 *
 * @example
 * ```ts
 * const kThing = Symbol('my-package:resolver.thing')
 * bindResolver(kThing, thingResolver, { terminal: true })
 *
 * export function thing<T>(key: InjectionToken<T>, arg: string): InjectionResult<Thing<T>> {
 *   return defineInjection({ key, resolvers: [{ name: kThing, args: arg }] })
 * }
 * ```
 */
export function defineInjection<T>(descriptor: InjectionDescriptor<any>): InjectionResult<T> {
  return encode(descriptor)
}

type InjectedField<V> =
  V extends InjectionToken<infer T>
    ? T
    : V extends { readonly [kInjectionDescriptor]: true; readonly [kInjectionResult]: infer T }
      ? T
      : V extends object
        ? InjectedOf<V>
        : never

/** Injects the bindings of a key as an array, empty when there is none. */
function allOf<K extends InjectionToken<any> | InjectionResult<any>>(
  keyOrDescriptor: K,
): InjectionResult<CollectedInjection<ResolveInjection<K>>> {
  if (typeof keyOrDescriptor === 'object' && keyOrDescriptor !== null) {
    const descriptor = keyOrDescriptor as InjectionDescriptor

    if (!isValidKey(descriptor.key)) {
      throw new ErrMissingInjectionKey(
        errMessage(`Cannot call 'allOf': descriptor does not have a valid key`)
          .solutions(
            `Pass a key directly or use an injection function that resolves to a key, e.g. allOf(optional(key))`,
            `A circular module import may have caused the key to be undefined at declaration time — use allOf(defer(() => ClassName)) to defer resolution`,
          )
          .reference('@caffeinejs/di', ErrMissingInjectionKey)
          .build(),
      )
    }

    // Already collecting: asking for it twice is the same request, not a second one to conflict with.
    return namesResolver(descriptor, BuiltInResolvers.MANY)
      ? encode({ ...descriptor })
      : withResolvers(descriptor, { name: BuiltInResolvers.MANY })
  }

  if (keyOrDescriptor == null) {
    throw new ErrMissingInjectionKey(
      errMessage(`Cannot call 'allOf': key is null or undefined`)
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  return encode({ key: keyOrDescriptor as InjectionToken, resolvers: [{ name: BuiltInResolvers.MANY }] })
}

/**
 * Injects the bindings of a key as an array sorted by `@Order`: the lowest comes first, and those without an order
 * last.
 */
function ordered<K extends InjectionToken<any> | InjectionResult<any>>(
  keyOrDescriptor: K,
): InjectionResult<CollectedInjection<ResolveInjection<K>>> {
  if (typeof keyOrDescriptor === 'object' && keyOrDescriptor !== null) {
    const descriptor = keyOrDescriptor as InjectionDescriptor

    if (!isValidKey(descriptor.key)) {
      throw new ErrMissingInjectionKey(
        errMessage(`Cannot call 'ordered': descriptor does not have a valid key`)
          .solutions(
            `Pass a key directly or use an injection function that resolves to a key, e.g. ordered(optional(key))`,
            `A circular module import may have caused the key to be undefined at declaration time — use ordered(defer(() => ClassName)) to defer resolution`,
          )
          .reference('@caffeinejs/di', ErrMissingInjectionKey)
          .build(),
      )
    }

    return namesResolver(descriptor, BuiltInResolvers.MANY)
      ? withResolvers(descriptor, { name: BuiltInResolvers.SORT })
      : withResolvers(descriptor, { name: BuiltInResolvers.SORT }, { name: BuiltInResolvers.MANY })
  }

  if (keyOrDescriptor == null) {
    throw new ErrMissingInjectionKey(
      errMessage(`Cannot call 'ordered': key is null or undefined`)
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  return encode({
    key: keyOrDescriptor as InjectionToken,
    resolvers: [{ name: BuiltInResolvers.SORT }, { name: BuiltInResolvers.MANY }],
  })
}

/** Injects the named bindings of a key as a `Map`, by name. */
function mapped<K extends InjectionToken<any>>(key: K): InjectionResult<Map<string, ResolveInjection<K>>> {
  if (key == null) {
    throw new ErrMissingInjectionKey(
      errMessage(`Cannot call 'mapped': key is null or undefined`)
        .solutions(
          `A circular module import may have caused the key to be undefined at declaration time — use mapped(defer(() => ClassName)) to defer resolution`,
          `Verify that the key is correctly imported`,
        )
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  return encode({ key, resolvers: [{ name: BuiltInResolvers.MAP }] })
}

/** Injects the bindings that carry `label`, sorted by `@Order`; nothing checks that they are a `T`. */
function labeled<T = unknown>(label: symbol): InjectionResult<T[]> {
  if (label == null) {
    throw new ErrMissingInjectionKey(
      errMessage(`Cannot call 'labeled': label is null or undefined`)
        .solutions(`Verify that the label is correctly imported`)
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  return encode({ label, resolvers: [{ name: BuiltInResolvers.SORT }, { name: BuiltInResolvers.MANY }] })
}

/**
 * Injects the components whose class carries `annotation`, on the class or on a member, sorted by `@Order`; nothing
 * checks that they are a `T`.
 */
function annotated<T = unknown>(annotation: symbol | Annotation<unknown, never>): InjectionResult<T[]> {
  if (annotation == null) {
    throw new ErrMissingInjectionKey(
      errMessage(`Cannot call 'annotated': annotation is null or undefined`)
        .solutions(`Verify that the annotation is correctly imported`)
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  return encode({ annotation, resolvers: [{ name: BuiltInResolvers.SORT }, { name: BuiltInResolvers.MANY }] })
}

/** Injects a key that is read only when it is needed, to break a circular dependency or import. */
function defer<K extends InjectionToken<any>>(keyFn: () => K): InjectionResult<ResolveInjection<K>> {
  return encode({ key: new DeferredCtor(keyFn), resolvers: [] })
}

/** Marks a dependency as optional: `init()` does not fail when it is missing. */
function optional<K extends InjectionToken<any> | InjectionResult<any>>(
  keyOrDescriptor: K,
): InjectionResult<OptionalInjection<ResolveInjection<K>>> {
  if (isValidKey(keyOrDescriptor)) {
    return encode({ key: keyOrDescriptor as InjectionToken, optional: true, resolvers: [] })
  }

  const descriptor = keyOrDescriptor as InjectionDescriptor

  if (descriptor.resolvers === undefined && !isValidKey(descriptor.key) && !selectsMembers(descriptor)) {
    throw new ErrMissingInjectionKey(
      errMessage(
        `Cannot mark injection as optional: descriptor does not have a valid key.\nKey must be a string, symbol or class reference, got ${typeof descriptor.key}`,
      )
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  return encode({ ...descriptor, optional: true })
}

/**
 * Injects an object whose properties are keys, `$i` helpers or nested specs, each resolved when it is read.
 *
 * @example
 * ```ts
 * @Injectable([$i.object({ movies: MovieService, users: $i.optional(UserService) })])
 * class MovieController {
 *   constructor(readonly deps: { movies: MovieService; users: UserService | undefined }) {}
 * }
 * ```
 */
function object<const S extends ObjectInjectionSpec>(spec: S): InjectionResult<InjectedOf<S>> {
  return encode({ resolvers: [{ name: BuiltInResolvers.OBJECT, args: parseObjectSpec(spec) }] })
}

/**
 * Injects a {@link Provider} that resolves the dependency on every `get()`, so a singleton can use a shorter-lived one.
 */
function provide<K extends InjectionToken<any> | InjectionResult<any>>(
  keyOrDescriptor: K,
): InjectionResult<Provider<ResolveInjection<K>>> {
  if (keyOrDescriptor == null) {
    throw new ErrMissingInjectionKey(
      errMessage(`Cannot call 'provide': key is null or undefined`)
        .solutions(
          `A circular module import may have caused the key to be undefined at declaration time — use provide(defer(() => ClassName)) to defer resolution`,
          `Verify that the key is correctly imported`,
        )
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  if (isValidKey(keyOrDescriptor)) {
    return encode({ key: keyOrDescriptor as InjectionToken, resolvers: [{ name: BuiltInResolvers.PROVIDER }] })
  }

  const descriptor = keyOrDescriptor as InjectionDescriptor

  if (!descriptor.resolvers?.length && !isValidKey(descriptor.key) && !selectsMembers(descriptor)) {
    throw new ErrMissingInjectionKey(
      errMessage(
        `Cannot call 'provide': descriptor does not have a valid key.\nKey must be a string, symbol or class reference, got ${typeof descriptor.key}`,
      )
        .reference('@caffeinejs/di', ErrMissingInjectionKey)
        .build(),
    )
  }

  // First, so it wraps whatever the descriptor's own resolvers give.
  return encode({ ...descriptor, resolvers: [{ name: BuiltInResolvers.PROVIDER }, ...(descriptor.resolvers ?? [])] })
}

/** Injects a constant value. */
function just<T>(value: T): InjectionResult<T> {
  return encode({ resolvers: [{ name: BuiltInResolvers.VALUE, args: value }] })
}

function config<T = unknown, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionResult<R> {
  return encode({
    resolvers: [{ name: BuiltInResolvers.CONFIG, args: { access, defaultValue } }],
  })
}

function liveConfig<T = unknown, R = any>(
  access: ((provider: T) => R) | string,
  defaultValue?: R,
): InjectionResult<Provider<R>> {
  return encode({
    resolvers: [{ name: BuiltInResolvers.LIVE_CONFIG, args: { access, defaultValue } }],
  })
}

/** Applies injection functions to one key, each wrapping the ones before it. */
function compose(
  key: InjectionToken<any>,
  ...fns: Array<(key: InjectionToken<any>) => InjectionDescriptor<any>>
): InjectionResult<any> {
  return encode(
    fns.reduce((acc, fn) => {
      const next = fn(key)

      // Resolvers accumulate rather than replace: a spread would keep only the last function's chain, which is the
      // opposite of composing. The later function's go first, which is what wraps the earlier ones.
      return { ...acc, ...next, resolvers: [...(next.resolvers ?? []), ...(acc.resolvers ?? [])] }
    }, {} as InjectionDescriptor),
  )
}

// The mark `encode` stamps, which is also the one `InjectedField` tests — so a value in a spec cannot be a
// descriptor to the compiler and a nested bag at run time, which is exactly how `just` came to throw.
function isDescriptor(value: unknown): value is InjectionDescriptor {
  return typeof value === 'object' && value !== null && kInjectionDescriptor in value
}

function parseObjectSpec(spec: ObjectInjectionSpec): ObjectInjections {
  const children: Record<string | symbol, ObjectInjection> = {}
  const props: (string | symbol)[] = [...Object.keys(spec), ...Object.getOwnPropertySymbols(spec)]

  for (const prop of props) {
    const value = spec[prop]

    if (isValidKey(value)) {
      children[prop] = { key: value as InjectionToken } satisfies ObjectInjection
    } else if (isDescriptor(value)) {
      const desc = value as InjectionDescriptor

      children[prop] = {
        key: desc.key,
        label: desc.label,
        annotation: desc.annotation,
        optional: desc.optional,
        resolvers: desc.resolvers,
      } satisfies ObjectInjection
    } else {
      children[prop] = parseObjectSpec(value as ObjectInjectionSpec)
    }
  }

  return { children }
}

/** The injection helpers of `$i`, with `C` the values a `config` selector reads. */
export interface InjectionHelpers<C = unknown> {
  allOf: typeof allOf
  ordered: typeof ordered
  mapped: typeof mapped
  labeled: typeof labeled
  annotated: typeof annotated
  defer: typeof defer
  optional: typeof optional
  object: typeof object
  provide: typeof provide
  just: typeof just
  compose: typeof compose

  /**
   * Injects a value selected from what `bindConfig()` bound, by a function or a dot-separated path. `defaultValue`
   * replaces `undefined`, not `null`.
   */
  config<T = C, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionResult<R>

  /**
   * Injects a {@link Provider} of a value selected from what the `bindScopedConfig()` provider returns, read on every
   * `get()`. `defaultValue` replaces `undefined`, not `null`.
   */
  liveConfig<T = C, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionResult<Provider<R>>
}

export const $i: InjectionHelpers = {
  allOf,
  config,
  liveConfig,
  ordered,
  mapped,
  labeled,
  annotated,
  defer,
  optional,
  object,
  provide,
  just,
  compose,
}
