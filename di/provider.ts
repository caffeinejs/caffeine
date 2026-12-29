/** Resolves a dependency on every {@link Provider.get}, so that a singleton can use a shorter-lived one. */
export interface Provider<T = unknown> {
  get(): T
}
