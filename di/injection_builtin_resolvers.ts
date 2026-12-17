import { BuiltInResolvers, type InjectionResolverFactory } from './injection_resolver.js'
import type { BuiltInResolverFactory } from './internal/core/resolver/context.js'
import {
  configResolver,
  liveConfigResolver,
  manyResolver,
  mapResolver,
  objectResolver,
  providerResolver,
  sortResolver,
  valueResolver,
} from './internal/core/resolver/index.js'

// A chain always starts from the whole context and a custom resolver passes on the objects it was given, so a
// built-in receives more than the type of a custom resolver says.
const builtIn = (factory: BuiltInResolverFactory): InjectionResolverFactory =>
  factory as unknown as InjectionResolverFactory

/**
 * The resolvers every container starts with, paired with the names they answer to and whether each one decides what
 * the injection resolves to.
 *
 * A table rather than a set of registrations, so the module has no side effect and the wiring is a real dependency
 * of whoever performs it — `container.ts`. Nothing under `internal/core/resolver/` may import this module: that
 * import is the cycle the registry module exists to avoid.
 */
export const builtInResolvers: ReadonlyArray<readonly [symbol, InjectionResolverFactory, { terminal?: boolean }]> = [
  [BuiltInResolvers.CONFIG, builtIn(configResolver), { terminal: true }],
  [BuiltInResolvers.LIVE_CONFIG, builtIn(liveConfigResolver), { terminal: true }],
  [BuiltInResolvers.MANY, builtIn(manyResolver), { terminal: true }],
  [BuiltInResolvers.MAP, builtIn(mapResolver), { terminal: true }],
  [BuiltInResolvers.OBJECT, builtIn(objectResolver), { terminal: true }],
  [BuiltInResolvers.PROVIDER, builtIn(providerResolver), {}],
  [BuiltInResolvers.SORT, builtIn(sortResolver), {}],
  [BuiltInResolvers.VALUE, builtIn(valueResolver), { terminal: true }],
]
