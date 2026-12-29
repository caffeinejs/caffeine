import type { Binding } from './binding.js'
import { token } from './key.js'

/** Rebuilds the refresh-scoped instances of a {@link Container}. */
export interface Refresher {
  /**
   * Refreshes every refresh-scoped binding, those that carry a label, or one. A component outside the refresh keeps the
   * instance it was given.
   *
   * @throws ErrNotRefreshable when `target` is a binding that is not refresh scoped.
   */
  refresh(target?: symbol | Binding): Promise<void>
}

/** The key that injects the container's {@link Refresher}. */
export const Refresher = token<Refresher>(Symbol.for('@caffeinejs/di:refresher'))

/** The name of the method a {@link SelfRefreshable} implements. */
export const kSelfRefresh: unique symbol = Symbol('@caffeinejs/di:self-refreshable')

/** A refresh-scoped component that refreshes itself in place, instead of being destroyed and built again. */
export interface SelfRefreshable {
  [kSelfRefresh](): void | Promise<void>
}
