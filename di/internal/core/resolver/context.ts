import type { Binding } from '../../../binding.js'
import type { ContainerOps } from '../../../container_interface.js'
import type { InjectionResolver, InjectionResolverFactoryContext } from '../../../injection_resolver.js'

/** The injection a chain is compiled for, with the lookups the built-in resolvers need. */
export type InjectionSite = Omit<InjectionResolverFactoryContext<any>, 'container' | 'bindings'> & {
  readonly container: ContainerOps
}

/** What a built-in resolver receives: the whole binding and the container's lookups. */
export type BuiltInResolverContext = InjectionSite & { readonly bindings: readonly Binding<unknown>[] }

export type BuiltInResolverFactory = (
  ctx: BuiltInResolverContext,
  next: (ctx: BuiltInResolverContext) => InjectionResolver,
  args?: unknown,
) => InjectionResolver
