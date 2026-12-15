import { Binding } from './binding.js'
import { type ConditionHelpers, type Conditions, toConditions } from './conditional.js'
import { DeferredCtor } from './deferred_ctor.js'
import { ErrInvalidBinding, ErrNoResolutionForKey } from './errors.js'
import type { Factory, FactoryContext } from './factory.js'
import { Injection, InjectionDescriptor, InjectionsFor, ResolveInjection } from './injection.js'
import { functionFactory } from './internal/core/factory/function_closure.js'
import { keyedFactory } from './internal/core/factory/keyed.js'
import { valueFactory } from './internal/core/factory/value.js'
import { notNil } from './internal/util/assert/index.js'
import { errMessage } from './internal/util/errutil/index.js'
import { InjectionToken, Identifier, NamedToken, TypedKey, isNamedKey, keyStr } from './key.js'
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
 * Parameters accepted by `toSelf` for the key `K`: the injections matching the key's own constructor.
 * A key that cannot be constructed accepts no call at all.
 */
export type SelfInjections<K> =
  K extends Ctor<any, infer A> ? [injections?: InjectionsFor<A>] : [key: ToSelfNeedsAClassKey<K>]

/**
 * Configures how a key resolves in the container.
 *
 * Every method returns the same instance, so a binding is described in one chain and registered once, when the
 * callback given to {@link CaffeineIoC.bind} returns.
 *
 * @example
 * ```ts
 * container
 *   .bind(Controller, t => t.toClass(Controller, [Repository]).lifetime(Scopes.SINGLETON))
 *   .bind(kPort, t => t.toValue(8080))
 * ```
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
   * Binds the key to the given class constructor.
   *
   * `ctor` itself cannot appear in `injections` — a component is not its own dependency. Use `$i.defer` when
   * the cycle is intended.
   *
   * @param ctor - The class constructor to bind.
   * @param injections - One injection per constructor parameter, in order.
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

  /**
   * Binds the key to itself.
   * The class constructor will be the key to resolve to itself.
   * Shortcut for `.bind(Class, t => t.toClass(Class))`.
   * toSelf only works for class types.
   *
   * The key itself cannot appear in the injections — a component is not its own dependency. Use `$i.defer`
   * when the cycle is intended.
   *
   * @example
   * ```ts
   * container.bind(Controller, t => t.toSelf([Repository, $i.optional(NotificationService)]))
   *
   * const controller = container.get(Controller)
   * ```
   */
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

  /**
   * Binds the key to the given value.
   *
   * @param value - The value to bind to the key.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toValue(42))
   *
   * const value = container.get(key) // 42
   * ```
   */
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
   * Binds the key to the given factory.
   * The factory will be called to create the value when the key is resolved.
   *
   * The factory is handed a {@link FactoryContext}, which resolves nothing. One that needs dependencies is bound with
   * {@link BindingSpec.toFunction}, which takes them as a list.
   *
   * @param factory - The factory to bind to the key.
   *
   * @example
   * ```ts
   * container.bind(Controller, t => t.toFactory(() => new Controller()))
   * ```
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
   * Binds the key to the given async factory. `init()` awaits it, after every async binding its injections reach.
   *
   * Without `injections` the factory is handed a {@link FactoryContext}, which resolves nothing; with them, one
   * argument per injection, in order, typed from the list.
   *
   * @param factory - The async factory to bind to the key.
   * @param injections - One injection per parameter, in order: one for each parameter the function counts is
   *   required, and a parameter with a default may take one too.
   *
   * @example
   * ```ts
   * container.bind(Pool, t => t.toAsyncFactory(async (config: Config) => createPool(config.url), [Config]))
   * const pool = container.get(Pool)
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
   * Binds the key to the given function.
   * The function will be called to create the value when the key is resolved.
   * The provided function can return anything.
   * Note that it must be synchronous.
   *
   * The function's parameters are typed from `injections`, so a dependency list of
   * `[Repository]` types the first parameter as `Repository`.
   *
   * @param fn - The function to bind to the key.
   * @param injections - One injection per parameter, in order: one for each parameter the function counts is
   *   required, and a parameter with a default may take one too.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toFunction(repository => ({ greet: () => repository.greet() }), [Repository]))
   *
   * const obj = container.get(key)
   * obj.greet() // 'hello'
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

  /**
   * Binds the key as an alias of the given target key.
   * Resolving this key will delegate to the target's factory, including its scope.
   *
   * @param targetKey - The key to alias.
   *
   * @example
   * ```ts
   * container.bind(AbstractRepo, t => t.aliasOf(ConcreteRepo))
   * container.get(AbstractRepo) === container.get(ConcreteRepo) // true (singleton)
   * ```
   */
  aliasOf(targetKey: InjectionToken<TValue>): this {
    this.binding.aliasTarget = targetKey
    this.binding.factoryCreator = (_k, _b, container): Factory<TValue> => {
      const other = container.getBinding(targetKey as TypedKey<TValue>)
      if (!other) {
        throw new ErrNoResolutionForKey(
          errMessage(
            `Cannot resolve alias "${keyStr(this.key!)}": no binding registered for key "${keyStr(targetKey)}"`,
          )
            .reference('@caffeinejs/di', ErrNoResolutionForKey)
            .build(),
        )
      }
      return () => (other.factory as Factory<TValue>)(other.ctx!)
    }

    return this
  }

  /**
   * Sets the scope that controls the instance lifecycle of this binding. A scope the container does not have is refused
   * when it initializes, with `ErrScopeNotRegistered`.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(Service).lifetime(Scopes.SINGLETON))
   * ```
   */
  lifetime(scopeID: NamedToken<Scope>): this {
    this.binding.scopeID = notNil(scopeID)

    return this
  }

  /**
   * Registers one or more string/symbol names that can be used to resolve this binding.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(Service).names('myService', 'legacyService'))
   * ```
   */
  names(name: Identifier, ...names: Identifier[]): this {
    notNil(name, `Parameter name must not be null or undefined`)

    this.binding.names = [...new Set([...this.binding.names, ...[name, ...names]])]

    return this
  }

  /**
   * Defers instantiation of this binding until it is first resolved.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(Service).lazy())
   * ```
   */
  lazy(lazy = true): this {
    this.binding.lazy = lazy

    return this
  }

  /**
   * Marks this binding as the preferred candidate when multiple bindings match the same key.
   *
   * @example
   * ```ts
   * container.bind(Logger, t => t.toClass(FileLogger).primary())
   * ```
   */
  primary(primary = true): this {
    this.binding.primary = primary

    return this
  }

  /**
   * Skips all registered post-processors when resolving this binding.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toValue(rawConfig).byPassPostProcessors())
   * ```
   */
  byPassPostProcessors(): this {
    this.binding.byPassPostProcessors = true

    return this
  }

  /**
   * Sets the sort position of this binding when resolved via {@link ordered}.
   * Bindings with lower values are placed first. Bindings without an order are placed last,
   * preserving their original registration order among themselves.
   *
   * @param order - Non-negative integer that determines the position in the sorted result.
   *
   * @example
   * ```ts
   * container
   *   .bind(PluginA, t => t.toSelf().extends(Plugin).order(1))
   *   .bind(PluginB, t => t.toSelf().extends(Plugin).order(2))
   * ```
   */
  order(order: number): this {
    this.binding.order = order

    return this
  }

  /**
   * Configures property injection for the bound class without relying on decorators.
   *
   * @example
   * ```ts
   * container.bind(Controller, t => t.toSelf().injectProperty('repo', Repository))
   * ```
   */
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
   * Attaches one or more symbol labels to the binding, read back with {@link Container.getBindingsByLabel}.
   *
   * A label is a plain symbol, not an injection token: it groups bindings, it does not resolve one.
   *
   * @example
   * ```ts
   * const kPlugin = Symbol('Plugin')
   * container.bind(MyPlugin, t => t.toSelf().labels(kPlugin))
   * container.getBindingsByLabel(kPlugin) // [{ key, binding }]
   * ```
   */
  labels(label: symbol, ...labels: symbol[]): this {
    notNil(label, `Parameter label must not be null or undefined`)

    this.binding.labels = [...new Set([...this.binding.labels, ...[label, ...labels]])]

    return this
  }

  tags(key: symbol, value: unknown): this
  tags(entries: Map<symbol, unknown>): this
  /**
   * Attaches arbitrary symbol-keyed metadata tags to the binding.
   *
   * @example
   * ```ts
   * const Priority = Symbol('Priority')
   * container.bind(key, t => t.toClass(Service).tags(Priority, 10))
   * ```
   */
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

  /**
   * Registers a callback invoked once after the instance is fully constructed and injected.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(Service).postConstruct(svc => svc.connect()))
   * ```
   */
  postConstruct(fn: (value: TValue) => void): this {
    notNil(fn, `Parameter fn must not be null or undefined`)

    this.binding.postConstruct = fn

    return this
  }

  /**
   * Registers a callback invoked when the container destroys this binding's instance.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(DbService).preDestroy(svc => svc.disconnect()))
   * ```
   */
  preDestroy(fn: (value: TValue) => void | Promise<void>): this {
    notNil(fn, `Parameter fn must not be null or undefined`)

    this.binding.preDestroy = fn

    return this
  }

  /**
   * Registers a callback invoked automatically by init(), after every binding has been resolved.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(CacheWarmer).bootstrap(svc => svc.warm()))
   * ```
   */
  bootstrap(fn: (value: TValue) => void | Promise<void>): this {
    notNil(fn, `Parameter fn must not be null or undefined`)

    this.binding.bootstrap = fn

    return this
  }

  /**
   * Adds a post-resolution interceptor that can wrap or transform the resolved instance.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(Service).intercept((instance, ctx) => new Proxy(instance, handler)))
   * ```
   */
  intercept(interceptor: PostResolutionInterceptor<TValue>): this {
    notNil(interceptor, `Parameter interceptor must not be null or undefined`)

    this.binding.interceptors.push(interceptor)

    return this
  }

  /**
   * Registers this binding only when its conditions pass. Calls chain: every condition of every call must pass.
   *
   * Takes conditions built with `$cond`, or a callback handed `$cond` that returns them. They are decided when the
   * container compiles: a `present(key)` or `missing(key)` waits for every other binding that could answer to `key`,
   * and never sees the binding itself, which is what lets `missing(key)` make it a default. A key takes one binding,
   * so conditions that pass while another binding holds the key fail the compilation with `ErrDuplicateBinding`.
   *
   * @throws {@link ErrInvalidBinding} when given anything but conditions
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(ProdService).conditional(c => c.env('NODE_ENV', 'production')))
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

  /**
   * Restricts this binding to the given profiles. The binding is only active when
   * one of the given profiles is enabled in the container.
   *
   * @example
   * ```ts
   * container.bind(key, t => t.toClass(MockEmailService).profiles('test', 'development'))
   * ```
   */
  profiles(profile: string, ...profiles: string[]): this {
    notNil(profile, `Parameter profile must not be null or undefined`)

    this.binding.profiles.add(profile)
    for (const p of profiles) {
      this.binding.profiles.add(p)
    }

    return this
  }

  /**
   * Declares the base class this binding's concrete type extends, enabling polymorphic resolution.
   * Usually used with abstract classes.
   * With this, the abstract class constructor can be used as the key to
   * resolve to the concrete type.
   *
   * Omit `base` to infer the extended class automatically.
   *
   * @example
   * ```ts
   * abstract class Repo {}
   *
   * class SqlRepo extends Repo {}
   *
   * container.bind(SqlRepo, t => t.toSelf().extends())
   * container.get(Repo) // SqlRepo instance
   * ```
   */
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
