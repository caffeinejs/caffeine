import type { MethodAspect } from './aop.js'
import type { AspectSpec } from './aspect_spec.js'
import { Binding } from './binding.js'
import { BindingSpec } from './binding_spec.js'
import type { ContextStorage } from './context.js'
import { HookListener } from './hooks.js'
import { Injection, ResolveInjection } from './injection.js'
import { InjectionToken, NamedToken, TokenValue } from './key.js'
import type { Module, ModuleFn } from './module.js'
import { PostProcessor } from './post_processor.js'
import { Provider } from './provider.js'
import type { Annotation } from './reflect.js'
import { Refresher } from './refresher.js'
import { RequestScopeManager } from './request_scope_manager.js'
import type { Scope } from './scope.js'
import type { Snapshot } from './snapshot.js'
import { Ctor } from './types.js'

/**
 * How strictly the scope of a component must match the scopes of what it depends on.
 *
 * - `'compatible-scopes-only'`: it cannot outlive a dependency
 * - `'no-mix'`: both have the same scope
 * - `'off'`: not checked
 */
export type ScopeCheckMode = 'compatible-scopes-only' | 'no-mix' | 'off'

export interface Options {
  /** The active profiles, none by default. */
  profiles?: string[]

  /** The scope of a binding that does not name one. Defaults to `Scopes.SINGLETON`. */
  defaultScopeID?: NamedToken<Scope>

  /** Whether a binding that does not say is built on first use instead of during `init()`. Defaults to `false`. */
  lazy?: boolean

  checks?: {
    /** How strictly scopes must match. Defaults to `'compatible-scopes-only'`. */
    scopes?: ScopeCheckMode

    /** Whether a circular dependency fails the compilation. Defaults to `true`. */
    circularReferences?: boolean
  }

  /** Whether the container registers decorated classes, such as `@Injectable` ones. Defaults to `true`. */
  decorators?: boolean

  /** The modules to run when the container compiles. {@link Container.addModules} adds more. */
  modules?: Array<Module | ModuleFn>
}

/** A binding and the key it is registered under. */
export interface BindingDescriptor {
  key: InjectionToken
  binding: Binding
}

/** The API of the container, which {@link CaffeineIoC} implements. */
export interface Container extends AsyncDisposable {
  readonly profiles: ReadonlySet<string>
  readonly size: number
  readonly hooks: HookListener
  readonly postProcessors: Set<PostProcessor>
  readonly refresher: Refresher
  readonly requestScopeManager: RequestScopeManager
  readonly ready: boolean
  readonly hasRequestScope: boolean
  readonly values: unknown
  readonly hasValues: boolean
  readonly scopedConfig: Provider<unknown>
  readonly hasScopedConfig: boolean

  readonly [Symbol.toStringTag]: string

  [Symbol.asyncDispose](): Promise<void>

  get<T>(key: InjectionToken<T>): T

  getOptional<T>(key: InjectionToken<T>): T | undefined

  getMany<T>(key: InjectionToken<T>): T[]

  getManyOptional<T>(key: InjectionToken<T>): T[]

  wrap<T = unknown>(key: InjectionToken<T>): Provider<T>
  wrapMany<T = unknown>(key: InjectionToken<T>): Provider<T[]>

  wrapBinding<T = unknown>(binding: Binding<T>): Provider<T>
  wrapBindings<T = unknown>(bindings: Binding<T>[]): Provider<T[]>

  getBinding<T = unknown>(key: InjectionToken<T>): Binding<T>

  getBindings<T = unknown>(key: InjectionToken<T>): Binding<T>[]

  getBindingsBy(predicate: (descriptor: BindingDescriptor) => boolean): BindingDescriptor[]

  getBindingsByLabel(label: symbol): BindingDescriptor[]

  getBindingsByAnnotation(annotation: symbol | Annotation<unknown, never>): BindingDescriptor[]

  has<T>(key: InjectionToken<T>): boolean

  hasScopeInGraph(key: InjectionToken, scopeID: NamedToken<Scope>): boolean

  build<T>(ctor: Ctor<T> | ((...args: any[]) => T), injections?: (Injection | undefined | null)[]): T

  builder<T>(ctor: Ctor<T> | ((...args: any[]) => T), injections?: (Injection | undefined | null)[]): () => T

  resolver<I extends Injection>(injection: I): () => ResolveInjection<I>

  bind<K extends InjectionToken<any>>(key: K, configure: (spec: BindingSpec<TokenValue<K>, K>) => void): this

  bindConfig<T = unknown>(values: T): this

  bindScopedConfig<T = unknown>(provider: Provider<T>): this

  bindContextStorage(storage: ContextStorage): this

  aspect<C extends Ctor<MethodAspect<any>>>(cls: C, configure: (spec: AspectSpec<InstanceType<C>, C>) => void): this

  addModules(module: Module | ModuleFn, ...rest: Array<Module | ModuleFn>): void

  addProfiles(profile: string, ...profiles: string[]): void

  /**
   * Framework internal: only CaffeineJS packages call it, never an application or its tests. To choose between bindings
   * in an application, use a profile or a condition. To replace one in a test, use `TestContainer.override()` from
   * `@caffeinejs/testing`.
   *
   * @internal
   */
  overrides(override: ContainerOverride): this

  resetInstances(): Promise<void>

  resetInstance(key: InjectionToken): Promise<void>

  resetBinding(binding: Binding): void | Promise<void>

  compile(): Promise<void>

  init(): Promise<void>

  dispose(): Promise<void>

  entries(): IterableIterator<[InjectionToken, Binding]>

  snapshot(): Snapshot

  restore(snap: Snapshot): void

  toString(): string
}

/** What a component can do with the {@link Container}: look up and resolve. */
export type ContainerOps = Pick<
  Container,
  | 'get'
  | 'getMany'
  | 'getOptional'
  | 'wrap'
  | 'wrapMany'
  | 'wrapBinding'
  | 'wrapBindings'
  | 'getBinding'
  | 'getBindings'
  | 'getBindingsBy'
  | 'getBindingsByLabel'
  | 'getBindingsByAnnotation'
  | 'has'
  | 'values'
  | 'hasValues'
  | 'scopedConfig'
  | 'hasScopedConfig'
>

/**
 * What code that declares bindings, such as a module, can do with the {@link Container}. A lookup finds only what is
 * registered by then.
 */
export type ContainerBindingOps = Pick<
  Container,
  | 'hooks'
  | 'postProcessors'
  | 'bind'
  | 'bindConfig'
  | 'hasValues'
  | 'bindScopedConfig'
  | 'hasScopedConfig'
  | 'aspect'
  | 'entries'
  | 'wrap'
  | 'wrapMany'
  | 'wrapBinding'
  | 'wrapBindings'
  | 'getBinding'
  | 'getBindings'
  | 'getBindingsBy'
  | 'getBindingsByLabel'
  | 'getBindingsByAnnotation'
>

/**
 * Framework internal, with every operation on it: only a step given to {@link Container.overrides} receives it, and
 * only CaffeineJS packages write one.
 *
 * A step sees the container once every binding is registered and every profile and condition is decided, before
 * anything is resolved.
 *
 * @internal
 */
export interface OverrideOps extends Pick<Container, 'entries' | 'getBindings' | 'has'> {
  /**
   * Framework internal: an application declares its bindings with {@link Container.bind}.
   *
   * Adds a binding beside the ones answering to `key` through a name or a base. The compilation fails with
   * `ErrDuplicateBinding` when `key` has a binding of its own already and the new one registers too.
   *
   * @internal
   */
  bind<K extends InjectionToken<any>>(key: K, configure: (spec: BindingSpec<TokenValue<K>, K>) => void): void

  /**
   * Framework internal: a test replaces a binding with `TestContainer.override()`, and an application fixes a duplicate
   * binding where it is declared.
   *
   * Replaces everything that answers to `key`. Bindings answering to it through a name or a base stay registered under
   * their own keys. What it replaces is gone even when a profile or a condition leaves the new binding out.
   *
   * @internal
   */
  rebind<K extends InjectionToken<any>>(key: K, configure: (spec: BindingSpec<TokenValue<K>, K>) => void): void

  /**
   * Framework internal: a test removes a binding with `TestContainer.skip()`.
   *
   * Removes the binding registered under `key`. Bindings answering to `key` through a name or a base stay.
   *
   * @internal
   */
  unbind(key: InjectionToken): void
}

/**
 * Framework internal: a step {@link Container.overrides} takes. It changes the bindings of a container after they are
 * all registered and decided, and before any is resolved.
 *
 * @internal
 */
export type ContainerOverride = (ops: OverrideOps) => void | Promise<void>
