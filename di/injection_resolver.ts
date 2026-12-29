import type { Binding } from './binding.js'
import type { Container } from './container_interface.js'
import { ErrResolverAlreadyRegistered, ErrUnknownResolver } from './errors.js'
import { InjectionDescriptor } from './injection.js'
import { notNil } from './internal/util/assert/index.js'
import { Identifier, InjectionToken } from './key.js'
import type { Provider } from './provider.js'

/** Gives the value of an injection, on every resolution. */
export type InjectionResolver<T = any> = () => T

/**
 * What a resolver sees of a binding: enough to choose, filter or sort.
 */
export interface ResolverBinding extends Readonly<Pick<Binding, 'id' | 'type' | 'primary' | 'order' | 'scopeID'>> {
  readonly names: readonly Identifier[]
  readonly labels: readonly symbol[]
  readonly tags: ReadonlyMap<symbol, unknown>
}

/**
 * What a resolver can do with the container. Read `values` while the {@link InjectionResolverFactory} runs, so that
 * `init()` reports them when they are missing.
 */
export interface ResolverOps extends Pick<Container, 'values' | 'hasValues'> {
  /**
   * Wraps one of `ctx.bindings` in a {@link Provider}. Call its `get()` only inside the function the factory returns:
   * nothing is built before.
   */
  // Method syntax on purpose: as a property, `ContainerOps` would not be assignable to it.
  wrapBinding<T = unknown>(binding: ResolverBinding): Provider<T>
}

/** What an {@link InjectionResolverFactory} receives. */
export interface InjectionResolverFactoryContext<T = unknown> {
  readonly container: ResolverOps

  /**
   * The bindings selected so far, which a resolver may filter or reorder. Pass on the same objects: a copy of one is
   * not supported.
   */
  readonly bindings: readonly ResolverBinding[]

  /** The injection being resolved. */
  readonly descriptor: InjectionDescriptor<T>

  /** The key of the component asking for the injection, not of the dependency. */
  readonly key?: InjectionToken<T>

  /** Where the injection is declared, for error messages. */
  readonly kind: 'constructor' | 'property'

  /** The name of the injected member, empty for a constructor parameter. */
  readonly member: Identifier

  /** The position of the constructor parameter, `-1` when it is not known. */
  readonly index: number
}

/**
 * Compiles one step of an injection into the function that gives its value. Pass other bindings to `next`, wrap the
 * function it returns, or ignore it and decide the value, which takes `terminal` in {@link bindResolver}.
 */
export type InjectionResolverFactory<T = unknown> = (
  ctx: InjectionResolverFactoryContext<T>,
  next: (ctx: InjectionResolverFactoryContext<T>) => InjectionResolver<T>,
  args?: unknown,
) => InjectionResolver<T>

type ResolverRegistration = {
  readonly factory: InjectionResolverFactory<any>
  readonly terminal: boolean
}

const registry = new Map<symbol, ResolverRegistration>()

/**
 * Registers a resolver under a name that injections refer to.
 *
 * @param options - `terminal` marks a resolver that decides the value instead of calling `next`.
 *
 * @example
 * ```ts
 * const kNamed = Symbol('my-package:resolver.named')
 *
 * bindResolver(kNamed, (ctx, next, name) =>
 *   next({ ...ctx, bindings: ctx.bindings.filter(binding => binding.names.includes(name as string)) }),
 * )
 *
 * function named<T>(key: InjectionToken<T>, name: string): InjectionResult<T> {
 *   return defineInjection({ key, resolvers: [{ name: kNamed, args: name }] })
 * }
 * ```
 *
 * @throws {@link ErrResolverAlreadyRegistered} when the name is already registered.
 */
export function bindResolver(
  name: symbol,
  factory: InjectionResolverFactory<any>,
  options: { terminal?: boolean } = {},
): void {
  notNil(name)
  notNil(factory)

  if (registry.has(name)) {
    throw new ErrResolverAlreadyRegistered(name)
  }

  registry.set(name, { factory, terminal: options.terminal ?? false })
}

export function unbindResolver(name: symbol): void {
  registry.delete(notNil(name))
}

export function hasResolver(name: symbol): boolean {
  return registry.has(name)
}

/**
 * The resolver registered under `name`.
 *
 * @throws {@link ErrUnknownResolver} when there is none.
 */
export function resolverFor(name: symbol): ResolverRegistration {
  const registration = registry.get(name)

  if (!registration) {
    throw new ErrUnknownResolver(name)
  }

  return registration
}

/**
 * The names of the built-in resolvers. An injection may name only one of those besides `SORT` and `PROVIDER`, because
 * each decides the value.
 */
export const BuiltInResolvers = {
  CONFIG: Symbol('@caffeinejs/di:resolver.config'),
  LIVE_CONFIG: Symbol('@caffeinejs/di:resolver.live-config'),
  MANY: Symbol('@caffeinejs/di:resolver.many'),
  MAP: Symbol('@caffeinejs/di:resolver.map'),
  OBJECT: Symbol('@caffeinejs/di:resolver.object'),
  PROVIDER: Symbol('@caffeinejs/di:resolver.provider'),
  SORT: Symbol('@caffeinejs/di:resolver.sort'),
  VALUE: Symbol('@caffeinejs/di:resolver.value'),
} as const
