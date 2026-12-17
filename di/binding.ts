import type { Condition } from './conditional.js'
import { ContainerOps } from './container_interface.js'
import { DeferredCtor } from './deferred_ctor.js'
import { Factory, AsyncFactory, FactoryCreator } from './factory.js'
import { collectsMany, InjectionDescriptor } from './injection.js'
import { InjectionResolver } from './injection_resolver.js'
import { Identifier, InjectionToken, NamedToken } from './key.js'
import { PostResolutionInterceptor } from './post_resolution_interceptor.js'
import { ResolutionContext } from './resolution_context.js'
import type { Scope } from './scope.js'
import { Ctor } from './types.js'

let _id = 0

function newID() {
  return _id++
}

/**
 * A Binding describes a component managed by the container
 * It contains information that allows the container to resolve and instantiate the component.
 */
export interface Binding<T = any> {
  /**
   * The unique identifier of the binding.
   */
  id: number

  /**
   * Constructor injections required by the component.
   */
  injections: InjectionDescriptor<unknown>[]

  /**
   * Compiled constructor injection resolvers.
   */
  injectionResolvers: InjectionResolver<unknown>[]

  /**
   * Injectable properties for the component.
   */
  injectableProperties: Map<Identifier, InjectionDescriptor<unknown>>

  /**
   * Compiled injectable property resolvers.
   */
  propertyResolvers: Map<Identifier, InjectionResolver<unknown>>

  /**
   * Interceptors to apply to the component after resolution.
   */
  interceptors: PostResolutionInterceptor[]

  /**
   * The profiles the binding is associated with.
   * The container will only consider bindings with profiles that match its active profiles.
   */
  profiles: Set<string>

  /**
   * The scope the binding is associated with.
   */
  scopeID: NamedToken<Scope>

  /**
   * The names the binding is associated with.
   */
  names: Identifier[]

  /**
   * The unscoped factory for the component.
   */
  unscopedFactory: Factory<T> | AsyncFactory<T>

  /**
   * The compiled factory for the component, including the scope and
   * any interceptors configured to it
   */
  factory: Factory<T> | AsyncFactory<T>

  /**
   * The factory creator for the binding.
   */
  factoryCreator?: FactoryCreator<T>

  /**
   * The key an `aliasOf(...)` binding resolves to, so start-up can order it after that key's binding.
   */
  aliasTarget?: InjectionToken

  /**
   * The conditions this binding must meet to be registered, decided when the container compiles.
   */
  conditions: Condition[]

  /**
   * The configuration class that generated this binding.
   * Used for information only.
   */
  configuredBy?: string

  /**
   * The type of the component.
   */
  type?: Function

  /**
   * Whether this binding is a configuration binding.
   */
  configuration?: boolean

  /**
   * The additional binding keys provided by this binding.
   */
  keysProvided: InjectionToken[]

  /**
   * Class that this binding extends.
   */
  extend?: InjectionToken

  /**
   * Whether this binding is the primary binding for the component.
   */
  primary?: boolean

  /**
   * Whether this binding is lazy loaded.
   */
  lazy?: boolean

  /**
   * The pre-destroy hook for the component.
   */
  preDestroy?: (value: T) => void | Promise<void>

  /**
   * The post-construct hook for the component.
   */
  postConstruct?: (value: T) => void

  /**
   * The bootstrap hook for the component. Run automatically by init(), after every other binding is resolved.
   */
  bootstrap?: (value: T) => void | Promise<void>

  /**
   * Whether to bypass post-processors for this binding.
   */
  byPassPostProcessors?: boolean

  /**
   * The labels for the binding.
   * Labels are mostly dedicated for lib/framework builders.
   */
  labels: symbol[]

  /**
   * The tags for the binding.
   * Tags are mostly dedicated for lib/framework builders.
   */
  tags: Map<symbol, unknown>

  /**
   * Whether this binding is internal.
   */
  internal: boolean

  /**
   * Detailed information about the source of the binding, including the constructor and method.
   */
  source?: { ctor: Ctor; method: string | symbol }

  /**
   * The order of this binding when injected as part of an ordered collection via {@link ordered}.
   * Lower values come first. Bindings without an order value are placed last.
   */
  order?: number

  /**
   * Whether this binding is asynchronous.
   */
  async?: boolean

  /**
   * Compiled resolution context for the binding.
   */
  ctx?: ResolutionContext
}

/**
 * Creates a new binding.
 */
export function newBinding<T>(initial: Partial<Binding<T>> = {}): Binding<T> {
  return {
    id: initial.id === undefined ? newID() : initial.id,
    injections: initial.injections || [],
    injectionResolvers: initial.injectionResolvers || [],
    injectableProperties: initial.injectableProperties || new Map(),
    propertyResolvers: initial.propertyResolvers ?? new Map(),
    interceptors: initial.interceptors || [],
    profiles: initial.profiles || new Set(),
    names: initial.names || [],
    conditions: initial.conditions || [],
    configuredBy: initial.configuredBy,
    primary: initial.primary,
    lazy: initial.lazy,
    preDestroy: initial.preDestroy,
    postConstruct: initial.postConstruct,
    bootstrap: initial.bootstrap,
    configuration: initial.configuration,
    keysProvided: initial.keysProvided || [],
    extend: initial.extend,
    type: initial.type,
    byPassPostProcessors: initial.byPassPostProcessors,
    scopeID: initial.scopeID!,
    unscopedFactory: initial.unscopedFactory!,
    factory: initial.factory!,
    factoryCreator: initial.factoryCreator,
    aliasTarget: initial.aliasTarget,
    labels: initial.labels || [],
    tags: initial.tags || new Map(),
    internal: initial.internal ?? false,
    source: initial.source,
    order: initial.order,
    async: initial.async,
    ctx: initial.ctx,
  }
}

/**
 * The configuration class a `@Provides` binding belongs to.
 */
export function configurationOf(binding: Binding): InjectionToken | undefined {
  return binding.configuration === true ? binding.source?.ctor : undefined
}

/**
 * Whether the binding is a `@Configuration` class itself, rather than one of the `@Provides` it declares.
 */
export function isConfigurationClass(binding: Binding): boolean {
  return binding.configuration === true && binding.source === undefined
}

/**
 * The bindings an injection receives out of the candidates answering to its key.
 *
 * A collecting injection receives every candidate but `own`, the consumer's own bindings, which it would otherwise
 * build while being built. Any other injection receives the only candidate, or the primary among several. Several
 * with no primary are ambiguous, and all of them are returned.
 */
export function injectedBindings(
  candidates: Iterable<Binding>,
  collects: boolean,
  own: Iterable<Binding> = [],
): Binding[] {
  const all = [...candidates]

  if (collects) {
    const excluded = new Set(own)

    return all.filter(b => !excluded.has(b))
  }

  if (all.length > 1) {
    const primary = all.find(b => b.primary)
    if (primary !== undefined) {
      return [primary]
    }
  }

  return all
}

/** The lookups behind the three things an injection can ask for: a key, a label or an annotation. */
export type BindingLookup = Pick<ContainerOps, 'getBindings' | 'getBindingsByLabel' | 'getBindingsByAnnotation'>

/**
 * The bindings an injection asks for: those of its key, a deferred one unwrapped, or else those carrying its label or
 * its annotation, without the ones answering to the consumer's key.
 */
export function selectedBindings(
  lookup: BindingLookup,
  injection: InjectionDescriptor,
  consumer?: InjectionToken,
): Binding[] {
  const { key, label, annotation } = injection

  if (key !== undefined && key !== null) {
    return lookup.getBindings(key instanceof DeferredCtor ? key.unwrap() : key)
  }

  if (label === undefined && annotation === undefined) {
    return []
  }

  const members = label !== undefined ? lookup.getBindingsByLabel(label) : lookup.getBindingsByAnnotation(annotation!)
  const own = consumer === undefined ? [] : lookup.getBindings(consumer)

  return injectedBindings(
    members.map(({ binding }) => binding),
    true,
    own,
  )
}

/** The bindings resolution hands an injection, out of the ones it asks for. */
export function receivedBindings(
  lookup: BindingLookup,
  injection: InjectionDescriptor,
  consumer?: InjectionToken,
): Binding[] {
  const collects = collectsMany(injection)
  // Against the key as written, as resolution compares it: a deferred one never equals the consumer's.
  const own = collects && consumer !== undefined && consumer !== injection.key ? lookup.getBindings(consumer) : []

  return injectedBindings(selectedBindings(lookup, injection, consumer), collects, own)
}

/**
 * The only one of the given bindings, or the primary among several, wherever it stands. `undefined` when there is
 * none, or several and none is primary.
 */
export function uniqueBinding<T>(bindings: readonly Binding<T>[]): Binding<T> | undefined {
  return bindings.length === 1 ? bindings[0] : bindings.find(b => b.primary)
}
