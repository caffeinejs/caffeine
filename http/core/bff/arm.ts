import type { Call } from './call.js'

/** Why an optional call produced no value. */
export type FailureReason = 'timeout' | 'unavailable'

/** The outcome of an {@link optional} call. */
export type Arm<T> = { ok: true; value: T } | { ok: false; reason: FailureReason }

export interface RequiredCall<T> {
  readonly kind: 'required'
  readonly call: Call<T>
}

export interface OptionalCall<T> {
  readonly kind: 'optional'
  readonly call: Call<T>
}

export type CallSpec<T> = RequiredCall<T> | OptionalCall<T>

/** Marks a call whose failure rejects `join`. */
export function required<T>(call: Call<T>): RequiredCall<T> {
  return { kind: 'required', call }
}

/** Marks a call whose failure becomes an {@link Arm} with a reason, so that `join` still resolves. */
export function optional<T>(call: Call<T>): OptionalCall<T> {
  return { kind: 'optional', call }
}
