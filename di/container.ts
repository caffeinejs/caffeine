import './_polyfill.js'
import { checkCircularReferences, checkAspects } from './_checks.js'
import {
  compileDescriptorResolver,
  compileFactory,
  compileInjectionResolvers,
  type UnresolvedInjection,
} from './_compile.js'
import { buildAOPInterceptors, buildWeavingMap, kAspectLabel, type MethodAspect } from './aop.js'
import { AspectSpec } from './aspect_spec.js'
import { newBinding, Binding, configurationOf, receivedBindings, selectedBindings } from './binding.js'
import { BindingSpec, kBuildBinding } from './binding_spec.js'
import { decideConditions, detachFrom, type ConditionOps, type HeldBinding } from './conditional.js'
import {
  BindingDescriptor,
  Container,
  ContainerOverride,
  Options,
  OverrideOps,
  ScopeCheckMode,
} from './container_interface.js'
import { ContextStorage, newContextStorage } from './context.js'
import { getBindingConfigurations, providedBindingConfigurations, hasInjectable } from './decorators/registrar/index.js'
import { DeferredCtor } from './deferred_ctor.js'
import {
  ErrDuplicateBinding,
  ErrNoUniqueInjectionForKey,
  ErrNoResolutionForKey,
  ErrInvalidBinding,
  ErrScopeNotRegistered,
  ErrOrphanedBindingConfig,
  ErrMultiplePrimary,
  ErrInvalidContainerState,
  ErrInjectableBase,
  ErrNoContextStorage,
  ErrNoValuesProvider,
  ErrNotRefreshable,
  ErrUnresolvableDependencies,
} from './errors.js'
import { HookListener } from './hooks.js'
import {
  collectsMany,
  Injection,
  InjectionDescriptor,
  namesResolver,
  ObjectInjection,
  ObjectInjections,
  ResolveInjection,
} from './injection.js'
import { builtInResolvers } from './injection_builtin_resolvers.js'
import { BuiltInResolvers, InjectionResolver, bindResolver } from './injection_resolver.js'
import { SingletonScope, RefreshScope, RequestScope } from './internal/core/scope/index.js'
import { checkScopes } from './internal/core/scope/validations.js'
import { notNil } from './internal/util/assert/index.js'
import { isConstructable } from './internal/util/clazz/clazz.js'
import { errMessage } from './internal/util/errutil/index.js'
import { keyStr, InjectionToken, Identifier, NamedToken, TokenValue } from './key.js'
import type { OnBootstrap, OnDestroy } from './lifecycle.js'
import { runModules, type Module, type ModuleFn } from './module.js'
import { PostProcessor } from './post_processor.js'
import { Provider } from './provider.js'
import { type Annotation, isAnnotated } from './reflect.js'
import { Refresher } from './refresher.js'
import { RequestScopeManager } from './request_scope_manager.js'
import { Scopes, scopeEntries, scopeLabel, Scope, ScopedInstance } from './scope.js'
import { Declaration, Snapshot } from './snapshot.js'
import { Keys } from './symbols.js'
import { Ctor } from './types.js'

// Wiring the built-ins is a real dependency rather than a module side effect, so nothing here reads as removable.
// Module scope runs once, which is what makes bindResolver's duplicate-name throw a non-issue.
for (const [name, factory, options] of builtInResolvers) {
  bindResolver(name, factory, options)
}

// What an eager binding skipped by a failed start-up resolves to.
const kSkipped = Symbol('skipped')

const DEFAULT_OPTIONS: Partial<Options> = {
  defaultScopeID: Scopes.SINGLETON,
  lazy: false,
  checks: {
    circularReferences: true,
    scopes: 'compatible-scopes-only',
  },
}

/**
 * The dependency injection container. Declare the bindings, then call {@link CaffeineIoC.init} before resolving from
 * it.
 *
 * @sealed
 */
export class CaffeineIoC implements Container {
  private readonly modules: Array<Module | ModuleFn>
  private readonly declared: Declaration[] = []
  // The declarations the constructor made, first in `declared`: the container's own bindings. A snapshot leaves them
  // out, since the container it is restored into makes its own.
  private readonly ownDeclarations: number
  private readonly overriders: ContainerOverride[] = []
  private readonly registry = new Map<InjectionToken, Binding>()
  private readonly bindings = new Map<InjectionToken | Identifier, Binding[]>()
  private readonly bindingsByLabel = new Map<symbol, [InjectionToken, Binding][]>()
  private readonly _bootstrapBindings = new Map<InjectionToken, Binding>()

  private readonly bindingMembers = new Map<InjectionToken | Identifier, Set<number>>()
  private readonly labelMembers = new Map<symbol, Set<number>>()
  private readonly lazy?: boolean
  private readonly circularReferences: boolean
  private readonly scopeID: NamedToken<Scope>
  private readonly scopes: Map<NamedToken<Scope>, Scope>
  private readonly scopeCheckMode: ScopeCheckMode

  readonly postProcessors: Set<PostProcessor> = new Set()
  readonly hooks: HookListener = new HookListener()
  readonly refresher!: Refresher
  readonly requestScopeManager!: RequestScopeManager

  private readonly _profiles: Set<string>
  private _decorators: boolean
  private _ready = false
  private _initializing = false
  private _startupFailure: { error: unknown } | undefined
  private _bulkReset: Promise<void> = Promise.resolve()
  private _compiling = false
  private _registered = false
  // Set while held bindings are decided: what they are decided against must not change under them.
  private _deciding = false
  private _compiled = false
  private _registration: Promise<void> | undefined
  private _compilation: Promise<void> | undefined
  // Bindings carrying conditions, waiting for them to be decided. A condition never sees its own binding.
  private _held: HeldBinding[] = []
  // Bindings a profile, a condition or an override left out, reported once compile() is done.
  private _dropped: [InjectionToken, Binding][] = []
  private _sortedAsyncEntries: [InjectionToken, Binding][] = []
  private _aspectScopeCache: Set<NamedToken<Scope>> | null = null
  // The aspects compile wove into each class; start-up orders async bindings by the same map.
  private _weavingMap: ReturnType<typeof buildWeavingMap> | undefined
  private _hasRequestScope = false
  private _contextStorage: ContextStorage | undefined
  private _hasAsync = false
  private _values: unknown
  private _scopedConfig: Provider<unknown> | undefined

  constructor(options: Partial<Options> = {}) {
    const opts = {
      ...DEFAULT_OPTIONS,
      ...options,
      checks: { ...DEFAULT_OPTIONS.checks, ...options.checks },
    } as Options

    this._profiles = new Set(opts.profiles ?? [])
    this.lazy = opts.lazy
    this.circularReferences = opts.checks?.circularReferences ?? true
    this.scopeCheckMode = opts.checks?.scopes ?? 'compatible-scopes-only'
    this.scopeID = opts.defaultScopeID ?? Scopes.SINGLETON
    this.scopes = new Map<NamedToken<Scope>, Scope>()
    this.modules = [...(opts.modules ?? [])]
    this._decorators = opts.decorators ?? true
    this._contextStorage = newContextStorage()

    for (const [id, factory] of scopeEntries()) {
      this.scopes.set(id, factory(this))
    }

    // Binding internal components to the container to facilitate their usage across components.
    // Calling .size will consider these bindings as well.

    // Built-in scopes are always registered: `unbindScope` refuses them.
    const refresher = { refresh: this.refresh.bind(this) }
    this.refresher = refresher
    this.bind(Refresher, t => t.toValue(refresher).lifetime(Scopes.SINGLETON).byPassPostProcessors().internal())

    // Refuses until the container initializes with a context storage, which points it at its request scope.
    const requestScopeManager: RequestScopeManager = {
      run: () => this.refuseRequestScope(),
      enter: () => this.refuseRequestScope(),
    }
    this.requestScopeManager = requestScopeManager
    this.bind(Keys.kRequestScopeManager, t =>
      t.toValue(requestScopeManager).lifetime(Scopes.SINGLETON).byPassPostProcessors().internal(),
    )

    this.ownDeclarations = this.declared.length
  }

  get [Symbol.toStringTag]() {
    return CaffeineIoC.name
  }

  /** `true` once {@link init} has completed, until {@link dispose}. */
  get ready(): boolean {
    return this._ready
  }

  /** The active profiles: a binding limited to others is not registered. */
  get profiles(): ReadonlySet<string> {
    return this._profiles
  }

  /** Whether any registered binding is request scoped. */
  get hasRequestScope(): boolean {
    return this._hasRequestScope
  }

  /**
   * The values bound with {@link bindConfig}, which `$i.config` injections read.
   *
   * @throws {@link ErrNoValuesProvider} if {@link bindConfig} was never called
   */
  get values(): unknown {
    if (this._values === undefined) {
      throw new ErrNoValuesProvider()
    }

    return this._values
  }

  /**
   * Whether {@link bindConfig} was called, so that reading {@link values} does not throw.
   */
  get hasValues(): boolean {
    return this._values !== undefined
  }

  /**
   * The provider bound with {@link bindScopedConfig}, which `$i.liveConfig` injections read through.
   *
   * @throws {@link ErrNoValuesProvider} if {@link bindScopedConfig} was never called
   */
  get scopedConfig(): Provider<unknown> {
    if (this._scopedConfig === undefined) {
      throw new ErrNoValuesProvider(undefined, 'bindScopedConfig')
    }

    return this._scopedConfig
  }

  /**
   * Whether {@link bindScopedConfig} was called, so that reading {@link scopedConfig} does not throw.
   */
  get hasScopedConfig(): boolean {
    return this._scopedConfig !== undefined
  }

  /**
   * The number of bindings registered in the container,
   * including built-in components.
   */
  get size(): number {
    return this.registry.size
  }

  /**
   * Resolves the instance of `key`, from its only binding or the primary among several.
   *
   * @throws {@link ErrInvalidContainerState} when the container is not initialized.
   * @throws {@link ErrNoResolutionForKey} when nothing is bound to `key`.
   * @throws {@link ErrNoUniqueInjectionForKey} when several are bound and none is primary.
   */
  get<T>(key: InjectionToken<T>): T {
    // Once start-up has failed a lookup still goes through: what was built resolves, the rest fails with that error.
    if (!this._ready && !this._initializing && this._startupFailure === undefined) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot resolve: container has not been initialized — call init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    const resolvedKey = key
    const bindings = this.getBindings<T>(resolvedKey)
    if (bindings.length === 0) {
      throw new ErrNoResolutionForKey(
        errMessage(`Cannot resolve key '${keyStr(resolvedKey)}'`)
          .reference('@caffeinejs/di', ErrNoResolutionForKey)
          .build(),
      )
    }

    const b = bindings[0]
    if (bindings.length > 1) {
      if (b.primary) {
        return b.factory(b.ctx!) as T
      }

      throw new ErrNoUniqueInjectionForKey(resolvedKey)
    }

    return b.factory(b.ctx!) as T
  }

  /**
   * Resolves the instance of `key`, or `undefined` when nothing is bound to it.
   *
   * @throws {@link ErrInvalidContainerState} when the container is not initialized.
   * @throws {@link ErrNoUniqueInjectionForKey} when several are bound and none is primary.
   */
  getOptional<T = unknown>(key: InjectionToken<T>): T | undefined {
    // Once start-up has failed a lookup still goes through: what was built resolves, the rest fails with that error.
    if (!this._ready && !this._initializing && this._startupFailure === undefined) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot resolve: container has not been initialized — call init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    const resolvedKey = key
    const bindings = this.getBindings<T>(resolvedKey)
    if (bindings.length === 0) {
      return undefined as T
    }

    const b = bindings[0]
    if (bindings.length > 1) {
      if (b.primary) {
        return b.factory(b.ctx!) as T
      }

      throw new ErrNoUniqueInjectionForKey(resolvedKey)
    }

    return b.factory(b.ctx!) as T
  }

  /**
   * Resolves the instance of every binding of `key`.
   *
   * @throws {@link ErrInvalidContainerState} when the container is not initialized.
   * @throws {@link ErrNoResolutionForKey} when nothing is bound to `key`.
   */
  getMany<T>(key: InjectionToken<T>): T[] {
    // Once start-up has failed a lookup still goes through: what was built resolves, the rest fails with that error.
    if (!this._ready && !this._initializing && this._startupFailure === undefined) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot resolve: container has not been initialized — call init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    const bindings = this.getBindings<T>(key)
    if (bindings.length === 0) {
      throw new ErrNoResolutionForKey(
        errMessage(`Cannot resolve key "${keyStr(key)}"`)
          .reference('@caffeinejs/di', ErrNoResolutionForKey)
          .build(),
      )
    }

    if (bindings.length === 1) {
      return [bindings[0].factory(bindings[0].ctx!) as T]
    }

    const out = new Array<T>(bindings.length)
    for (let i = 0; i < bindings.length; i++) {
      out[i] = bindings[i].factory(bindings[i].ctx!) as T
    }

    return out
  }

  /**
   * Resolves the instance of every binding of `key`, or an empty array when nothing is bound to it.
   *
   * @throws {@link ErrInvalidContainerState} when the container is not initialized.
   */
  getManyOptional<T>(key: InjectionToken<T>): T[] {
    // Once start-up has failed a lookup still goes through: what was built resolves, the rest fails with that error.
    if (!this._ready && !this._initializing && this._startupFailure === undefined) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot resolve: container has not been initialized — call init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    const bindings = this.getBindings<T>(key)
    if (bindings.length === 0) {
      return [] as T[]
    }

    if (bindings.length === 1) {
      return [bindings[0].factory(bindings[0].ctx!) as T]
    }

    const out = new Array<T>(bindings.length)
    for (let i = 0; i < bindings.length; i++) {
      out[i] = bindings[i].factory(bindings[i].ctx!) as T
    }

    return out
  }

  /**
   * Makes a {@link Provider} that resolves `key` on every `get()`. Call it once the container has compiled: the binding
   * is looked up right away.
   *
   * @throws {@link ErrNoResolutionForKey} when nothing is bound to `key`.
   */
  wrap<T = unknown>(key: InjectionToken<T>): Provider<T> {
    const binding = this.getBinding(key)
    if (binding === undefined) {
      throw new ErrNoResolutionForKey(
        errMessage(`Cannot wrap key "${keyStr(key)}": no binding registered for key "${keyStr(key)}"`)
          .reference('@caffeinejs/di', ErrNoResolutionForKey)
          .build(),
      )
    }

    return {
      get: () => binding.factory(binding.ctx!) as T,
    }
  }

  /**
   * Makes a {@link Provider} that resolves every binding of `key` on each `get()`. Call it once the container has
   * compiled: the bindings are looked up right away.
   *
   * @throws {@link ErrNoResolutionForKey} when nothing is bound to `key`.
   */
  wrapMany<T = unknown>(key: InjectionToken<T>): Provider<T[]> {
    const bindings = this.getBindings<T>(key)
    if (bindings.length === 0) {
      throw new ErrNoResolutionForKey(
        errMessage(`Cannot wrap key "${keyStr(key)}": no binding registered for key "${keyStr(key)}"`)
          .reference('@caffeinejs/di', ErrNoResolutionForKey)
          .build(),
      )
    }

    if (bindings.length === 1) {
      return {
        get: () => [bindings[0].factory(bindings[0].ctx!)] as T[],
      }
    }

    return {
      get: () => {
        const results = new Array<unknown>(bindings.length)
        for (let i = 0; i < bindings.length; i++) {
          results[i] = bindings[i].factory(bindings[i].ctx!)
        }
        return results as T[]
      },
    }
  }

  /** Makes a {@link Provider} that resolves `binding` on every `get()`. */
  wrapBinding<T = unknown>(binding: Binding<T>): Provider<T> {
    return {
      get: () => binding.factory(binding.ctx!) as T,
    }
  }

  /** Makes a {@link Provider} that resolves every one of `bindings` on each `get()`. */
  wrapBindings<T = unknown>(bindings: Binding<T>[]): Provider<T[]> {
    if (bindings.length === 1) {
      return {
        get: () => [bindings[0].factory(bindings[0].ctx!)] as T[],
      }
    }

    return {
      get: () => {
        const results = new Array<unknown>(bindings.length)
        for (let i = 0; i < bindings.length; i++) {
          results[i] = bindings[i].factory(bindings[i].ctx!)
        }
        return results as T[]
      },
    }
  }

  /**
   * The binding `key` resolves to, `undefined` when nothing is bound to it.
   *
   * @throws {@link ErrNoUniqueInjectionForKey} when several are bound and none is primary.
   */
  getBinding<T = unknown>(key: InjectionToken<T>): Binding<T> {
    const bindings = this.getBindings<T>(key)

    if (bindings.length === 0) {
      return undefined as unknown as Binding<T>
    }

    if (bindings.length > 1) {
      if (bindings[0].primary) {
        return bindings[0]
      }

      throw new ErrNoUniqueInjectionForKey(key)
    }

    return bindings[0]
  }

  /** Every binding that answers to `key`: registered under it, named after it or extending it. */
  getBindings<T = unknown>(key: InjectionToken<T>): Binding<T>[] {
    const bindings = this.bindings.get(key)
    if (bindings && bindings.length > 0) {
      return bindings as Binding<T>[]
    }

    return []
  }

  getBindingsBy(predicate: (descriptor: BindingDescriptor) => boolean): BindingDescriptor[] {
    const result: BindingDescriptor[] = []
    for (const [key, binding] of this.registry.entries()) {
      const descriptor: BindingDescriptor = { key, binding }
      if (predicate(descriptor)) {
        result.push(descriptor)
      }
    }

    return result
  }

  getBindingsByLabel(label: symbol): BindingDescriptor[] {
    return (this.bindingsByLabel.get(label) ?? []).map(([key, binding]) => ({ key, binding }))
  }

  /** Every binding whose class carries the annotation, on the class or on a member. */
  getBindingsByAnnotation(annotation: symbol | Annotation<unknown, never>): BindingDescriptor[] {
    return this.getBindingsBy(({ binding }) => binding.type !== undefined && isAnnotated(binding.type, annotation))
  }

  /** Whether a binding answers to `key`: registered under it, named after it or extending it. */
  has<T>(key: InjectionToken<T>): boolean {
    return this.getBindings(key).length > 0
  }

  /** Whether `key`, or anything it depends on, has the given scope. */
  hasScopeInGraph(key: InjectionToken, scopeID: NamedToken<Scope>): boolean {
    if (!this.has(key)) {
      return false
    }

    if (this._aspectScopeCache !== null && this._aspectScopeCache.has(scopeID)) {
      return true
    }

    // A copy: the walk consumes its queue with `shift()`, and `getBindings` hands back the container's own
    // array — walking it directly leaves the key with no bindings at all.
    return this.walkScopeGraph(new Set(), [...this.getBindings(key)], scopeID)
  }

  /**
   * Compiles an injection once into a function that resolves it on every call, as its scope says. It serves code that
   * holds an injection as data, not as a constructor parameter.
   *
   * @example
   * ```ts
   * const deps = container.resolver($i.object({ svc: PetService, audit: $i.optional(Audit) }))
   *
   * deps() // { svc: PetService, audit: Audit | undefined }
   * ```
   */
  resolver<I extends Injection>(injection: I): () => ResolveInjection<I> {
    // Once start-up has failed it still compiles: what was built resolves, the rest fails with that error.
    if (!this._ready && !this._initializing && this._startupFailure === undefined) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot compile resolver: container has not been initialized — call init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    const descriptor: InjectionDescriptor =
      typeof injection === 'object' ? (injection as InjectionDescriptor) : { key: injection }

    // There is no consumer: the injection stands on its own rather than being a component's dependency. The
    // placeholder key says so, and keeps the "do not inject a component into itself" filter — which reads the
    // consumer's own bindings — from matching anything.
    return compileDescriptorResolver(
      this,
      Keys.kStandaloneResolver,
      descriptor,
      'constructor',
      '',
      -1,
    ) as () => ResolveInjection<I>
  }

  /**
   * Builds a class, or calls a function, that is not registered, injecting its parameters. An `undefined` or `null`
   * entry is passed as it is.
   */
  build<T>(ctor: Ctor<T> | ((...args: any[]) => T), injections: (Injection | undefined | null)[] = []): T {
    return this.builder(ctor, injections)()
  }

  /**
   * Like {@link build}, but returns a function that builds an instance on each call. Every instance shares the
   * dependencies resolved here, a request-scoped one included: inject a shorter-lived one with `$i.provide`.
   */
  builder<T>(ctor: Ctor<T> | ((...args: any[]) => T), injections: (Injection | undefined | null)[] = []): () => T {
    if (this._startupFailure !== undefined) {
      throw this._startupFailure.error
    }
    if (!this._ready && !this._initializing) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot build: container has not been initialized — call init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    const isClazz = isConstructable(ctor)
    if (injections.length === 0) {
      return () => (isClazz ? new ctor() : (ctor() as T))
    }

    const resolvers = new Array<InjectionResolver>(injections.length)
    for (let i = 0; i < injections.length; i++) {
      const dep = injections[i]
      if (dep === null || dep === undefined) {
        const v = dep
        resolvers[i] = () => v as unknown
        continue
      }

      const injection = typeof dep === 'object' ? (dep as InjectionDescriptor) : { key: dep }

      // Without a key, the class being built is the consumer, which a collection leaves out.
      const consumer = (injection.key ?? (isClazz ? ctor : undefined)) as InjectionToken

      resolvers[i] = compileDescriptorResolver(this, consumer, injection, 'constructor', '', i)
    }

    const deps = new Array<unknown>(resolvers.length)
    for (let i = 0; i < resolvers.length; i++) {
      deps[i] = resolvers[i]()
    }

    if (isConstructable(ctor)) {
      return () => new ctor(...deps) as T
    }

    return () => ctor(...deps) as T
  }

  /**
   * Declares a binding for `key`, registered when the container compiles. A key takes one binding, and the decorators
   * of a class bound here are not read.
   *
   * @throws {@link ErrInvalidContainerState} once the container has registered its bindings.
   *
   * @example
   * ```ts
   * container
   *   .bind(Repository, t => t.toSelf())
   *   .bind(kPort, t => t.toValue(8080))
   * ```
   */
  bind<K extends InjectionToken<any>>(key: K, configure: (spec: BindingSpec<TokenValue<K>, K>) => void): this {
    notNil(key)

    this.assertNotRegistered('Cannot bind')

    const spec = new BindingSpec<TokenValue<K>, K>(key as InjectionToken<TokenValue<K>>, newBinding<TokenValue<K>>())

    configure(spec)

    this.declare(key as InjectionToken, spec[kBuildBinding]())

    return this
  }

  /**
   * Sets the values that `$i.config` injections read. The container keeps the object itself, not a copy.
   *
   * @throws {@link ErrInvalidContainerState} once the container has compiled.
   */
  bindConfig<T = unknown>(values: T): this {
    notNil(values, 'Parameter values must not be null or undefined')
    this.assertNotDeciding('Cannot bind values')

    if (this._ready || this._compiled) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot bind values: container has already been compiled')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    this._values = values

    return this
  }

  /**
   * Sets the provider that `$i.liveConfig` injections read through, asked on every `get()`.
   *
   * @throws {@link ErrInvalidContainerState} once the container has compiled.
   */
  bindScopedConfig<T = unknown>(provider: Provider<T>): this {
    notNil(provider, 'Parameter provider must not be null or undefined')
    this.assertNotDeciding('Cannot bind the scoped config')

    if (this._ready || this._compiled) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot bind the scoped config: container has already been compiled')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    this._scopedConfig = provider

    return this
  }

  /**
   * Replaces the {@link ContextStorage} of this container, which its request scope is built on.
   *
   * @throws {@link ErrInvalidContainerState} once the container has started compiling.
   */
  bindContextStorage(storage: ContextStorage): this {
    notNil(storage, 'Parameter storage must not be null or undefined')
    this.assertNotDeciding('Cannot bind the context storage')
    this.assertOpen('Cannot bind the context storage')

    this._contextStorage = storage

    return this
  }

  /**
   * Registers an aspect, which has to be a singleton.
   *
   * @throws {@link ErrInvalidContainerState} once the container has registered its bindings.
   *
   * @example
   * ```ts
   * container.aspect(LoggingAspect, t => t.toSelf().pointcuts($aop.forClass(UserService, 'findUser')))
   * ```
   */
  aspect<C extends Ctor<MethodAspect<any>>>(cls: C, configure: (spec: AspectSpec<InstanceType<C>, C>) => void): this {
    notNil(cls)

    this.assertNotRegistered('Cannot bind aspect')

    const binding = newBinding<InstanceType<C>>({ type: cls, scopeID: Scopes.SINGLETON, labels: [kAspectLabel] })
    const spec = new AspectSpec<InstanceType<C>, C>(cls as unknown as InjectionToken<InstanceType<C>>, binding)

    configure(spec)

    this.declare(cls as InjectionToken, spec[kBuildBinding]())

    return this
  }

  /**
   * Adds modules, which run when the container compiles.
   *
   * @throws {@link ErrInvalidContainerState} once the container has started compiling.
   */
  addModules(module: Module | ModuleFn, ...rest: Array<Module | ModuleFn>): void {
    this.assertOpen('Cannot add modules')

    this.modules.push(module, ...rest)
  }

  /**
   * Adds active profiles.
   *
   * @throws {@link ErrInvalidContainerState} once the container has started compiling.
   */
  addProfiles(profile: string, ...profiles: string[]): void {
    this.assertOpen('Cannot add profiles')

    notNil(profile, `Parameter profile must not be null or undefined`)

    this._profiles.add(profile)
    for (const p of profiles) {
      this._profiles.add(p)
    }
  }

  /**
   * Framework internal: only CaffeineJS packages call it, never an application or its tests. To choose between bindings
   * in an application, use a profile or a condition. To replace one in a test, use `TestContainer.override()` from
   * `@caffeinejs/testing`.
   *
   * Adds a step that changes the bindings once every one is registered and its profiles and conditions are decided,
   * and before any is resolved. Overrides run in the order they were added, when the container compiles.
   *
   * A binding an override adds is decided right after it: its profiles and conditions apply as to any other.
   *
   * @throws {@link ErrInvalidContainerState} if the container has started compiling
   *
   * @internal
   */
  overrides(override: ContainerOverride): this {
    notNil(override)

    this.assertOpen('Cannot add overrides')

    this.overriders.push(override)

    return this
  }

  /**
   * Captures what the container was told to hold, for a test to {@link restore} into another one. Instances are not
   * part of it.
   */
  snapshot(): Snapshot {
    const declarations: Declaration[] = []
    for (const { key, binding } of this.declared.slice(this.ownDeclarations)) {
      declarations.push({ key, binding: copyBinding(binding) })
    }

    return new Snapshot({
      declarations,
      modules: [...this.modules],
      profiles: [...this._profiles],
      decorators: this._decorators,
      values: this._values,
      scopedConfig: this._scopedConfig,
    })
  }

  /**
   * Adds what a snapshot holds to this container. The values and the scoped config it carries replace the ones bound
   * here.
   *
   * @throws {@link ErrInvalidContainerState} once the container has started compiling.
   */
  restore(snap: Snapshot): void {
    this.assertOpen('Cannot restore')

    for (const { key, binding } of snap.declarations()) {
      this.declared.push({ key, binding: copyBinding(binding) })
    }

    this.modules.push(...snap.modules)

    for (const profile of snap.profiles) {
      this._profiles.add(profile)
    }

    this._decorators = snap.decorators

    if (snap.values !== undefined) {
      this._values = snap.values
    }

    if (snap.scopedConfig !== undefined) {
      this._scopedConfig = snap.scopedConfig
    }
  }

  /**
   * Destroys the instances the container holds. The next resolution builds new ones, except for async bindings, which
   * are rebuilt here.
   */
  resetInstances(): Promise<void> {
    // One after the other: an earlier rebuild never lands after a later reset destroyed what it was handed.
    const reset = this._bulkReset.then(() => this.resetAll())
    this._bulkReset = reset.catch(() => undefined)

    return reset
  }

  private resetAll(): Promise<void> {
    return this.resetInOrder([...this.registry.values()], () => undefined)
  }

  // Resets `targets`: the synchronous ones together, then the async ones torn down after their dependants and rebuilt
  // after their dependencies. A binding `selfRefresher` answers for is refreshed with what it returns instead, at the
  // step its rebuild would take.
  private async resetInOrder(
    targets: Binding[],
    selfRefresher: (binding: Binding) => (() => unknown) | undefined,
  ): Promise<void> {
    this.refuseAfterFailedStartup()
    const failures: unknown[] = []
    const settle = (work: Promise<unknown>): Promise<void> =>
      work.then(
        () => undefined,
        (err: unknown) => void failures.push(err),
      )
    // A hook that cannot be read fails its own binding, at its own step.
    const lookUp = (b: Binding): (() => unknown) | undefined => {
      try {
        return selfRefresher(b)
      } catch (err) {
        return () => {
          throw err
        }
      }
    }
    const own = new Map(targets.map(b => [b.id, lookUp(b)]))
    const ids = new Set(targets.map(b => b.id))
    const asyncEntries = this._sortedAsyncEntries.filter(([, b]) => ids.has(b.id))
    const rebuild = (b: Binding, reset: () => Promise<unknown>): Promise<unknown> => {
      const refresh = own.get(b.id)
      return refresh === undefined ? reset() : Promise.resolve().then(refresh)
    }

    await Promise.all(targets.filter(b => !b.async).map(b => settle(rebuild(b, () => this.resetBinding(b)))))
    await [...asyncEntries]
      .reverse()
      .reduce<Promise<void>>(
        (previous, [, b]) =>
          previous.then(() => (own.get(b.id) === undefined ? settle(this.preDestroyBinding(b)) : undefined)),
        Promise.resolve(),
      )
    await asyncEntries.reduce<Promise<void>>(
      (previous, [k, b]) => previous.then(() => settle(rebuild(b, () => this.resolveAsyncBinding(k, b)))),
      Promise.resolve(),
    )

    if (failures.length > 0) {
      throw failures[0]
    }
  }

  /** Destroys the instances bound to `key`, as {@link resetInstances} does for all. */
  async resetInstance(key: InjectionToken): Promise<void> {
    notNil(key)
    this.refuseAfterFailedStartup()

    const bindings = this.getBindings(key)
    const asyncBindings = bindings.filter(b => b.async)

    if (asyncBindings.length === 0) {
      await Promise.all(bindings.map(b => this.dropAndDestroy(b)))

      return
    }

    const asyncIds = new Set(asyncBindings.map(b => b.id))
    for (const [k, b] of this._sortedAsyncEntries.filter(([, b]) => asyncIds.has(b.id))) {
      await this.preDestroyBinding(b).finally(() => this.resolveAsyncBinding(k, b))
    }

    await Promise.all(bindings.filter(b => !b.async).map(b => this.dropAndDestroy(b)))

    return
  }

  /** Destroys the instance of one binding, as {@link resetInstances} does for all. */
  async resetBinding(binding: Binding): Promise<void> {
    this.refuseAfterFailedStartup()
    if (binding.async) {
      return this.preDestroyBinding(binding).finally(() => this.resolveAsyncBinding(binding.ctx!.key, binding))
    }

    return this.dropAndDestroy(binding)
  }

  /**
   * Compiles the container, builds its eager and async instances and runs the bootstrap hooks. After a failure the
   * container stays failed: construct a new one.
   *
   * @throws {@link ErrUnresolvableDependencies} when injections cannot be resolved, reporting all of them.
   */
  async init(): Promise<void> {
    if (this._ready) {
      return
    }
    // A container whose start-up failed stays failed.
    if (this._startupFailure !== undefined) {
      throw this._startupFailure.error
    }

    try {
      await this.compile()
    } catch (error) {
      this.failStartup(error)
      throw error
    }

    this._initializing = true

    try {
      await this.resolveAsyncBindings()

      // Checked for every binding before an eager one is created: a missing scope fails start-up with none built.
      const eager: Binding[] = []
      for (const [key, binding] of this.registry.entries()) {
        if (binding.async) {
          continue
        }

        const scope = this.scopes.get(binding.scopeID)
        if (scope === undefined && binding.scopeID !== Scopes.TRANSIENT) {
          throw this.scopeNotRegistered(key, binding.scopeID)
        }

        if (binding.lazy || (scope?.lazy ?? true)) {
          continue
        }

        eager.push(binding)
      }

      // Once one fails, the factories not yet run are skipped: a singleton whose factory threw caches nothing, so a
      // dependant created after it would run that factory again.
      await Promise.all(
        eager.map(binding =>
          Promise.resolve()
            .then(() => {
              if (this._startupFailure !== undefined) {
                // Created by an earlier binding's resolution: waited on like the rest, so its failure reaches init().
                const cached: unknown = this.scopes.get(binding.scopeID)?.cachedInstance(binding)
                return cached === undefined ? kSkipped : cached
              }
              try {
                return binding.factory(binding.ctx!) as unknown
              } catch (error) {
                this.failStartup(error)
                throw error
              }
            })
            .then(instance => {
              if (instance !== kSkipped) {
                this.hooks.emit('onBindingInitialized', { key: binding.ctx!.key, binding, instance, async: false })
              }
            })
            .catch(error => {
              this.failStartup(error)
              this.hooks.emit('onBindingInitializationFailed', { key: binding.ctx!.key, binding, error, async: false })
              throw error
            }),
        ),
      )

      for (const [, binding] of this.sortBootstrapBindings()) {
        const instance = binding.factory(binding.ctx!)
        await binding.bootstrap!(instance)
      }

      this._ready = true
    } catch (error) {
      this.failStartup(error)
      throw error
    } finally {
      this._initializing = false
    }
  }

  // A reset destroys and builds: once start-up has failed, it is refused with that failure.
  private refuseAfterFailedStartup(): void {
    if (this._startupFailure !== undefined) {
      throw this._startupFailure.error
    }
  }

  /** Makes every binding not yet created fail with `error`, the first that failed start-up. */
  private failStartup(error: unknown): void {
    if (this._startupFailure !== undefined) {
      return
    }
    this._startupFailure = { error }

    for (const binding of this.registry.values()) {
      const scope = this.scopes.get(binding.scopeID)
      const resolve = binding.factory
      binding.factory = ctx => {
        if (scope !== undefined && scope.cachedInstance(binding) !== undefined) {
          return resolve(ctx)
        }
        throw error
      }
    }
  }

  /**
   * Destroys the instances the container holds, in reverse creation order. A destroy hook that fails does not stop the
   * others.
   *
   * @throws {@link AggregateError} with what the hooks threw.
   */
  async dispose(): Promise<void> {
    const created: ScopedInstance[] = []
    for (const scope of this.scopes.values()) {
      for (const entry of scope.instances()) {
        created.push(entry)
      }
    }

    created.sort((a, b) => b.sequence - a.sequence)

    const seen = new Set<object>()
    const errors: unknown[] = []

    try {
      for (const { binding, instance } of created) {
        if (binding.preDestroy === undefined) {
          continue
        }

        // Only reference types are deduplicated: two bindings holding the number 8080 are two settings, not
        // one resource, and each keeps its hook.
        if (instance !== null && (typeof instance === 'object' || typeof instance === 'function')) {
          if (seen.has(instance as object)) {
            continue
          }

          seen.add(instance as object)
        }

        try {
          await binding.preDestroy(instance)
        } catch (error) {
          errors.push(error)
        }
      }

      for (const scope of this.scopes.values()) {
        scope.clear()
      }
    } finally {
      this._ready = false
      this.hooks.emit('onDisposed')
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, `${errors.length} component(s) failed during disposal`)
    }
  }

  entries(): IterableIterator<[InjectionToken, Binding]> {
    return this.registry.entries()
  }

  /** Describes the bindings, for debugging. */
  toString(): string {
    return (
      `${this.constructor.name}(profiles=[${[...this.profiles].join(', ')}], count=${this.size}) {` +
      '\n' +
      Array.from(this.entries())
        .map(
          ([key, binding]) =>
            `${keyStr(key)}: ` +
            `names=[${binding.names?.map(x => keyStr(x)).join(', ')}], ` +
            `scope=${binding.scopeID.toString()}, ` +
            `injections=[${binding.injections
              ?.map(
                spec =>
                  '[' +
                  keyStr(spec.key ?? spec.label) +
                  `: optional=${spec.optional || false}, resolvers=[${spec.resolvers?.map(s => keyStr(s.name)).join(', ') ?? ''}]]`,
              )
              .join(', ')}], ` +
            `lazy=${binding.lazy}, ` +
            `factory=${binding.factory?.constructor?.name}`,
        )
        .join('\n, ') +
      '\n}'
    )
  }

  /** Same as {@link dispose}, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose()
  }

  [Symbol.iterator](): IterableIterator<[InjectionToken, Binding]> {
    return this.registry.entries()
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString()
  }

  /** Registers a copy of the binding, completed with the container's defaults. */
  private configureBinding<T>(key: InjectionToken<T>, config: Binding<T>): void {
    notNil(key)
    notNil(config)

    if (this.registry.has(key)) {
      throw new ErrDuplicateBinding(key)
    }

    if (config.async) {
      assertAsyncBinding(key, config)
    }

    // A copy, so that nothing done to the registered binding reaches the declared one a snapshot is taken from.
    const binding = copyBinding(config)
    if (config.async && !binding.scopeID) {
      binding.scopeID = Scopes.SINGLETON
    }

    const scopeID = binding.scopeID ? binding.scopeID : this.scopeID

    adoptLifecycleHooks(key, binding)

    const scope = this.scopes.get(scopeID)
    if (scope === undefined && scopeID !== Scopes.TRANSIENT) {
      throw this.scopeNotRegistered(key, scopeID)
    }

    binding.scopeID = scopeID
    binding.lazy = binding.lazy ?? this.lazy ?? scope?.lazy ?? true

    this.registry.set(key, binding)
    // Joins the bindings already answering to the key through a name or a base rather than replacing them, so the
    // order they were registered in does not decide what the key resolves to.
    this.mapUnder(key, binding)

    this.mapNamed(binding)
    this.mapLabeled(key, binding)
    this.mapAbstract(binding)

    if (binding.scopeID === Scopes.REQUEST) {
      this._hasRequestScope = true
    }

    if (binding.async) {
      this._hasAsync = true
    }

    if (binding.bootstrap !== undefined) {
      if (binding.scopeID !== Scopes.SINGLETON) {
        throw new ErrInvalidBinding(
          errMessage(
            `Cannot configure binding "${keyStr(key)}": bootstrap hooks are only allowed on singleton-scoped bindings`,
          )
            .reference('@caffeinejs/di', ErrInvalidBinding)
            .build(),
        )
      }

      this._bootstrapBindings.set(key, binding)
    }
  }

  private async refresh(target?: symbol | Binding): Promise<void> {
    if (typeof target === 'object' && target.scopeID !== Scopes.REFRESH) {
      throw new ErrNotRefreshable(keyStr(target.ctx?.key ?? (target.type as InjectionToken | undefined)))
    }

    const scope = this.scopes.get(Scopes.REFRESH) as RefreshScope
    // In the bulk reset queue: a refresh never interleaves with another refresh or a bulk reset.
    const refresh = this._bulkReset.then(() => this.resetInOrder(scope.targets(target), b => scope.selfRefresher(b)))
    this._bulkReset = refresh.catch(() => undefined)

    return refresh
  }

  private unref(key: InjectionToken) {
    const binding = this.registry.get(key)
    if (binding === undefined) {
      return
    }

    // Only this binding leaves the list under its key: a binding named after the key or extending it still
    // answers to it.
    this.unmapMemberships(binding)
    this.unmapFrom(key, binding)

    this.registry.delete(key)
    this._bootstrapBindings.delete(key)
  }

  /**
   * Takes the binding out of every list it joined through its names, labels and base.
   */
  private unmapMemberships(binding: Binding): void {
    for (const label of binding.labels) {
      this.releaseMember(this.labelMembers, label, binding.id)

      const list = this.bindingsByLabel.get(label)
      if (list) {
        const idx = list.findIndex(([, b]) => b.id === binding.id)
        if (idx !== -1) {
          list.splice(idx, 1)
        }
        if (list.length === 0) {
          this.bindingsByLabel.delete(label)
        }
      }
    }

    for (const name of binding.names) {
      this.unmapFrom(name, binding)
    }

    if (binding.extend) {
      this.unmapFrom(binding.extend, binding)
    }
  }

  private unmapFrom(key: InjectionToken | Identifier, binding: Binding): void {
    this.releaseMember(this.bindingMembers, key, binding.id)

    const list = this.bindings.get(key)
    if (list === undefined) {
      return
    }

    const idx = list.findIndex(b => b.id === binding.id)
    if (idx !== -1) {
      list.splice(idx, 1)
    }
    if (list.length === 0) {
      this.bindings.delete(key)
    }
  }

  // Drops the instance of a synchronous binding, then runs its hook: a resolution meanwhile builds a new one.
  private async dropAndDestroy(binding: Binding): Promise<void> {
    const scope = this.scopes.get(binding.scopeID)
    if (scope === undefined) {
      return this.preDestroyBinding(binding)
    }

    const dropped = scope.cachedInstance<any>(binding)
    await scope.reset(binding)

    if (binding.preDestroy === undefined) {
      return
    }

    const instance = await dropped
    if (instance !== undefined) {
      await binding.preDestroy(instance)
    }
  }

  private async preDestroyBinding(binding: Binding): Promise<void> {
    if (binding.preDestroy === undefined) {
      return
    }

    const scope = this.scopes.get(binding.scopeID)
    if (scope === undefined) {
      if (binding.scopeID !== Scopes.TRANSIENT) {
        throw this.scopeNotRegistered(binding.ctx?.key, binding.scopeID)
      }
      return
    }

    const cached = await scope.cachedInstance<any>(binding)
    if (cached !== undefined) {
      return binding.preDestroy!(cached)
    }
  }

  private matchesProfiles(profiles: Set<string> | undefined): boolean {
    if (!profiles || profiles.size === 0) {
      return true
    }

    const active = this._profiles
    if (active.size === 0) {
      return false
    }

    for (const p of profiles) {
      if (active.has(p)) {
        return true
      }
    }

    return false
  }

  /** Records that `id` sits in the list under `key`, and returns `false` when it already did. */
  private claimMember<K>(index: Map<K, Set<number>>, key: K, id: number): boolean {
    const ids = index.get(key)
    if (ids === undefined) {
      index.set(key, new Set([id]))
      return true
    }

    if (ids.has(id)) {
      return false
    }

    ids.add(id)

    return true
  }

  private releaseMember<K>(index: Map<K, Set<number>>, key: K, id: number): void {
    const ids = index.get(key)
    if (ids === undefined) {
      return
    }

    ids.delete(id)

    if (ids.size === 0) {
      index.delete(key)
    }
  }

  private mapLabeled(key: InjectionToken, binding: Binding): void {
    for (const label of binding.labels) {
      if (!this.claimMember(this.labelMembers, label, binding.id)) {
        continue
      }

      const list = this.bindingsByLabel.get(label)
      if (list === undefined) {
        this.bindingsByLabel.set(label, [[key, binding]])
      } else {
        list.push([key, binding])
      }
    }
  }

  private mapNamed(binding: Binding): void {
    for (const name of binding.names) {
      this.mapUnder(name, binding)
    }
  }

  private mapAbstract(binding: Binding): void {
    if (binding.configuration) {
      return
    }

    const base = binding.extend
    if (base === undefined) {
      return
    }

    const baseReg = this.registry.get(base)
    if (baseReg !== undefined && baseReg.type === base) {
      const childName = (binding.type as Ctor | undefined)?.name ?? String(binding.type)
      const baseName = (base as Ctor).name ?? String(base)
      throw new ErrInjectableBase(childName, baseName)
    }

    this.mapUnder(base, binding)
  }

  /** Adds the binding to the list of bindings that answer to `key`, keeping a primary first. */
  private mapUnder(key: InjectionToken | Identifier, binding: Binding): void {
    const list = this.bindings.get(key)
    if (!list) {
      this.claimMember(this.bindingMembers, key, binding.id)
      this.bindings.set(key, [binding])
      return
    }

    if (this.claimMember(this.bindingMembers, key, binding.id)) {
      if (binding.primary) {
        if (list.some(b => b.primary)) {
          throw new ErrMultiplePrimary(key)
        }

        list.unshift(binding)
      } else {
        list.push(binding)
      }

      return
    }

    // Already mapped. Only a primary can still need to move, so the index is worth locating only then.
    if (!binding.primary) {
      return
    }

    const idx = list.findIndex(b => b.id === binding.id)
    if (idx > 0) {
      if (list.some((b, i) => b.primary && i !== idx)) {
        throw new ErrMultiplePrimary(key)
      }

      list.splice(idx, 1)
      list.unshift(binding)
    }
  }

  /**
   * Registers every binding and checks that every injection can be resolved, without building an instance. {@link init}
   * runs it: call it alone to check the wiring, as in a test.
   *
   * @throws {@link ErrDuplicateBinding} when a key ends up with more than one binding.
   * @throws {@link ErrUnresolvableDependencies} when injections cannot be resolved, reporting all of them.
   */
  compile(): Promise<void> {
    this._compilation ??= this.compileOnce()

    return this._compilation
  }

  private async compileOnce(): Promise<void> {
    await this.registerAll()

    if (this.circularReferences) {
      checkCircularReferences(this.registry, this)
    }

    checkScopes({ mode: this.scopeCheckMode, scopes: this.scopes, registry: this.registry, lookup: this })

    const aspects = this.bindingsByLabel.get(kAspectLabel)

    checkAspects(aspects ?? [])

    if (aspects !== undefined) {
      this._weavingMap = buildWeavingMap(this)
      const aopInterceptors = buildAOPInterceptors(this, this._weavingMap)
      for (const [key, binding] of this.registry.entries()) {
        const ctor = binding.type ?? (typeof key === 'function' ? (key as Function) : null)
        if (ctor) {
          const interceptor = aopInterceptors.get(ctor)
          if (interceptor) {
            binding.interceptors.unshift(interceptor)
          }
        }
      }
    }

    this._aspectScopeCache = this.computeAspectScopeCache()

    const unresolved: UnresolvedInjection[] = []
    for (const [key, binding] of this.registry.entries()) {
      compileInjectionResolvers(this, key, binding, unresolved)
    }

    if (unresolved.length > 0) {
      throw new ErrUnresolvableDependencies(
        unresolved.map(({ issue }) => issue),
        unresolved.map(({ error }) => error),
      )
    }

    for (const [key, binding] of this.registry.entries()) {
      compileFactory(this, this.scopes, key, binding)
    }

    // Here, so a bulk reset before `init()` rebuilds them in order too.
    this._sortedAsyncEntries = this.sortAsyncBindings()

    this._compiling = false
    this._compiled = true
  }

  /**
   * Registers every binding and decides its profiles, conditions and overrides, once.
   */
  private registerAll(): Promise<void> {
    this._registration ??= this.registerOnce()

    return this._registration
  }

  private async registerOnce(): Promise<void> {
    this._compiling = true

    // One storage for the request scope and for whatever injects ContextStorage.
    const storage = this._contextStorage
    if (storage !== undefined) {
      this.bind(ContextStorage, t => t.toValue(storage).lifetime(Scopes.SINGLETON).byPassPostProcessors().internal())
      const requestScope = new RequestScope(storage)
      this.scopes.set(Scopes.REQUEST, requestScope)
      this.requestScopeManager.run = requestScope.run.bind(requestScope)
      this.requestScopeManager.enter = requestScope.enter.bind(requestScope)
    }

    if (this._decorators) {
      this.autoWire()
    }

    for (const { key, binding } of this.declared) {
      this.register(key, binding)
    }

    await runModules(this.modules, this)

    this.decideConditions()

    if (this.overriders.length > 0) {
      const ops = this.overrideOps()
      for (const override of this.overriders) {
        await override(ops)
        this.decideConditions()
      }
    }

    // Modules and overrides have bound what they bind. A binding declared from here on would miss the conditions,
    // the overrides and the hooks, so there is none, not even from a listener of the hooks below.
    this._registered = true

    for (const [key, binding] of this.registry) {
      this.hooks.emit('onBindingRegistered', { key, binding })
    }
    for (const [key, binding] of this._dropped) {
      this.hooks.emit('onBindingNotRegistered', { key, binding })
    }
    this._dropped = []
  }

  /**
   * Registers the decorated bindings, with the same {@link register} every other binding goes through.
   */
  private autoWire(): void {
    for (const [key, config] of getBindingConfigurations()) {
      if (!hasInjectable(key)) {
        throw new ErrOrphanedBindingConfig(key)
      }

      const binding = config.binding()

      this.hooks.emit('onDecoratedBinding', { key, binding })
      this.register(key, binding)
    }

    for (const [key, config] of providedBindingConfigurations()) {
      const binding = config.binding()

      this.hooks.emit('onDecoratedBinding', { key, binding })
      this.register(key, binding)
    }
  }

  /**
   * Keeps a binding declared before the container compiles, or registers it right away while it compiles: in a
   * module or an override.
   */
  private declare(key: InjectionToken, binding: Binding): void {
    if (!this._compiling) {
      this.declared.push({ key, binding })
      return
    }

    this.register(key, binding)
  }

  /**
   * Registers a binding, holds it while its conditions are undecided, or drops it when its profiles do not match.
   *
   * @throws {@link ErrDuplicateBinding} when a binding is already registered under the key.
   */
  private register(key: InjectionToken, binding: Binding): void {
    const parent = configurationOf(binding)

    if (!this.matchesProfiles(binding.profiles) || (parent !== undefined && this.isDropped(parent))) {
      this._dropped.push([key, binding])
      return
    }

    if (binding.conditions.length > 0 || (parent !== undefined && this.isHeld(parent))) {
      this._held.push({ key, binding })
      return
    }

    this.configureBinding(key, binding)
  }

  /**
   * Replaces whatever answers to the key, registered or held, with the given binding.
   */
  private replace(key: InjectionToken, binding: Binding): void {
    this.unbind(key)

    const held = this._held
    this._held = []
    for (const entry of held) {
      if (entry.key === key) {
        this._dropped.push([entry.key, entry.binding])
      } else {
        this._held.push(detachFrom(entry, key))
      }
    }

    // Rebinding replaces everything that answers to the key, not only the binding registered under it: a binding
    // named after the key or extending it would otherwise stay a candidate beside the replacement. Those bindings
    // stay registered under their own keys.
    this.bindings.delete(key)
    this.bindingMembers.delete(key)

    this.register(key, binding)
  }

  private unbind(key: InjectionToken): void {
    const binding = this.registry.get(key)
    if (binding === undefined) {
      return
    }

    this.unref(key)
    this._dropped.push([key, binding])
  }

  private isHeld(key: InjectionToken): boolean {
    return this._held.some(entry => entry.key === key)
  }

  private isDropped(key: InjectionToken): boolean {
    return !this.registry.has(key) && !this.isHeld(key)
  }

  /**
   * Decides the held bindings, with the rules in `conditional.ts`.
   */
  private decideConditions(): void {
    const held = this._held
    if (held.length === 0) {
      return
    }

    this._held = []

    this._deciding = true
    try {
      decideConditions(held, this.conditionOps())
    } finally {
      this._deciding = false
    }
  }

  private conditionOps(): ConditionOps {
    return {
      has: key => this.has(key),
      hasValues: () => this.hasValues,
      values: () => this.values,
      register: (key, binding) => this.configureBinding(key, binding),
      drop: (key, binding) => {
        this._dropped.push([key, binding])
      },
    }
  }

  private overrideOps(): OverrideOps {
    return {
      entries: () => this.entries(),
      getBindings: key => this.getBindings(key),
      has: key => this.has(key),
      bind: (key, configure) => {
        this.bind(key, configure)
      },
      rebind: <K extends InjectionToken<any>>(
        key: K,
        configure: (spec: BindingSpec<TokenValue<K>, K>) => void,
      ): void => {
        notNil(key)

        this.assertNotRegistered('Cannot rebind')

        const spec = new BindingSpec<TokenValue<K>, K>(
          key as InjectionToken<TokenValue<K>>,
          newBinding<TokenValue<K>>(),
        )

        configure(spec)

        this.replace(key as InjectionToken, spec[kBuildBinding]())
      },
      unbind: key => this.unbind(key),
    }
  }

  private scopeNotRegistered(key: InjectionToken | undefined, scopeID: NamedToken<Scope>): ErrScopeNotRegistered {
    if (scopeID === Scopes.REQUEST) {
      return new ErrScopeNotRegistered(
        key,
        scopeLabel(scopeID),
        'the container has no context storage',
        'Bind a context storage before init() with container.bindContextStorage(storage)',
        'Register a factory before constructing the container with bindContextStorageFactory(factory)',
      )
    }

    return new ErrScopeNotRegistered(
      key,
      scopeLabel(scopeID),
      'it is not registered',
      'Register the scope with bindScope() before constructing the container',
    )
  }

  private refuseRequestScope(): never {
    if (!(this._compiling || this._compiled || this._ready)) {
      throw new ErrInvalidContainerState(
        errMessage('Cannot open a request scope: the container has not initialized')
          .solutions('Call container.init() first')
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }

    throw new ErrNoContextStorage('open a request scope')
  }

  private assertOpen(action: string): void {
    if (this._compiling || this._compiled || this._ready) {
      throw new ErrInvalidContainerState(
        errMessage(`${action}: container has already started compiling`)
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }
  }

  private assertNotRegistered(action: string): void {
    this.assertNotDeciding(action)

    if (this._registered || this._compiled || this._ready) {
      throw new ErrInvalidContainerState(
        errMessage(`${action}: container has already registered its bindings`)
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }
  }

  private assertNotDeciding(action: string): void {
    if (this._deciding) {
      throw new ErrInvalidContainerState(
        errMessage(`${action}: the container is deciding conditions`)
          .reference('@caffeinejs/di', ErrInvalidContainerState)
          .build(),
      )
    }
  }

  private async resolveAsyncBinding(key: InjectionToken, binding: Binding): Promise<void> {
    const scope = this.scopes.get(binding.scopeID) as SingletonScope
    // Started inside the chain: a factory's injections resolve before it runs, and one that throws fails this binding.
    await Promise.resolve()
      .then(() => binding.unscopedFactory({ container: this, key, binding }) as Promise<unknown>)
      .then(instance => {
        scope.set(binding, instance)
        this.hooks.emit('onBindingInitialized', { key, binding, instance, async: true })
      })
      .catch(error => {
        this.hooks.emit('onBindingInitializationFailed', { key, binding, error, async: true })
        throw error
      })
  }

  private async resolveAsyncBindings(): Promise<void> {
    for (const [key, binding] of this._sortedAsyncEntries) {
      const scope = this.scopes.get(binding.scopeID) as SingletonScope
      if (scope.cachedInstance(binding) != null) {
        continue
      }
      await this.resolveAsyncBinding(key, binding)
    }
  }

  /** The async bindings, each after every async binding its resolution reaches. */
  private sortAsyncBindings(): [InjectionToken, Binding][] {
    if (!this._hasAsync) {
      return []
    }

    const asyncEntries = [...this.registry.entries()].filter(([, b]) => b.async)
    const asyncKeys = new Map<Binding, InjectionToken>(asyncEntries.map(([key, binding]) => [binding, key]))
    return this.topoSortEntries(
      asyncEntries,
      binding => this.asyncReach(binding, asyncKeys, this._weavingMap),
      kAspectLabel,
    )
  }

  /** The keys of the async bindings that resolving `start` reaches, stopping at each async binding it meets. */
  private asyncReach(
    start: Binding,
    asyncKeys: Map<Binding, InjectionToken>,
    weaving: ReturnType<typeof buildWeavingMap> | undefined,
  ): InjectionToken[] {
    const reached: InjectionToken[] = []
    const seen = new Set<Binding>([start])

    const reach = (binding: Binding): void => {
      if (seen.has(binding)) {
        return
      }
      seen.add(binding)

      const key = asyncKeys.get(binding)
      if (key !== undefined) {
        reached.push(key)
        return
      }
      dependencies(binding)
    }

    const follow = (owner: Binding, injection: ObjectInjection): void => {
      if ('children' in injection) {
        for (const prop of Reflect.ownKeys(injection.children)) {
          follow(owner, injection.children[prop])
        }
        return
      }
      if (injection.resolvers?.some(resolver => resolver.name === BuiltInResolvers.PROVIDER)) {
        return
      }
      const object = injection.resolvers?.find(resolver => resolver.name === BuiltInResolvers.OBJECT)
      if (object !== undefined) {
        follow(owner, object.args as ObjectInjections)
        return
      }
      // A lone, required deferred key resolves through a proxy, later; an optional or collected one resolves at once.
      if (injection.key instanceof DeferredCtor && !collectsMany(injection) && !injection.optional) {
        return
      }
      this.builtFor(injection, owner).forEach(reach)
    }

    const dependencies = (binding: Binding): void => {
      for (const injection of binding.injections) {
        follow(binding, injection)
      }
      for (const injection of binding.injectableProperties.values()) {
        follow(binding, injection)
      }
      if (binding.source !== undefined) {
        for (const configuration of this.getBindings(binding.source.ctor)) {
          reach(configuration)
        }
      }
      const ctor = binding.type ?? (typeof binding.ctx?.key === 'function' ? binding.ctx.key : undefined)
      for (const entry of (ctor === undefined ? undefined : weaving?.get(ctor)) ?? []) {
        for (const aspect of this.getBindings(entry.aspectKey)) {
          reach(aspect)
        }
      }
    }

    dependencies(start)

    return reached
  }

  private sortBootstrapBindings(): [InjectionToken, Binding][] {
    if (this._bootstrapBindings.size === 0) {
      return []
    }

    return this.topoSortEntries([...this._bootstrapBindings.entries()], binding => this.keysToBootstrapFirst(binding))
  }

  /** The keys of what the binding receives, so its hook runs after theirs. */
  private keysToBootstrapFirst(binding: Binding): InjectionToken[] {
    const isProvider = (injection: InjectionDescriptor): boolean => namesResolver(injection, BuiltInResolvers.PROVIDER)
    // A lone deferred key orders nothing, and a provider only in the constructor.
    const keys = binding.injections.filter(isProvider).map(injection => injection.key as InjectionToken)

    for (const injection of [...binding.injections, ...binding.injectableProperties.values()]) {
      if (!isProvider(injection) && (!(injection.key instanceof DeferredCtor) || collectsMany(injection))) {
        keys.push(...this.builtFor(injection, binding).map(built => built.ctx!.key))
      }
    }

    return keys
  }

  /** The bindings built to resolve an injection: what it receives, and for a map the named ones only. */
  private builtFor(injection: InjectionDescriptor, owner: Binding): Binding[] {
    const received = receivedBindings(this, injection, owner.ctx?.key)

    return namesResolver(injection, BuiltInResolvers.MAP)
      ? received.filter(binding => binding.names.length > 0)
      : received
  }

  /**
   * Sorts `entries` by the dependencies they have on each other, leaving them as they are when a cycle prevents it.
   *
   * @param priorityLabel - Bindings carrying it go first among those that are ready.
   */
  private topoSortEntries(
    entries: [InjectionToken, Binding][],
    dependencies: (binding: Binding) => Iterable<InjectionToken>,
    priorityLabel?: symbol,
  ): [InjectionToken, Binding][] {
    if (entries.length < 2) {
      return entries
    }

    const keySet = new Set<InjectionToken>(entries.map(([k]) => k))
    const adjList = new Map<InjectionToken, InjectionToken[]>()
    const inDegree = new Map<InjectionToken, number>()

    for (const [key] of entries) {
      adjList.set(key, [])
      inDegree.set(key, 0)
    }

    for (const [key, binding] of entries) {
      const depKeys = new Set<InjectionToken>([...dependencies(binding)].filter(k => k !== key && keySet.has(k)))

      for (const dep of depKeys) {
        adjList.get(dep)!.push(key)
        inDegree.set(key, inDegree.get(key)! + 1)
      }
    }

    const priorityQueue: InjectionToken[] = []
    const otherQueue: InjectionToken[] = []
    for (const [key, deg] of inDegree) {
      if (deg === 0) {
        if (priorityLabel !== undefined && this.registry.get(key)?.labels.includes(priorityLabel)) {
          priorityQueue.push(key)
        } else {
          otherQueue.push(key)
        }
      }
    }
    const queue: InjectionToken[] = [...priorityQueue, ...otherQueue]

    const result: [InjectionToken, Binding][] = []
    while (queue.length > 0) {
      const key = queue.shift()!
      result.push([key, this.registry.get(key)!])
      for (const dependent of adjList.get(key)!) {
        const newDeg = inDegree.get(dependent)! - 1
        inDegree.set(dependent, newDeg)
        if (newDeg === 0) {
          if (priorityLabel !== undefined && this.registry.get(dependent)?.labels.includes(priorityLabel)) {
            queue.unshift(dependent)
          } else {
            queue.push(dependent)
          }
        }
      }
    }

    return result.length === entries.length ? result : entries
  }

  // The queue is consumed with a cursor rather than `shift()`, which is O(n) per dequeue, and dependencies are
  // walked in place rather than gathered into a fresh array per node.
  private walkScopeGraph(visited: Set<number>, queue: Binding[], scopeID: NamedToken<Scope>): boolean {
    for (let i = 0; i < queue.length; i++) {
      const binding = queue[i]
      if (visited.has(binding.id)) {
        continue
      }

      visited.add(binding.id)

      if (binding.scopeID === scopeID) {
        return true
      }

      this.enqueueDependencies(binding, visited, queue)
    }

    return false
  }

  private enqueueDependencies(binding: Binding, visited: Set<number>, queue: Binding[]): void {
    const push = (injection: InjectionDescriptor): void => {
      if (injection.key instanceof DeferredCtor) {
        return
      }

      const deps = selectedBindings(this, injection, binding.ctx?.key)
      for (let i = 0; i < deps.length; i++) {
        if (!visited.has(deps[i].id)) {
          queue.push(deps[i])
        }
      }
    }

    for (let i = 0; i < binding.injections.length; i++) {
      push(binding.injections[i])
    }

    for (const injection of binding.injectableProperties.values()) {
      push(injection)
    }
  }

  private computeAspectScopeCache(): Set<NamedToken<Scope>> {
    const scopes = new Set<NamedToken<Scope>>()
    const aspects = this.bindingsByLabel.get(kAspectLabel) ?? []
    if (aspects.length === 0) {
      return scopes
    }

    const queue: Binding[] = aspects.map(([, b]) => b)
    const visited = new Set<number>()

    for (let i = 0; i < queue.length; i++) {
      const binding = queue[i]
      if (visited.has(binding.id)) {
        continue
      }

      visited.add(binding.id)
      scopes.add(binding.scopeID)

      this.enqueueDependencies(binding, visited, queue)
    }

    return scopes
  }
}

/**
 * Refuses what an async binding cannot be: lazy, scoped other than singleton or refresh, or property injected.
 */
function assertAsyncBinding(key: InjectionToken, config: Binding): void {
  if (config.lazy) {
    throw new ErrInvalidBinding(
      errMessage(`Cannot configure binding "${keyStr(key)}": async bindings cannot be lazy`)
        .reference('@caffeinejs/di', ErrInvalidBinding)
        .build(),
    )
  }

  const allowed =
    config.scopeID === undefined || config.scopeID === Scopes.SINGLETON || config.scopeID === Scopes.REFRESH
  if (!allowed) {
    throw new ErrInvalidBinding(
      errMessage(
        `Cannot configure async binding "${keyStr(key)}": async bindings can only be singleton or refresh scoped`,
      )
        .reference('@caffeinejs/di', ErrInvalidBinding)
        .build(),
    )
  }

  if ((config.injectableProperties?.size ?? 0) > 0) {
    throw new ErrInvalidBinding(
      errMessage(
        `Cannot configure async binding for key "${keyStr(key)}":` +
          `async bindings cannot have injectable properties.`,
      )
        .reference('@caffeinejs/di', ErrInvalidBinding)
        .build(),
    )
  }
}

/** Takes the hooks of a class that has `onBootstrap()` or `onDestroy()`, unless the binding sets its own. */
function adoptLifecycleHooks<T>(key: InjectionToken<T>, binding: Binding<T>): void {
  const ctor: Ctor | undefined =
    (binding.type as Ctor | undefined) ?? (typeof key === 'function' ? (key as Ctor) : undefined)
  if (ctor === undefined) {
    return
  }

  if (binding.bootstrap === undefined && typeof ctor.prototype?.onBootstrap === 'function') {
    binding.bootstrap = (instance: T) => (instance as OnBootstrap).onBootstrap()
  }
  if (binding.preDestroy === undefined && typeof ctor.prototype?.onDestroy === 'function') {
    binding.preDestroy = (instance: T) => (instance as OnDestroy).onDestroy()
  }
}

/**
 * Copies the binding along with its collections, which the container changes in place once it registers one.
 */
function copyBinding<T>(binding: Binding<T>): Binding<T> {
  return newBinding<T>({
    ...binding,
    injections: [...binding.injections],
    injectableProperties: new Map(binding.injectableProperties),
    interceptors: [...binding.interceptors],
    profiles: new Set(binding.profiles),
    names: [...binding.names],
    conditions: [...binding.conditions],
    keysProvided: [...binding.keysProvided],
    labels: [...binding.labels],
    tags: new Map(binding.tags),
    injectionResolvers: [],
    propertyResolvers: new Map(),
  })
}

export function newContainer(options: Partial<Options> = {}): CaffeineIoC {
  return new CaffeineIoC(options)
}
