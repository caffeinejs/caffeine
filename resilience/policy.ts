/** What a policy and the operation see of one call. To hand on another signal, pass a copy: `{ ...ctx, signal }`. */
export interface CallContext {
  /** The caller's signal, or one a policy derived from it; `undefined` when there is neither. */
  readonly signal: AbortSignal | undefined
  /**
   * Whether an error is the client's own answer rather than a failing dependency, such as a 404 a request handler
   * throws. A retry does not repeat it, a breaker does not count it and a fallback does not answer it.
   */
  readonly isClientError?: (error: unknown) => boolean
}

/** The protected work. `input` is what the caller passed in, which the built-in policies hand on untouched. */
export type Operation<T, I = void> = (ctx: CallContext, input: I) => Promise<T>

/** Guards an operation. It is generic per call, so one policy serves operations of every result and input type. */
export type Policy = <T, I = void>(op: Operation<T, I>) => Operation<T, I>

/** A policy that may answer with a value of its own instead of the operation's, such as a fallback. */
export type Recovery<R> = <T, I = void>(op: Operation<T, I>) => Operation<T | R, I>

/** A policy with state, such as a circuit breaker. `wrap()` is called when a chain is built, not on each call. */
export interface Wrapper {
  wrap<T, I = void>(op: Operation<T, I>): Operation<T, I>
}

/** A {@link Wrapper} that may answer with a value of its own, as a fallback does. */
export interface RecoveryWrapper<R> {
  wrap<T, I = void>(op: Operation<T, I>): Operation<T | R, I>
  /** Type-only and never set: it lets TypeScript infer `R` from an instance. */
  readonly recovers?: R
}

/** What {@link compose} and {@link decorate} accept as a layer: a policy function or an instance. */
export type PolicyLike = Policy | Wrapper

/** What {@link compose} and {@link decorate} accept as an outermost layer that widens the result. */
export type RecoveryLike<R> = Recovery<R> | RecoveryWrapper<R>
