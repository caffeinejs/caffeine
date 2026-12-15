import { Binding } from './binding.js'
import { ContainerOps } from './container_interface.js'
import { InjectionToken } from './key.js'
import { ResolutionContext } from './resolution_context.js'

/**
 * What a factory given without an injection list is handed.
 *
 * It resolves nothing: a factory that needs dependencies declares them, with `toFunction(fn, [deps])`, or with the
 * injection list of `toAsyncFactory` and `@UseAsyncFactory`.
 */
export interface FactoryContext {
  /**
   * The {@link InjectionToken} the binding is registered under.
   *
   * @readonly
   */
  readonly key: InjectionToken<unknown>
}

/**
 * Factory is a function that creates an instance, as the container compiles it: what a `Scope` is handed and
 * calls with the {@link ResolutionContext}.
 *
 * `toFactory` and `@UseFactory` take a function of {@link FactoryContext} instead.
 */
export type Factory<T = unknown> = (ctx: ResolutionContext) => T

/**
 * AsyncFactory is a {@link Factory} that creates an instance asynchronously.
 * `toAsyncFactory` and `@UseAsyncFactory` take a function of {@link FactoryContext}, or of their injections, instead.
 *
 * Async provided bindings are constrained to be only either singleton or refresh scoped.
 * Also, they are eagerly instantiated during the container initialization always.
 */
export type AsyncFactory<T = unknown> = Factory<Promise<T>>

/**
 * FactoryCreator is a function that creates a factory for a given key and binding.
 * Useful when you need to pre-process operations to optimize the factory.
 */
export type FactoryCreator<T = unknown> = (
  key: InjectionToken<T>,
  binding: Binding<T>,
  container: ContainerOps,
) => Factory<T>
