import type { Binding } from './binding.js'
import type { Container } from './container_interface.js'
import { ErrResolverAlreadyRegistered, ErrUnknownResolver } from './errors.js'
import { InjectionDescriptor } from './injection.js'
import { notNil } from './internal/util/assert/index.js'
import { Identifier, InjectionToken } from './key.js'
import type { Provider } from './provider.js'

/**
 * InjectionResolver is used to resolve components injections.
 * For example, the dependencies of a class constructor will be resolved by the container
 * using an InjectionResolver.
 */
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
 * What a resolver can do with the container.
 *
 * Read `values` while the {@link InjectionResolverFactory} runs, not inside the function it returns: `init()` and
 * `compile()` then report missing configuration, naming the component that needs it.
 */
export interface ResolverOps extends Pick<Container, 'values' | 'hasValues'> {
  /**
   * Wraps one of the bindings in `ctx.bindings` in a {@link Provider} that resolves it on every `get()`.
   *
   * Call `get()` only inside the function the factory returns: nothing is built yet while the factory runs.
   *
   * @param binding - A binding taken from `ctx.bindings`. A copy of one is not supported.
   */
  // Method syntax on purpose: as a property, `ContainerOps` would not be assignable to it.
  wrapBinding<T = unknown>(binding: ResolverBinding): Provider<T>
}

/**
 * The contextual object passed to the {@link InjectionResolverFactory}.
 */
export interface InjectionResolverFactoryContext<T = unknown> {
  /**
   * What the resolver can do with the container.
   *
   * @readonly
   */
  readonly container: ResolverOps

  /**
   * The bindings selected for this injection, in the order the chain has put them.
   *
   * Empty for an injection that asks for nothing, such as a constant. Filter or reorder these objects and pass the
   * same ones on: a copy of one is not supported. The start-up checks do not know which binding a resolver chooses,
   * so one it leaves out can still fail them.
   *
   * @readonly
   */
  readonly bindings: readonly ResolverBinding[]

  /**
   * Describes the injection and how it should be resolved.
   *
   * @readonly
   */
  readonly descriptor: InjectionDescriptor<T>

  /**
   * The {@link InjectionToken} of the component asking for the injection being described.
   *
   * @readonly
   */
  readonly key?: InjectionToken<T>

  /**
   * The kind of the injection being described.
   * Used for debugging and more detailed error messages.
   *
   * @readonly
   */
  readonly kind: 'constructor' | 'property'

  /**
   * The member of the component asking for the injection being described.
   * The mostly used for debugging and more detailed error messages.
   * Member is empty for constructor injections.
   *
   * @defaultValue ''
   * @readonly
   */
  readonly member: Identifier

  /**
   * The index of the injection being described.
   * The mostly used for debugging and more detailed error messages.
   * Index is -1 when the position is not known.
   *
   * @defaultValue -1
   * @readonly
   */
  readonly index: number
}

/**
 * One step in resolving an injection.
 *
 * The chain is folded once, when the container compiles, and `next` returns the {@link InjectionResolver} the rest of
 * the chain produced. So a resolver has three ways to act: pass other `ctx.bindings` to `next`, wrap the function
 * `next` returns, or ignore `next` and decide the value itself, which takes `terminal` in {@link bindResolver}.
 *
 * A resolver that only changes the bindings returns `next(...)` as it is: wrapping it adds a call to every resolution.
 *
 * A resolver reaches nothing but its own injection. One that needs several components goes around an `$i.object`
 * injection, whose fields the container knows and checks.
 *
 * @example
 * ```ts
 * const kFirstOf = Symbol('my-package:resolver.first-of')
 *
 * bindResolver(kFirstOf, (ctx, next) => {
 *   const fields = next(ctx) as () => Record<string, unknown>
 *
 *   return () => Object.values(fields()).find(value => value !== undefined)
 * })
 *
 * function firstOf<T>(first: InjectionToken<T>, second: InjectionToken<T>): InjectionResult<T | undefined> {
 *   const { resolvers = [] } = $i.object({ first: $i.optional(first), second: $i.optional(second) })
 *
 *   return defineInjection({ resolvers: [{ name: kFirstOf }, ...resolvers] })
 * }
 * ```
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
 * Binds an {@link InjectionResolverFactory} to a name a descriptor can reference.
 *
 * @param name - The name descriptors use to reference the resolver.
 * @param factory - The factory to bind.
 * @param options - `terminal` marks a resolver that decides what the injection resolves to, as collecting every
 *   binding into an array does. An injection accepts only one, and it always runs last. Without it, a resolver that
 *   ignores `next` silently wins over a function such as `$i.allOf`, instead of conflicting with it.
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
 * @throws {@link ErrResolverAlreadyRegistered} if the name is already registered.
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

/**
 * Unbinds the {@link InjectionResolverFactory} bound to the given name.
 *
 * @param name - The name to unbind the factory from.
 */
export function unbindResolver(name: symbol): void {
  registry.delete(notNil(name))
}

/**
 * Checks if a {@link InjectionResolverFactory} is bound to the given name.
 *
 * @param name - The name to check if a factory is bound to.
 */
export function hasResolver(name: symbol): boolean {
  return registry.has(name)
}

/**
 * Retrieves what is bound to the given name.
 *
 * @param name - The name to retrieve the factory for.
 *
 * @throws {@link ErrUnknownResolver} if the name is not registered.
 */
export function resolverFor(name: symbol): ResolverRegistration {
  const registration = registry.get(name)

  if (!registration) {
    throw new ErrUnknownResolver(name)
  }

  return registration
}

/**
 * The names the built-in resolvers answer to.
 *
 * `SORT` and `PROVIDER` transform what passes through them; the rest are terminal, meaning each decides what the
 * injection resolves to, so an injection may name at most one of them.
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
