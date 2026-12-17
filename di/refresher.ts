import type { Binding } from './binding.js'
import { token } from './key.js'

/**
 * Refresher allows refreshing refresh-scoped instances within a {@link Container} instance.
 * @example
 * ```ts
 * const refresher = container.refresher
 * await refresher.refresh()
 * ```
 */
export interface Refresher {
  /**
   * Refreshes refresh-scoped instances.
   * When `target` is a label, only bindings tagged with that label are refreshed; when it is a binding, that binding
   * alone. When omitted, all refresh-scoped bindings are refreshed.
   *
   * Of the bindings it refreshes, an async one is torn down after those that depend on it and rebuilt after those it
   * depends on; a self-refreshable instance refreshes at its place in that order. A binding outside the refresh, and a
   * self-refreshable instance, keep what was injected into them. A refresh waits for a refresh or a bulk reset already
   * under way. A failing hook or factory does not stop it, and the first failure is rethrown once it has finished.
   *
   * @param target - A symbol label or one binding, to scope the refresh to a subset of bindings.
   * @returns A promise that resolves when the refresh is complete.
   * @throws ErrNotRefreshable when `target` is a binding that is not refresh-scoped.
   */
  refresh(target?: symbol | Binding): Promise<void>
}

/** The injection key of the container's {@link Refresher}, the one `container.refresher` gives. */
export const Refresher = token<Refresher>(Symbol.for('@caffeinejs/di:refresher'))

/**
 * Symbol key for the `SelfRefreshable` interface.
 * Using a symbol prevents accidental collisions with user-defined methods.
 */
export const kSelfRefresh: unique symbol = Symbol('@caffeinejs/di:self-refreshable')

/**
 * Opt-in interface for refresh-scoped instances that want to refresh in-place
 * instead of being destroyed and recreated.
 *
 * When `refresher.refresh()` is called, if the cached instance implements
 * `SelfRefreshable`, its `[kSelfRefresh]()` method is called and the instance
 * is kept alive. Otherwise the default behavior applies: the instance is reset
 * and recreated on the next resolution.
 *
 * @example
 * ```ts
 * import { kSelfRefresh, SelfRefreshable } from '@caffeinejs/di'
 *
 * @Injectable()
 * @Lifetime(Scopes.REFRESH)
 * class MyService implements SelfRefreshable {
 *   [kSelfRefresh]() {
 *     // reload config, reset caches, etc.
 *   }
 * }
 * ```
 */
export interface SelfRefreshable {
  [kSelfRefresh](): void | Promise<void>
}
