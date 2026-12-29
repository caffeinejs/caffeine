import { Binding } from './binding.js'
import { Container } from './container_interface.js'
import { ErrIllegalScopeState, ErrScopeAlreadyRegistered } from './errors.js'
import { Factory } from './factory.js'
import { RefreshScope } from './internal/core/scope/refresh.js'
import { SingletonScope } from './internal/core/scope/singleton.js'
import { notNil } from './internal/util/assert/index.js'
import { errMessage } from './internal/util/errutil/index.js'
import { NamedToken, token } from './key.js'
import { ResolutionContext } from './resolution_context.js'

export const kScopeName = Symbol('@caffeinejs/di:scope.name')

/** The identifiers of the built-in scopes. */
export const Scopes = {
  SINGLETON: token<Scope>(Symbol('@caffeinejs/di:scope.singleton')),
  TRANSIENT: token<Scope>(Symbol('@caffeinejs/di:scope.transient')),
  REQUEST: token<Scope>(Symbol('@caffeinejs/di:scope.request')),
  REFRESH: token<Scope>(Symbol('@caffeinejs/di:scope.refresh')),
} as const

/** Makes the {@link Scope} of one {@link Container}. */
export type ScopeFactory = (container: Container) => Scope

/** A cached instance, with its place in the creation order of every scope. */
export interface ScopedInstance {
  binding: Binding
  instance: unknown
  sequence: number
}

/**
 * Decides which instance of a {@link Binding} is given, and how long it is kept. Register one with {@link bindScope}.
 */
export interface Scope {
  /** Whether the instances of this scope are built on first use, not during `init()`. */
  get lazy(): boolean

  /**
   * Whether an instance lives as long as the container, as a singleton does. The scope check then keeps it from holding
   * a shorter-lived one.
   */
  get durable(): boolean

  /** Returns the instance for `ctx`: the one the scope keeps, or a new one from `factory(ctx)`. */
  provide<T>(ctx: ResolutionContext, factory: Factory<T>): T

  /** The instance the scope keeps for the binding, `undefined` when it keeps none. */
  cachedInstance<T>(binding: Binding<T>): T | undefined

  /** Drops the instance the scope keeps for the binding. The container runs its destroy hook. */
  reset(binding: Binding): void | Promise<void>

  /**
   * The instances the container has to destroy when it is disposed, each with its place in the creation order. Return
   * none when the scope destroys its own.
   */
  instances(): Iterable<ScopedInstance>

  /** Drops every instance, without running a destroy hook. */
  clear(): void

  /** Called for each binding of the scope when the container compiles. */
  configure(binding: Binding): void
}

const singletonFactory = (): Scope => new SingletonScope()
singletonFactory[kScopeName] = 'Singleton'

const refreshFactory = (): Scope => new RefreshScope()
refreshFactory[kScopeName] = 'Refresh'

const Registry = new Map<NamedToken<Scope>, ScopeFactory>()
  .set(Scopes.SINGLETON, singletonFactory)
  .set(Scopes.REFRESH, refreshFactory)

// What every container relies on: never unbound.
const BUILT_IN = new Set(Registry.keys())

/**
 * Registers a scope for the containers constructed from now on.
 *
 * @throws {@link ErrScopeAlreadyRegistered} when the scope is already registered.
 * @throws {@link ErrIllegalScopeState} for `Scopes.REQUEST`, which each container builds itself.
 */
export function bindScope(scopeID: NamedToken<Scope>, factory: ScopeFactory): void {
  notNil(scopeID)
  notNil(factory)

  if (scopeID === Scopes.REQUEST) {
    throw new ErrIllegalScopeState(
      errMessage('Cannot bind scope "Request": each container builds it on its context storage')
        .solutions(
          'Bind a context storage before init() with container.bindContextStorage(storage)',
          'Register a factory before constructing the container with bindContextStorageFactory(factory)',
        )
        .reference('@caffeinejs/di', ErrIllegalScopeState)
        .build(),
    )
  }

  if (Registry.has(scopeID)) {
    throw new ErrScopeAlreadyRegistered(scopeID)
  }

  Registry.set(scopeID, factory)
}

/**
 * Removes a registered scope. Containers already constructed keep it.
 *
 * @throws {@link ErrIllegalScopeState} for `Scopes.SINGLETON` and `Scopes.REFRESH`.
 */
export function unbindScope(scopeID: NamedToken<Scope>): void {
  if (BUILT_IN.has(notNil(scopeID))) {
    throw new ErrIllegalScopeState(
      errMessage(`Cannot unbind scope "${scopeLabel(scopeID)}": it is built in`)
        .solutions('Register a scope of your own under a token of its own with bindScope()')
        .reference('@caffeinejs/di', ErrIllegalScopeState)
        .build(),
    )
  }

  Registry.delete(scopeID)
}

/** Whether a scope is registered. It is `false` for `Scopes.REQUEST`, which each container builds itself. */
export function hasScope(scopeID: NamedToken<Scope>): boolean {
  return scopeID === Scopes.TRANSIENT || Registry.has(scopeID)
}

export function scopeEntries(): IterableIterator<[NamedToken<Scope>, ScopeFactory]> {
  return Registry.entries()
}

export function scopeLabel(scopeID: NamedToken<Scope>): string {
  const factory = Registry.get(scopeID)
  if (factory && kScopeName in factory) {
    return factory[kScopeName] as string
  }

  return scopeID === Scopes.REQUEST ? 'Request' : String(scopeID)
}
