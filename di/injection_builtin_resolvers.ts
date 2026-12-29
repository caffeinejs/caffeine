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

/** The resolvers every container starts with, by name. */
// Nothing under `internal/core/resolver/` may import this module: that would close an import cycle.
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
