import { Binding } from './binding.js'
import { type ConditionHelpers, type Conditions, toConditions } from './conditional.js'
import { DeferredCtor } from './deferred_ctor.js'
import { ErrInvalidBinding } from './errors.js'
import type { FactoryContext } from './factory.js'
import { Injection, InjectionDescriptor, InjectionsFor, ResolveInjection } from './injection.js'
import { functionFactory } from './internal/core/factory/function_closure.js'
import { keyedFactory } from './internal/core/factory/keyed.js'
import { valueFactory } from './internal/core/factory/value.js'
import { notNil } from './internal/util/assert/index.js'
import { errMessage } from './internal/util/errutil/index.js'
import { InjectionToken, Identifier, NamedToken, isNamedKey, keyStr } from './key.js'
import { PostResolutionInterceptor } from './post_resolution_interceptor.js'
import type { Scope } from './scope.js'
import { AbstractCtor, Ctor } from './types.js'

/**
 * Materializes the accumulated {@link Binding}. Called by the container once the configure callback returns.
 *
 * @internal
 */
export const kBuildBinding: unique symbol = Symbol('@caffeinejs/di:build-binding')

/**
 * Reported when `toSelf` is reached on a key that cannot be constructed — a named key, an abstract class.
 */
export type ToSelfNeedsAClassKey<K> = { readonly __toSelfRequiresAClassKey: K }

/**
 * The arguments of `toSelf`: the injections of the key's own constructor, and no valid call for a key that cannot be
 * constructed.
 */
export type SelfInjections<K> =
  K extends Ctor<any, infer A> ? [injections?: InjectionsFor<A>] : [key: ToSelfNeedsAClassKey<K>]

/**
 * Configures how a key resolves in the container. Every method returns the same instance, so one chain describes the
 * whole binding.
 */
export class BindingSpec<TValue, K = unknown> {
  protected readonly key: InjectionToken<TValue> | undefined
  protected readonly binding: Binding<any>

  constructor(key: InjectionToken<TValue>, binding: Binding<TValue>) {
    this.key = key
    this.binding = binding
  }

  get [Symbol.toStringTag]() {
    return BindingSpec.name
  }

  /**
   * Resolves the key to an instance of `ctor`. Only `injections` is read, not the decorators of the class.
   *
   * @param injections - One per constructor parameter, in order.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(Controller, [Repository, $i.optional(NotificationService)]))
   * ```
   */
  toClass<V extends TValue, A extends unknown[]>(ctor: Ctor<V, A>, injections?: InjectionsFor<A>): this {
    if (typeof ctor !== 'function') {
      throw new ErrInvalidBinding(
        errMessage(`BindingSpec .toClass() parameter must be class reference. Received: '${typeof ctor}'`)
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    const deps = (injections ?? []) as Injection[]

    if (deps.length > 0) {
      const normalized = deps.map(dep => (typeof dep === 'object' ? (dep as InjectionDescriptor) : { key: dep }))

      if (normalized.length !== ctor.length) {
        throw new ErrInvalidBinding(
          errMessage(
            `Cannot bind "${ctor.name}": constructor has ${ctor.length} parameter(s) but ${normalized.length} injection(s) were provided`,
          )
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
        )
      }

      for (const injection of normalized) {
        if (injection.key === ctor || (this.key !== undefined && injection.key === this.key)) {
          throw new ErrInvalidBinding(
            errMessage(`Cannot bind "${ctor.name}": a component cannot be its own dependency`)
              .solutions(
                `Remove "${ctor.name}" from the injection list`,
                `Use $i.defer(() => ${ctor.name}) if the cycle is intended, so the key resolves lazily`,
              )
              .reference('@caffeinejs/di', ErrInvalidBinding)
              .build(),
          )
        }
      }

      this.binding.injections = normalized
    }

    this.binding.type = ctor

    return this
  }

  /** Resolves a class to an instance of itself, as {@link BindingSpec.toClass} does with the class as the key. */
  toSelf(...args: SelfInjections<K>): this {
    if (isNamedKey(this.key)) {
      throw new ErrInvalidBinding(
        errMessage(
          `Cannot use .toSelf() when the binding key is not a class type: current key "${keyStr(this.key)}" is of type "${typeof this.key}"`,
        )
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    return this.toClass(this.key as Ctor, args[0] as InjectionsFor<unknown[]>)
  }

  /** Resolves the key to `value`, which cannot be `undefined`. */
  toValue<V extends TValue>(value: V): this {
    if (value === undefined) {
      throw new ErrInvalidBinding(
        errMessage(`BindingSpec .toValue() parameter must be defined.`)
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    this.binding.factory = valueFactory(value)
    this.binding.injections = []

    return this
  }

  /**
   * Resolves the key to what a synchronous factory returns. A factory that needs dependencies is bound with
   * {@link BindingSpec.toFunction}.
   */
  toFactory<V extends TValue>(factory: (ctx: FactoryContext) => V): this {
    if (typeof factory !== 'function') {
      throw new ErrInvalidBinding(
        errMessage(`BindingSpec .toFactory() parameter must be a function. Received: '${typeof factory}'`)
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    this.binding.factory = keyedFactory(factory)
    this.binding.injections = []

    return this
  }

  /**
   * Resolves the key to what an async factory resolves to, which `init()` awaits. The binding has to be singleton or
   * refresh scoped, and cannot be lazy.
   *
   * @param injections - One per factory parameter, in order. A parameter with a default may go without.
   *
   * @example
   * ```ts
   * container.bind(Pool, t => t.toAsyncFactory(async (config: Config) => createPool(config.url), [Config]))
   * ```
   */
  toAsyncFactory<V extends TValue>(factory: (ctx: FactoryContext) => Promise<V>): this
  toAsyncFactory<const I extends readonly Injection<any>[], V extends TValue>(
    factory: (...args: { [P in keyof I]: ResolveInjection<I[P]> }) => Promise<V>,
    injections: I,
  ): this
  toAsyncFactory(factory: (...args: any[]) => Promise<unknown>, injections?: readonly Injection[]): this {
    if (typeof factory !== 'function') {
      throw new ErrInvalidBinding(
        errMessage(`BindingSpec .toAsyncFactory() parameter must be a function. Received: '${typeof factory}'`)
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    this.binding.async = true

    if (injections === undefined) {
      this.binding.factory = keyedFactory(factory)
      this.binding.injections = []

      return this
    }

    const normalized = (injections as Injection[]).map(dep =>
      typeof dep === 'object' ? (dep as InjectionDescriptor) : { key: dep },
    )

    // At least one per parameter the function counts: one with a default, or a rest parameter, takes an extra one.
    if (normalized.length < factory.length) {
      throw new ErrInvalidBinding(
        errMessage(
          `Cannot bind "${keyStr(this.key)}": its async factory has ${factory.length} parameter(s) but only ${normalized.length} injection(s) were provided`,
        )
          .solutions('Give toAsyncFactory an injection for every factory parameter, in order')
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    this.binding.factory = functionFactory(factory)
    this.binding.injections = normalized

    return this
  }

  /**
   * Resolves the key to what `fn` returns when called with the injected values. `fn` must be synchronous.
   *
   * @param injections - One per parameter of `fn`, in order. A parameter with a default may go without.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toFunction(repository => ({ greet: () => repository.greet() }), [Repository]))
   * ```
   */
  toFunction<const I extends readonly Injection<any>[], V extends TValue>(
    fn: (...args: { [P in keyof I]: ResolveInjection<I[P]> }) => V,
    injections?: I,
  ): this {
    if (typeof fn !== 'function') {
      throw new ErrInvalidBinding(
        errMessage(`BindingSpec .toFunction() parameter must be a function. Received: '${typeof fn}'`)
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    const normalized = ((injections ?? []) as Injection[]).map(dep =>
      typeof dep === 'object' ? (dep as InjectionDescriptor) : { key: dep },
    )

    // At least one per parameter the function counts: one with a default, or a rest parameter, takes an extra one.
    if (normalized.length < fn.length) {
      throw new ErrInvalidBinding(
        errMessage(
          `Cannot bind function "${fn.name || '<anonymous>'}": function has ${fn.length} parameter(s) but only ${normalized.length} injection(s) were provided`,
        )
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    this.binding.factory = functionFactory<V>(fn as (...args: unknown[]) => V)
    this.binding.injections = normalized

    return this
  }

  /** Sets the scope of the binding. A scope the container does not have fails `init()` with `ErrScopeNotRegistered`. */
  lifetime(scopeID: NamedToken<Scope>): this {
    this.binding.scopeID = notNil(scopeID)

    return this
  }

  /** Adds names the binding also resolves by. */
  names(name: Identifier, ...names: Identifier[]): this {
    notNil(name, `Parameter name must not be null or undefined`)

    this.binding.names = [...new Set([...this.binding.names, ...[name, ...names]])]

    return this
  }

  /**
   * Builds the instance on first use instead of during `init()`. Pass `false` to override the container's `lazy`
   * option.
   */
  lazy(lazy = true): this {
    this.binding.lazy = lazy

    return this
  }

  /** Picks this binding when several answer to the same key. */
  primary(primary = true): this {
    this.binding.primary = primary

    return this
  }

  /** Leaves the binding out of the container's post-processors. */
  byPassPostProcessors(): this {
    this.binding.byPassPostProcessors = true

    return this
  }

  /**
   * Sets the position in a sorted collection, such as `$i.ordered`: the lowest comes first, and a binding without an
   * order last.
   */
  order(order: number): this {
    this.binding.order = order

    return this
  }

  /** Injects a dependency into a property of the class, as `@Inject` does. */
  injectProperty(property: Identifier, injection: Injection): this {
    if (typeof this.key !== 'function') {
      throw new ErrInvalidBinding(
        errMessage(
          `Cannot call injectProperty() on key "${String(this.key)}": property injection requires a class binding`,
        )
          .reference('@caffeinejs/di', ErrInvalidBinding)
          .build(),
      )
    }

    const descriptor: InjectionDescriptor =
      typeof injection === 'object' && !(injection instanceof DeferredCtor)
        ? (injection as InjectionDescriptor)
        : { key: injection as InjectionToken }

    this.binding.injectableProperties.set(property, descriptor)

    return this
  }

  /**
   * Adds labels, which group bindings for {@link Container.getBindingsByLabel} and `$i.labeled`. A label does not
   * resolve a binding.
   */
  labels(label: symbol, ...labels: symbol[]): this {
    notNil(label, `Parameter label must not be null or undefined`)

    this.binding.labels = [...new Set([...this.binding.labels, ...[label, ...labels]])]

    return this
  }

  tags(key: symbol, value: unknown): this
  tags(entries: Map<symbol, unknown>): this
  /** Attaches metadata for tools and frameworks to read. */
  tags(keyOrEntries: symbol | Map<symbol, unknown>, value?: unknown): this {
    notNil(keyOrEntries, `Parameter key or entries must not be null or undefined`)

    if (keyOrEntries instanceof Map) {
      for (const [k, v] of keyOrEntries) {
        this.binding.tags.set(k, v)
      }
    } else {
      this.binding.tags.set(notNil(keyOrEntries), value)
    }

    return this
  }

  /** Calls `fn` with each new instance, built and injected. A promise it returns is not awaited. */
  postConstruct(fn: (value: TValue) => void): this {
    notNil(fn, `Parameter fn must not be null or undefined`)

    this.binding.postConstruct = fn

    return this
  }

  /** Calls `fn` before the container destroys an instance. The container never destroys a transient one. */
  preDestroy(fn: (value: TValue) => void | Promise<void>): this {
    notNil(fn, `Parameter fn must not be null or undefined`)

    this.binding.preDestroy = fn

    return this
  }

  /** Calls `fn` with the instance during `init()`, which awaits it. Only a singleton binding takes one. */
  bootstrap(fn: (value: TValue) => void | Promise<void>): this {
    notNil(fn, `Parameter fn must not be null or undefined`)

    this.binding.bootstrap = fn

    return this
  }

  /** Passes each new instance through `interceptor`, which returns it or a replacement. */
  intercept(interceptor: PostResolutionInterceptor<TValue>): this {
    notNil(interceptor, `Parameter interceptor must not be null or undefined`)

    this.binding.interceptors.push(interceptor)

    return this
  }

  /**
   * Registers the binding only when every condition of every call passes. A condition never sees its own binding, so
   * `missing(key)` makes the binding a default for `key`.
   *
   * @throws {@link ErrInvalidBinding} when given anything but conditions.
   *
   * @example
   * ```ts
   * container.bind(Cache, t => t.toClass(InMemoryCache).conditional(c => c.missing(Cache)))
   * ```
   */
  conditional<C = unknown>(conditions: Conditions | ((cond: ConditionHelpers<C>) => Conditions)): this {
    const list = toConditions(
      conditions,
      (reason, options) =>
        new ErrInvalidBinding(
          errMessage(`Cannot bind "${keyStr(this.key)}": ${reason}`)
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
          options,
        ),
    )
    this.binding.conditions = [...this.binding.conditions, ...list]

    return this
  }

  /** Registers the binding only when one of the given profiles is active. */
  profiles(profile: string, ...profiles: string[]): this {
    notNil(profile, `Parameter profile must not be null or undefined`)

    this.binding.profiles.add(profile)
    for (const p of profiles) {
      this.binding.profiles.add(p)
    }

    return this
  }

  /** Makes the binding answer to a base class too, by default the direct superclass of the bound class. */
  extends(): this
  extends(base: Ctor | AbstractCtor): this
  extends(base?: Ctor | AbstractCtor): this {
    const concreteType: Ctor | undefined =
      this.binding.type !== undefined
        ? (this.binding.type as Ctor)
        : typeof this.key === 'function'
          ? (this.key as Ctor)
          : undefined

    if (base === undefined) {
      if (concreteType === undefined) {
        throw new ErrInvalidBinding(
          errMessage(
            `Cannot use parameterless .extends(): concrete type could not be determined. Call .toClass() or .toSelf() first`,
          )
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
        )
      }
      const parent = Object.getPrototypeOf(concreteType)
      if (parent === Function.prototype) {
        throw new ErrInvalidBinding(
          errMessage(
            `Cannot use parameterless .extends() for "${concreteType.name}": "${concreteType.name}" does not explicitly extend a class`,
          )
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
        )
      }
      base = parent
    } else {
      notNil(base, `Parameter base must not be null or undefined`)

      if (typeof base !== 'function') {
        throw new ErrInvalidBinding(
          errMessage(`Cannot configure .extends(): base must be a class reference (typeof 'function')`)
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
        )
      }

      if (concreteType !== undefined && !(concreteType.prototype instanceof base)) {
        throw new ErrInvalidBinding(
          errMessage(
            `Cannot configure .extends() for "${concreteType.name}": "${concreteType.name}" does not extend "${(base as AbstractCtor).name}"`,
          )
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
        )
      }
    }

    this.binding.extend = base

    return this
  }

  /**
   * Marks this binding as internal, for tools to read. Nothing else reads it: an internal binding is registered,
   * resolved, snapshotted and overridden like any other.
   *
   * @internal
   */
  internal(): this {
    this.binding.internal = true

    return this
  }

  /**
   * @internal
   */
  [kBuildBinding](): Binding<any> {
    return this.binding
  }
}
