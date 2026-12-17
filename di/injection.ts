import { DeferredCtor } from './deferred_ctor.js'
import { ErrMissingInjectionKey } from './errors.js'
import { BuiltInResolvers } from './injection_resolver.js'
import { errMessage } from './internal/util/errutil/index.js'
import { InjectionToken, isValidKey } from './key.js'
import type { Provider } from './provider.js'
import type { Annotation } from './reflect.js'

declare const kInjectionResult: unique symbol

/**
 * Marks a value as an injection descriptor rather than a plain object.
 *
 * Stamped by {@link encode}, which every helper in this module returns through, and read by both the type level
 * ({@link InjectedField}) and the runtime ({@link isDescriptor}) — so the two cannot disagree about what a value in
 * an object spec is. Non-enumerable, so it never shows up as data.
 */
export const kInjectionDescriptor: unique symbol = Symbol('@caffeinejs/di:injection-descriptor')

/**
 * InjectionDescriptor describes an injection for a component dependency.
 *
 * `T` is the **resolved** value (what the consumer receives), not necessarily the
 * lookup key. Helpers such as `$i.optional` and `$i.allOf` encode that
 * result in `T` (`U | undefined`, `U[]`, {@link Provider}, and so on).
 */
export type InjectionDescriptor<T = unknown> = {
  /**
   * The key of the desired dependency.
   * The lookup token is independent of {@link T} when a helper wraps the result
   * (optional, allOf, provide, …).
   */
  key?: InjectionToken<any>

  /**
   * Asks for every binding carrying this label. Read only without a `key`.
   */
  label?: symbol

  /**
   * Asks for every binding whose class carries this annotation. Read only without a `key` or a `label`.
   */
  annotation?: symbol | Annotation<unknown, never>

  /**
   * Whether the dependency is optional.
   */
  optional?: boolean

  /**
   * The resolvers of this injection, built-in and custom, in the order they were declared: the first is the outermost.
   *
   * The one deciding what the injection resolves to always runs last, wherever it is declared — which is why
   * `provide(ordered(key))` and `ordered(provide(key))` mean the same thing. With none, the injection resolves to the
   * one binding of its key, or to every binding carrying its label or annotation.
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

/**
 * ObjectInjections describes how an object should be injected.
 */
export interface ObjectInjections {
  children: Record<string | symbol, ObjectInjection>
}

/**
 * ObjectInjection describes an injection for a property of an object.
 */
export type ObjectInjection = InjectionDescriptor | ObjectInjections

/**
 * Injection describes a dependency injection.
 * Can be expressed by simple providing the key of the dependency, or for more complex cases, by providing an {@link InjectionDescriptor}.
 * Prefer to use the injection functions available in this module to create injections.
 *
 * @example
 * ```ts
 * @Injectable([UserRepository, optional(Notifier), allOf(Validator)])
 * class UserService {
 *   constructor(readonly repository: UserRepository, readonly notifier: Notifier, readonly validators: Validator[]) {}
 * }
 * ```
 */
export type Injection<T = unknown> = InjectionToken<T> | InjectionDescriptor<T>

/**
 * Helper return type: an {@link InjectionDescriptor} branded with its resolved value `T`.
 *
 * The brand itself stays module-private, so {@link defineInjection} is the only way to produce one.
 */
export type InjectionResult<T> = InjectionDescriptor<T> & {
  readonly [kInjectionResult]: T
  readonly [kInjectionDescriptor]: true
}

/**
 * One injection per constructor (or factory) parameter, in order.
 *
 * Tokens and `$i` helpers only — a hand-written `{ key }` descriptor is not in this list at the type level.
 * `$i.optional(X)` matches `X | undefined`, not a required `X`.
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
 * What `T` becomes once it is collected under a multi-binding injection.
 *
 * A {@link Provider} keeps its wrapper on the outside: `$i.allOf($i.provide(key))` resolves to one provider whose
 * `get()` returns the whole array, because the runtime dispatches the multiple flag inside the provider resolver
 * rather than around it.
 */
type CollectedInjection<T> = T extends Provider<infer U> ? Provider<U[]> : T[]

/**
 * What `T` becomes once its injection is marked optional.
 *
 * A {@link Provider} is always delivered, so the absence moves inside the wrapper: `$i.optional($i.provide(key))`
 * resolves to a provider whose `get()` returns `undefined` while the dependency is unregistered.
 */
type OptionalInjection<T> = T extends Provider<infer U> ? Provider<U | undefined> : T | undefined

/**
 * Authoring shape for `$i.object`: property values are tokens, descriptors,
 * or nested specs. Matches runtime object-spec parsing.
 */
export type ObjectInjectionSpec = {
  [prop: string | symbol]: InjectionToken<any> | InjectionResult<any> | ObjectInjectionSpec
}

/**
 * Instance bag inferred from an {@link ObjectInjectionSpec}.
 *
 * Tokens resolve to their instance type; anything carrying {@link kInjectionDescriptor} resolves to the type that
 * helper produces; every other object recurses as a nested bag. A descriptor therefore has to come from an `$i`
 * helper — a hand-written `{ key: … }` literal is a nested bag, here and at run time alike.
 */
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

/**
 * Whether the descriptor resolves to a collection rather than to one instance.
 *
 * Both the cycle check and the ambiguity check need this: a key with several bindings is only ambiguous for an
 * injection that wanted exactly one of them.
 */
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
 * Brands a descriptor as an injection resolving to `T`.
 *
 * A package that binds its own resolver with `bindResolver` builds its helper's return value here, so the
 * result is accepted wherever the `$i` helpers are: `@Injectable`, `@Inject`, {@link InjectionHelpers.optional},
 * {@link InjectionHelpers.provide} and an object spec all require the mark, and a hand-written literal is a
 * nested bag rather than an injection.
 *
 * @param descriptor - The key, resolvers and flags the injection resolves through.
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

/**
 * allOf creates an injection descriptor that injects all bindings associated with given key.
 *
 * @param keyOrDescriptor - The key or descriptor to inject all bindings for.
 *
 * @example
 * ```ts
 * abstract class Validator {
 *   abstract validate(value: unknown): string
 * }
 *
 * class ValidatorA extends Validator {
 *   validate(value: unknown): string {
 *     return 'A'
 *   }
 * }
 *
 * class ValidatorB extends Validator {
 *   validate(value: unknown): string {
 *     return 'B'
 *   }
 * }
 *
 * @Injectable([$i.allOf(Validator)])
 * class Pipeline {
 *   constructor(readonly validators: Validator[]) {}
 * }
 * ```
 */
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
 * ordered creates an injection descriptor that injects all bindings associated with the given key,
 * sorted by their configured {@link Order} value (ascending). Bindings without an order are placed last,
 * preserving their original registration order among themselves.
 *
 * @param keyOrDescriptor - The key or descriptor to inject all ordered bindings for.
 *
 * @example
 * ```ts
 * abstract class Handler {
 *   abstract handle(): void
 * }
 *
 * @Order(1)
 * @Injectable()
 * class AuthHandler extends Handler { ... }
 *
 * @Order(2)
 * @Injectable()
 * class LogHandler extends Handler { ... }
 *
 * @Injectable([$i.ordered(Handler)])
 * class Pipeline {
 *   constructor(readonly handlers: Handler[]) {} // [AuthHandler, LogHandler]
 * }
 * ```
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

/**
 * mapped creates an injection descriptor that injects multiple bindings associated with given key
 * into a map, where the map key is the binding name and the value is the instance.
 *
 * @param keyOrDescriptor - The key or descriptor to inject into a map.
 *
 * @example
 * ```ts
 * interface Movie {}
 *
 * const kMovie = token<Movie>('movie')
 *
 * @Injectable(kMovie)
 * @Named('horror')
 * class Horror implements Movie {}
 *
 * @Injectable(kMovie)
 * @Named('comedy')
 * class Comedy implements Movie {}
 *
 * @Injectable([$i.mapped(kMovie)])
 * class MovieService {
 *   constructor(readonly movies: Map<string, Movie>) {}
 * }
 *
 * movieService.movies => [['horror', Horror], ['comedy', Comedy]]
 *
 * ```
 */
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

/**
 * labeled creates an injection descriptor that injects every binding carrying the given label, sorted by their
 * configured {@link Order} value and then by registration, as {@link ordered} does.
 *
 * The component asking for them is left out, and nothing to inject gives an empty array. A label carries no type, so
 * the compiler cannot check that what carries it is a `T`.
 *
 * @param label - The label given with `@Label` or `.labels()`.
 *
 * @example
 * ```ts
 * const kJob = Symbol('job')
 *
 * @Label(kJob)
 * @Injectable()
 * class Cleanup implements Job {}
 *
 * @Injectable([$i.labeled<Job>(kJob)])
 * class JobRunner {
 *   constructor(readonly jobs: Job[]) {}
 * }
 * ```
 */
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
 * annotated creates an injection descriptor that injects every component whose class carries the given annotation, on
 * the class or on any member, sorted by their configured {@link Order} value and then by registration.
 *
 * Only a binding with a class can match: one made with `toValue`, with `toFactory` or with `@Provides` under a token
 * has none. The component asking for them is left out, and nothing to inject gives an empty array. An annotation says
 * nothing about the class carrying it, so the compiler cannot check that it is a `T`.
 *
 * @param annotation - The annotation, or the symbol it was written under.
 *
 * @example
 * ```ts
 * const Cron = createAnnotation<string>()
 *
 * @Injectable()
 * class Reports {
 *   @Cron('0 0 * * *')
 *   send(): void {}
 * }
 *
 * @Injectable([$i.annotated<object>(Cron)])
 * class Scheduler {
 *   constructor(readonly components: object[]) {}
 * }
 * ```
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

/**
 * defer creates an injection descriptor that defers the resolution of the dependency.
 * This is dedicated to solve circular dependencies.
 *
 * Only the resolution is deferred: `init()` still fails when the key has no binding, or several and none is primary.
 * Wrap it with `$i.optional` when the dependency may be absent.
 *
 * @param keyFn - The function to defer the resolution of the dependency.
 *
 * @example
 * ```ts
 * @Injectable([$i.defer(() => MovieService)])
 * class MovieController {
 *   constructor(readonly movieService: MovieService) {}
 * }
 * ```
 */
function defer<K extends InjectionToken<any>>(keyFn: () => K): InjectionResult<ResolveInjection<K>> {
  return encode({ key: new DeferredCtor(keyFn), resolvers: [] })
}

/**
 * optional creates an injection descriptor that makes the dependency optional.
 *
 * @param keyOrDescriptor - The key or descriptor to make optional.
 *
 * @example
 * ```ts
 * @Injectable([$i.optional(MovieService)])
 * class MovieController {
 *   constructor(readonly movieService?: MovieService) {}
 * }
 * ```
 */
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
 * object creates an injection descriptor that injects an object in which the properties are injected using the provided keys.
 *
 * A property value is a key, a helper from this module, or a nested spec. Every helper works, and each is resolved
 * the way the same injection would be resolved anywhere else. Properties are lazy: each resolves through its
 * binding when it is read, which is what lets one injected object hold dependencies of differing scopes.
 *
 * A descriptor has to come from a helper. An object that is not one is a nested spec — `{ svc: { key: Service } }`
 * injects nothing and yields `{ svc: { key: Service } }`; write `{ svc: Service }`.
 *
 * @param spec - The object injection plan. The object properties are the injection keys/descriptors.
 *
 * @example
 * ```ts
 * @Injectable([$i.object({
 *   movieService: MovieService,
 *   userService: $i.optional(UserService),
 *   validators: $i.ordered(Validator),
 *   region: $i.config<AppConfig>('aws.region'),
 * })])
 * class MovieController {
 *   constructor({ movieService, userService, validators, region }) {}
 * }
 * ```
 */
function object<const S extends ObjectInjectionSpec>(spec: S): InjectionResult<InjectedOf<S>> {
  return encode({ resolvers: [{ name: BuiltInResolvers.OBJECT, args: parseObjectSpec(spec) }] })
}

/**
 * provide creates an injection descriptor for a dependency wrapped with {@link Provider}.
 * Injected dependencies are resolved on every get() call.
 * This allows mixing scopes.
 * For example, a provider can inject a transient dependency into a singleton component.
 *
 * @param keyOrDescriptor - The key or descriptor to provide.
 *
 * @example
 * ```ts
 * @Injectable([$i.provide(MovieService)])
 * class MovieController {
 *   constructor(readonly movieService: Provider<MovieService>) {}
 * }
 * ```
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

/**
 * just creates an injection descriptor that injects a constant value.
 * Note that it accepts any value, and it does not validate undefined or null values.
 *
 * @param value - The value to inject.
 *
 * @example
 * ```ts
 * @Injectable([$i.just('Hello, world!')])
 * class HelloWorld {
 *   constructor(readonly message: string) {}
 * }
 * ```
 */
function just<T>(value: T): InjectionResult<T> {
  return encode({ resolvers: [{ name: BuiltInResolvers.VALUE, args: value }] })
}

/**
 * config creates an injection descriptor that injects a typed value from the values bound with
 * `bindConfig()`, using either a selector function or a dot-separated string path.
 *
 * An optional second argument sets a default value returned when the resolved value is
 * `undefined` or when no values are bound. Supplying a default prevents
 * {@link ErrNoValuesProvider} from being thrown.
 * Note that `null` is a valid value.
 *
 * @param access - Selector function or dot-path string to the desired value.
 * @param defaultValue - Default returned when the resolved value is `undefined` or no values
 *   are bound. `null` is a valid default. Pass `undefined` (or omit) for no default.
 *
 * @example
 * ```ts
 * type AppConfig = { database: { host: string; port: number } }
 *
 * di.bindConfig<AppConfig>({ database: { host: 'localhost', port: 5432 } })
 *
 * @Injectable([
 *   $i.config<AppConfig>(cfg => cfg.database.host),
 *   $i.config<AppConfig>('database.port'),
 *   $i.config<AppConfig>('database.host', 'fallback-host'),
 * ])
 * class Repository {
 *   constructor(readonly host: string, readonly port: number, readonly fallback: string) {}
 * }
 * ```
 */
function config<T = unknown, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionResult<R> {
  return encode({
    resolvers: [{ name: BuiltInResolvers.CONFIG, args: { access, defaultValue } }],
  })
}

/**
 * liveConfig creates an injection descriptor that injects a {@link Provider} of a typed value selected out of what
 * the provider bound with `bindScopedConfig()` answers, by selector function or dot-separated path.
 *
 * {@link config} reads once, when the consumer is built. This reads on every `get()`, so a singleton built once
 * still reads the value the scoped config holds now.
 *
 * @param access - Selector function or dot-path string to the desired value.
 * @param defaultValue - Returned by `get()` when the selected value is `undefined` or no provider is bound. `null`
 *   is a valid default.
 *
 * @example
 * ```ts
 * di.bindScopedConfig<AppConfig>({ get: () => store.current })
 *
 * @Injectable([$i.liveConfig<AppConfig>(cfg => cfg.limits.rps)])
 * class RateLimiter {
 *   constructor(readonly rps: Provider<number>) {}
 * }
 * ```
 */
function liveConfig<T = unknown, R = any>(
  access: ((provider: T) => R) | string,
  defaultValue?: R,
): InjectionResult<Provider<R>> {
  return encode({
    resolvers: [{ name: BuiltInResolvers.LIVE_CONFIG, args: { access, defaultValue } }],
  })
}

/**
 * compose creates a composition of injection descriptors. Each function wraps the ones before it.
 *
 * @param key - The key to compose the injection descriptors for.
 * @param fns - The injection functions to compose.
 */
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

/**
 * The injection helpers `$i` exposes, parameterised by what `config` selects from.
 *
 * `C` names the values a selector reads, so an API that hands `$i` to a callback can bind it — a parameter typed
 * `InjectionHelpers<AppConfig>` types `i.config(c => c.database.host)` without the call naming the type again. An
 * explicit type argument still wins, and `$i` itself leaves `C` at `unknown`.
 */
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
   * Injects a typed value from the values bound with `bindConfig()`, by selector or dot-path.
   *
   * `T` falls back to `C`, which is what types a selector whose call names no type argument.
   */
  config<T = C, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionResult<R>

  /**
   * Injects a {@link Provider} of a typed value selected out of the provider bound with `bindScopedConfig()`, by
   * selector or dot-path. Reads on every `get()`.
   *
   * `T` falls back to `C`, which is what types a selector whose call names no type argument.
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
