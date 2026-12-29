import type { Condition } from './conditional.js'
import { ContainerOps } from './container_interface.js'
import { DeferredCtor } from './deferred_ctor.js'
import { Factory, AsyncFactory } from './factory.js'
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

/** How the container builds and manages one component. */
export interface Binding<T = any> {
  id: number

  /** The injections of the constructor or the factory, in order. */
  injections: InjectionDescriptor<unknown>[]

  injectionResolvers: InjectionResolver<unknown>[]

  /** The injected members, by name. */
  injectableProperties: Map<Identifier, InjectionDescriptor<unknown>>

  propertyResolvers: Map<Identifier, InjectionResolver<unknown>>

  interceptors: PostResolutionInterceptor[]

  /** The profiles the binding is limited to, empty when it is limited to none. */
  profiles: Set<string>

  scopeID: NamedToken<Scope>

  /** Other keys the binding answers to. */
  names: Identifier[]

  /** Builds an instance without going through the scope. */
  unscopedFactory: Factory<T> | AsyncFactory<T>

  /** Resolves an instance through the scope, once the container has compiled. */
  factory: Factory<T> | AsyncFactory<T>

  /** The conditions that must pass for the binding to register. */
  conditions: Condition[]

  /** The `@Configuration` class and method that declare the binding, for display only. */
  configuredBy?: string

  /** The class of the component, when it is known. */
  type?: Function

  /** Whether the binding is a `@Configuration` class or a component one provides. */
  configuration?: boolean

  /** The keys a `@Configuration` class provides. */
  keysProvided: InjectionToken[]

  /** The base class the binding also answers to. */
  extend?: InjectionToken

  /** Whether the binding is picked when several answer to the same key. */
  primary?: boolean

  lazy?: boolean

  preDestroy?: (value: T) => void | Promise<void>

  postConstruct?: (value: T) => void

  /** Called during `init()`, which awaits it. */
  bootstrap?: (value: T) => void | Promise<void>

  byPassPostProcessors?: boolean

  /** Groups the binding with others, for `getBindingsByLabel` and `$i.labeled`. */
  labels: symbol[]

  /** Metadata for tools and frameworks to read. */
  tags: Map<symbol, unknown>

  internal: boolean

  /** The `@Configuration` class and method that build the component. */
  source?: { ctor: Ctor; method: string | symbol }

  /** The position in a sorted collection: the lowest comes first, and a binding without one last. */
  order?: number

  async?: boolean

  /** What the factory is called with, set when the container compiles. */
  ctx?: ResolutionContext
}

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
 * The candidates an injection receives: all but `own` for a collecting one, otherwise the only one or the primary, or
 * all of them when that is ambiguous.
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

/** The only one of the bindings, or the primary among several, `undefined` when neither exists. */
export function uniqueBinding<T>(bindings: readonly Binding<T>[]): Binding<T> | undefined {
  return bindings.length === 1 ? bindings[0] : bindings.find(b => b.primary)
}
