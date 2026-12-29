/** The body of an operation declared as a method. It never runs: it only satisfies the declared return type. */
export function noop<T>(..._args: unknown[]): T {
  return undefined as T
}
