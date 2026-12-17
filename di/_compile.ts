import { Binding } from './binding.js'
import { Container } from './container_interface.js'
import {
  ErrConfigurationBindingNotFound,
  ErrInvalidBinding,
  ErrNoResolutionForKey,
  ErrNoUniqueInjectionForKey,
} from './errors.js'
import { Factory, AsyncFactory } from './factory.js'
import { InjectionDescriptor } from './injection.js'
import { InjectionResolver } from './injection_resolver.js'
import {
  chainedFactory,
  scopedFactory,
  classFactory,
  configurationClassFactory,
} from './internal/core/factory/index.js'
import {
  propertyInjectorInterceptor,
  postConstructInterceptor,
  beforeInitInterceptor,
  afterInitInterceptor,
} from './internal/core/interceptor/index.js'
import type { InjectionSite } from './internal/core/resolver/context.js'
import { compileChain } from './internal/core/resolver/index.js'
import { errMessage } from './internal/util/errutil/index.js'
import { keyStr, InjectionToken, Identifier } from './key.js'
import { PostResolutionInterceptor } from './post_resolution_interceptor.js'
import { Scope, Scopes } from './scope.js'
import { Ctor } from './types.js'

export function compileDescriptorResolver(
  container: Container,
  key: InjectionToken,
  injection: InjectionDescriptor<unknown>,
  kind: 'constructor' | 'property',
  member: Identifier,
  index: number,
): InjectionResolver {
  return compileChain({ container, key, descriptor: injection, kind, member, index })
}

/** An injection that cannot be resolved: the line that names it, and what resolving it failed with. */
export type UnresolvedInjection = { issue: string; error: unknown }

type UndescribedSite = Omit<InjectionSite, 'descriptor'>

/**
 * Compiles the resolvers of a binding's injections, adding the ones that cannot be resolved to `unresolved`.
 */
export function compileInjectionResolvers(
  container: Container,
  key: InjectionToken,
  binding: Binding,
  unresolved: UnresolvedInjection[],
): void {
  if (binding.injections.length > 0) {
    binding.injectionResolvers = new Array(binding.injections.length)
    for (let i = 0; i < binding.injections.length; i++) {
      const site: UndescribedSite = { container, key, kind: 'constructor', member: '', index: i }
      const resolver = compileOrReport(site, binding.injections[i], unresolved)
      if (resolver !== undefined) {
        binding.injectionResolvers[i] = resolver
      }
    }
  }

  for (const [prop, desc] of binding.injectableProperties) {
    const site: UndescribedSite = { container, key, kind: 'property', member: prop, index: -1 }
    const resolver = compileOrReport(site, desc, unresolved)
    if (resolver !== undefined) {
      binding.propertyResolvers.set(prop, resolver)
    }
  }
}

// The resolvers alone decide what can be resolved, the ones an application binds included: nothing here reads the
// descriptor to guess it.
function compileOrReport(
  site: UndescribedSite,
  injection: InjectionDescriptor,
  unresolved: UnresolvedInjection[],
): InjectionResolver | undefined {
  try {
    return compileChain({ ...site, descriptor: injection })
  } catch (error) {
    unresolved.push({ issue: describeIssue(error, site, injection), error })
    return undefined
  }
}

function describeIssue(error: unknown, site: UndescribedSite, injection: InjectionDescriptor): string {
  const owner = `"${keyStr(site.key)}"`
  const location =
    site.kind === 'constructor' ? `${owner} constructor param[${site.index}]` : `${owner}.${String(site.member)}`
  const key = describeKey(injection)
  const subject = key === undefined ? location : `"${key}" required by ${location}`

  if (key !== undefined && error instanceof ErrNoUniqueInjectionForKey) {
    return `Ambiguous resolution for ${subject}: more than one candidate found and none is primary`
  }

  if (key !== undefined && error instanceof ErrNoResolutionForKey) {
    return `Cannot resolve ${subject}`
  }

  // Without a key of its own, as for an object injection, only the error names what is missing.
  const reason = error instanceof Error ? error.message : String(error)

  return `Cannot resolve ${subject}: ${reason.split('\n', 1)[0]}`
}

function describeKey({ key }: InjectionDescriptor): string | undefined {
  if (key === undefined || key === null) {
    return undefined
  }

  try {
    return keyStr(key)
  } catch {
    // The callback of a deferred key threw, which is the failure being described.
    return undefined
  }
}

export function compileFactory<T>(
  container: Container,
  scopes: Map<Identifier, Scope>,
  key: InjectionToken<T>,
  binding: Binding<T>,
): void {
  const scopeID = binding.scopeID
  const scope = scopeID !== Scopes.TRANSIENT ? scopes.get(scopeID)! : undefined
  const ctor: Ctor | undefined =
    (binding.type as Ctor | undefined) ?? (typeof key === 'function' ? (key as Ctor) : undefined)

  let rawFactory: Factory<T> | AsyncFactory<T> | undefined
  if (binding.factory) {
    rawFactory = binding.factory
    // A target set after `aliasOf(...)` replaced it: the alias resolves nothing, and orders nothing.
    binding.aliasTarget = undefined
  } else if (binding.factoryCreator) {
    rawFactory = binding.factoryCreator(key, binding, container)
  } else {
    if (binding.source !== undefined) {
      const conf = container.getBinding(binding.source.ctor)
      if (conf === undefined) {
        throw new ErrConfigurationBindingNotFound(binding.source.ctor)
      }

      rawFactory = configurationClassFactory<T>(binding.source.ctor as Ctor<T>, binding.source.method, conf)
    } else {
      if (ctor !== undefined) {
        rawFactory = classFactory<T>(ctor as Ctor<T>, binding.injectionResolvers)
      }
    }
  }

  if (rawFactory === undefined || rawFactory === null) {
    throw new ErrInvalidBinding(
      errMessage(`Could not determine a factory for key: ${keyStr(key)}`)
        .reference('@caffeinejs/di', ErrInvalidBinding)
        .build(),
    )
  }

  const chainableFactory = rawFactory as Factory<T>
  const chain: PostResolutionInterceptor<T>[] = []

  if (!binding.async) {
    if (binding.injectableProperties.size > 0) {
      chain.push(propertyInjectorInterceptor<T>())
    }
  }

  for (const interceptor of binding.interceptors) {
    chain.push(interceptor)
  }

  if (!binding.byPassPostProcessors) {
    for (const postProcessor of container.postProcessors) {
      chain.push(beforeInitInterceptor<T>(postProcessor))
    }
  }

  if (binding.postConstruct) {
    chain.push(postConstructInterceptor<T>())
  }

  if (!binding.byPassPostProcessors) {
    for (const postProcessor of container.postProcessors) {
      chain.push(afterInitInterceptor<T>(postProcessor))
    }
  }

  let factory: Factory<T>
  if (chain.length === 0) {
    factory = chainableFactory
  } else if (binding.async) {
    const base = chainableFactory
    factory = ctx =>
      (base(ctx) as unknown as Promise<T>).then(instance =>
        chain.reduce((v, fn) => fn(ctx, v) as T, instance),
      ) as unknown as T
  } else {
    factory = chainedFactory(chainableFactory, chain)
  }

  binding.unscopedFactory = factory
  binding.factory = scopeID === Scopes.TRANSIENT ? factory : scopedFactory(scope!, factory)
  binding.ctx = { container, key, binding }

  scope?.configure(binding)
}
