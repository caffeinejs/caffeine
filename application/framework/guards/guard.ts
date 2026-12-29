/**
 * What a guard decided, when it says more than `true` or `false`. `unauthenticated` on a denial says the caller is not
 * known, rather than known and not allowed.
 */
export interface GuardOutcome {
  readonly ok: boolean
  readonly reason: string
  readonly unauthenticated?: boolean
}

/**
 * The shape a transport's guard interface extends, `I` being what that transport hands a guard. A guard for several
 * transports narrows its input on `kind`.
 */
export interface BaseGuard<I> {
  guard(input: I): boolean | GuardOutcome | PromiseLike<boolean | GuardOutcome>
}
