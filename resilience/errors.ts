import type { Duration } from '@caffeinejs/std/duration'

export class ErrResilience extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'ErrResilience'
    this.code = code
  }
}

/**
 * Thrown when an option, an argument, a name or an annotation is invalid. A call can reject with it too, when a
 * computed delay or a predicate's answer is unusable.
 */
export class ErrInvalidOption extends ErrResilience {
  constructor(message: string) {
    super(message, 'ERR_INVALID_OPTION')
    this.name = 'ErrInvalidOption'
  }
}

/**
 * A policy refused the call, and the operation did not run. `retryAfter` is how long until the policy would let a call
 * through again, when it knows.
 */
export class ErrCallRefused extends ErrResilience {
  readonly retryAfter: Duration | undefined

  constructor(message: string, code: string, retryAfter: Duration | undefined) {
    super(message, code)
    this.name = 'ErrCallRefused'
    this.retryAfter = retryAfter
  }
}

/**
 * What a resilience error means to a transport that answers a client: `unavailable` when a policy refused the call and
 * it never ran, `timeout` when a time limit passed and the outcome is unknown.
 */
export interface ResilienceFailure {
  readonly kind: 'unavailable' | 'timeout'
  /** The error's `code`, such as `ERR_CALL_NOT_PERMITTED`. */
  readonly code: string
  /** How long until the policy lets a call through again, when it knows. */
  readonly retryAfter: Duration | undefined
}

/** Classifies a refusal or a time limit for a transport; any other error, whatever it is, is `undefined`. */
export function failureOf(error: unknown): ResilienceFailure | undefined {
  if (error instanceof ErrCallRefused) {
    return { kind: 'unavailable', code: error.code, retryAfter: error.retryAfter }
  }
  // Read by its code: the time limiter is a subpath of its own, which the root never imports.
  if (error instanceof ErrResilience && error.code === 'ERR_TIME_LIMIT_EXCEEDED') {
    return { kind: 'timeout', code: error.code, retryAfter: undefined }
  }
  return undefined
}

/** Builds a refusal without running its class's constructor, so no stack trace is captured. */
export function refusal<E extends ErrCallRefused>(
  cls: abstract new (...args: never) => E,
  message: string,
  fields: { readonly [K in Exclude<keyof E, keyof Error>]: E[K] } & { readonly name: string },
): E {
  // Refusals come in bulk while a dependency is down, and a capture costs several times the rest of one.
  const error = Object.create(cls.prototype) as E
  Object.defineProperty(error, 'message', { value: message, writable: true, configurable: true })
  // After `message`, as the constructors set them.
  Object.assign(error, fields)
  // The first line alone, as an error without frames prints.
  Object.defineProperty(error, 'stack', { value: `${fields.name}: ${message}`, writable: true, configurable: true })
  return error
}

/** A class of errors, such as `TypeError` or `ErrHTTP`, matched with `instanceof`. */
export type ErrorClass = abstract new (...args: never) => Error

/**
 * Which errors an option applies to: a predicate, which must return a boolean, or a list of error classes, which
 * matches an error that is an instance of any of them.
 */
export type ErrorMatcher = ((error: unknown) => boolean) | readonly ErrorClass[]

// What a predicate returned instead of a boolean, for the error that says so.
export function described(value: unknown): string {
  if (value === undefined || value === null) {
    return String(value)
  }
  if (typeof (value as { then?: unknown }).then === 'function') {
    return 'a promise'
  }

  const type = typeof value
  return type === 'object' ? 'an object' : `a ${type}`
}
