import { InjectionToken } from './key.js'
import { ResolutionContext } from './resolution_context.js'

/**
 * What a factory given without an injection list receives. It resolves nothing: declare dependencies with `toFunction`,
 * or in the injection list of `toAsyncFactory`.
 */
export interface FactoryContext {
  /** The key the binding is registered under. */
  readonly key: InjectionToken<unknown>
}

/**
 * Builds an instance: what a `Scope` receives and calls. `toFactory` and `@UseFactory` take a function of
 * {@link FactoryContext} instead.
 */
export type Factory<T = unknown> = (ctx: ResolutionContext) => T

/** A {@link Factory} that builds an instance asynchronously. */
export type AsyncFactory<T = unknown> = Factory<Promise<T>>
