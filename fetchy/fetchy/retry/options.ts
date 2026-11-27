import type { Duration } from '@caffeinejs/std/duration'

import type { FetchyRequest } from '../request.js'
import type { FetchyResponse } from '../response.js'
import { type Backoff, exponential } from './backoff.js'

/** What an attempt ended with: a response that is not ok, or an error. */
export interface RetryOutcome {
  /** The request the attempt sent; `request.attempt` numbers it from 1. */
  readonly request: FetchyRequest
  readonly response?: FetchyResponse
  readonly error?: unknown
}

/** An attempt about to be retried, and the wait before the next one. */
export interface RetryEvent extends RetryOutcome {
  readonly delay: Duration
}

export interface RetryOptions {
  /** Attempts in total, the first send included. */
  maxAttempts: number
  /** Methods retried on a status or a transport failure; QUERY is among the defaults: it is safe and idempotent. */
  methods: readonly string[]
  statusCodes: readonly number[]
  /**
   * Codes of the transport failures to retry, matched against `ErrFetchyTransport.transportCode`,
   * the code the runtime or the transport gave the failure, or against the `code` of another error,
   * or of its `cause`, such as one an interceptor registered after `RetryInterceptor` throws.
   *
   * The default is undici's list, plus `EAI_AGAIN` and `UND_ERR_CONNECT_TIMEOUT`: a name that did not resolve yet and
   * a connection that did not open in time, after which nothing reached the server. It holds no timeout of a request
   * the server received: `attemptTimeout` retries a server that answers too slowly.
   */
  errorCodes: readonly string[]
  /**
   * The wait before the next attempt, or a function of the attempt that failed, such as `exponential()`, the
   * default. A number waits exactly; spread waits with `exponential({ jitter })`, also for a constant one:
   * `exponential({ initialDelay: 1 * Second, multiplier: 1, jitter: 0.25 })`. A server wait can lengthen it.
   */
  backoff: Duration | Backoff
  /**
   * Response header carrying the server's retry wait, defaulting to `retry-after`.
   * Names are case-insensitive; values must be whole seconds or an HTTP date, including for custom headers.
   */
  retryAfterHeader: string
  /**
   * Response header carrying the time a rate limit resets, as Unix seconds, such as `x-ratelimit-reset`. Read on a 429
   * when `retryAfterHeader` gives no wait. A header that counts seconds from now, such as `ratelimit-reset`, goes in
   * `retryAfterHeader` instead: read as Unix seconds, its value would lie in the past and wait nothing.
   */
  rateLimitResetHeader?: string
  /**
   * The largest server-requested wait from `retryAfterHeader` or `rateLimitResetHeader` to accept. A larger value
   * ends retries with the current response, without consuming its body. Unset, it is the call's timeout. This does not
   * cap `backoff`. A wait the cap accepts but the time left in the call does not also ends retries with the current
   * response.
   */
  maxRetryAfter?: Duration
  /**
   * Bounds each send until its response headers arrive, an `Authenticator`'s follow-ups included. An attempt that runs
   * past it is retried as a failure; the last one rejects the call with a `DOMException` named `TimeoutError`. It must
   * be shorter than the call's timeout.
   */
  attemptTimeout?: Duration
  /**
   * Decides whether an attempt that failed is sent again: `true` retries it whatever its method, status or error,
   * `false` stops, and `undefined` leaves the decision to the other options. It cannot retry an aborted call, a body
   * that can be read only once, past `maxAttempts` or the interceptor's budget, after a server wait above
   * `maxRetryAfter`, or into a wait past the call's timeout.
   */
  shouldRetry?: (outcome: RetryOutcome) => boolean | undefined
  /**
   * Called before the wait ahead of each retry, and awaited when it returns a promise. A response's body is released
   * after it settles, so read its headers here, not its body. What it throws or rejects with ends the call.
   */
  onRetry?: (event: RetryEvent) => unknown
  /**
   * Header carrying an idempotency key, such as `idempotency-key`. A request whose method is not in `methods` gets
   * one random key, sent on every attempt, and becomes retryable; a key the caller set is kept. Off when unset;
   * `false` does the same and only makes the opt-out explicit.
   *
   * A key makes a POST or a PATCH retryable, so set it only for a server that deduplicates requests by it.
   */
  idempotencyKeyHeader?: string | false
  /**
   * Resumes a GET response whose body fails while it is read, with a range request for the bytes still missing.
   * Only a response that accepts byte ranges, carries a strong `etag` and is not compressed is resumed.
   *
   * A resend that runs past `attemptTimeout` is not sent again.
   *
   * A resume is decided by `errorCodes`, `maxAttempts` and the budget alone: `shouldRetry` and `onRetry` are not
   * called for it. It never starts past the call's timeout, so a `@RawResponse()` body read after the call returned
   * is resumed only while that time has not run out. A resumable response is handed over as a new `Response`, whose
   * `url` is empty.
   */
  resumeBody?: boolean
}

/** The options `@Retry()` fills a field it is not given from. Frozen: a change would alter retries already declared. */
export const DEFAULT_RETRY_OPTIONS: Readonly<RetryOptions> = Object.freeze({
  maxAttempts: 3,
  methods: Object.freeze(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE', 'QUERY']),
  statusCodes: Object.freeze([408, 413, 429, 500, 502, 503, 504, 521, 522, 524]),
  errorCodes: Object.freeze([
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'ENETDOWN',
    'ENETUNREACH',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'EPIPE',
    'UND_ERR_SOCKET',
    'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT',
  ]),
  backoff: exponential(),
  retryAfterHeader: 'retry-after',
})
