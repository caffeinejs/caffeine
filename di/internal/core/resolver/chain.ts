import { selectedBindings } from '../../../binding.js'
import type { ContainerOps } from '../../../container_interface.js'
import { ErrConflictingResolvers } from '../../../errors.js'
import { collectsMany, type ObjectInjection, type ObjectInjections } from '../../../injection.js'
import {
  type InjectionResolver,
  type InjectionResolverFactory,
  type InjectionResolverFactoryContext,
  resolverFor,
} from '../../../injection_resolver.js'
import type { InjectionToken } from '../../../key.js'
import type { BuiltInResolverContext, BuiltInResolverFactory, InjectionSite } from './context.js'
import { manyResolver, uniqueResolver } from './resolvers.js'

// A terminal never calls `next`. Handing it one that throws turns a resolver that forgets into a named failure at
// compile time rather than an injection that silently resolves to undefined.
const noNext = (): never => {
  throw new Error('An injection resolver marked terminal called next()')
}

/**
 * Folds a descriptor's resolvers into the single {@link InjectionResolver} the resolution path calls.
 *
 * The fold happens once, while the container compiles. Resolvers keep the order they were declared in, except that
 * the terminal always runs last — which is what makes `provide(ordered(key))` and `ordered(provide(key))` the
 * same chain, since one transforms bindings on the way down and the other wraps the resolver on the way back up.
 *
 * @throws {@link ErrConflictingResolvers} if two resolvers both decide what the injection resolves to.
 */
export function compileChain(base: InjectionSite): InjectionResolver {
  // `seed` always hands the chain the whole context, which is what the default terminal reads.
  let terminal = (collectsMany(base.descriptor) ? manyResolver : uniqueResolver) as unknown as InjectionResolverFactory
  let terminalArgs: unknown
  let terminalName: symbol | undefined

  const wrapping: { factory: InjectionResolverFactory; args: unknown }[] = []

  for (const { name, args } of base.descriptor.resolvers ?? []) {
    const registration = resolverFor(name)

    if (!registration.terminal) {
      wrapping.push({ factory: registration.factory, args })
      continue
    }

    if (terminalName !== undefined) {
      throw new ErrConflictingResolvers(terminalName, name)
    }

    terminalName = name
    terminal = registration.factory
    terminalArgs = args
  }

  let next = (ctx: InjectionResolverFactoryContext): InjectionResolver => terminal(ctx, noNext, terminalArgs)

  for (const { factory, args } of wrapping.reverse()) {
    const downstream = next

    next = ctx => factory(ctx, downstream, args)
  }

  return next(seed(base))
}

/** The context a chain starts from, with the bindings the injection asks for. */
function seed(base: InjectionSite): BuiltInResolverContext {
  return { ...base, bindings: selectedBindings(base.container, base.descriptor, base.key) }
}

/**
 * Resolves a bag whose properties are each their own chain.
 *
 * Properties are lazy getters, so one bag can hold dependencies of differing scopes: each resolves through its
 * own binding when it is read, not when the bag is built.
 */
export const objectResolver: BuiltInResolverFactory = (ctx, _next, args) =>
  compileObjectNode(ctx.container, ctx.key!, args as ObjectInjections, '')

function compileObjectNode(
  container: ContainerOps,
  key: InjectionToken,
  node: ObjectInjection | ObjectInjections,
  fieldPath: string,
): InjectionResolver {
  if (!('children' in node)) {
    return compileChain({ container, descriptor: node, key, kind: 'property', member: fieldPath, index: -1 })
  }

  const props: (string | symbol)[] = [...Object.keys(node.children), ...Object.getOwnPropertySymbols(node.children)]
  const entries: [string | symbol, InjectionResolver][] = props.map(prop => [
    prop,
    compileObjectNode(container, key, node.children[prop], fieldPath ? `${fieldPath}.${String(prop)}` : String(prop)),
  ])

  const result: Record<string | symbol, unknown> = {}

  for (const [prop, resolver] of entries) {
    Object.defineProperty(result, prop, { get: () => resolver(), enumerable: true })
  }

  return () => result
}
