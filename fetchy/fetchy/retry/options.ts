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
  /** Attempts in total, the first send included. Defaults to 3. */
  maxAttempts: number
  /** Methods retried on a status or a network failure. Defaults to the idempotent ones, QUERY included. */
  methods: readonly string[]
  statusCodes: readonly number[]
  /**
   * The wait before the next attempt, or a function that gives it. Defaults to {@link exponential}, and a wait the
   * server asks for can lengthen it.
   */
  backoff: Duration | Backoff
  /** Response header that says how long to wait, in whole seconds or as an HTTP date. Defaults to `retry-after`. */
  retryAfterHeader: string
  /**
   * Response header that says when a rate limit resets, in Unix seconds, such as `x-ratelimit-reset`. One that counts
   * seconds from now goes in `retryAfterHeader` instead.
   */
  rateLimitResetHeader?: string
  /**
   * The longest wait to accept from the server: a longer one ends the retries with the current response. Unset, the
   * call's timeout is the limit.
   */
  maxRetryAfter?: Duration
  /**
   * How long each attempt may wait for its response headers before it counts as failed. It must be shorter than the
   * call's timeout.
   */
  attemptTimeout?: Duration
  /**
   * Decides whether a failed attempt is sent again, or leaves it to the other options with `undefined`. It cannot go
   * past `maxAttempts`, the budget or the call's timeout, nor send a stream twice.
   */
  shouldRetry?: (outcome: RetryOutcome) => boolean | undefined
  /**
   * Called before the wait ahead of each retry, and awaited. Read the response's headers here, not its body; what it
   * throws ends the call.
   */
  onRetry?: (event: RetryEvent) => unknown
  /**
   * Header that carries a random key, the same on every attempt, such as `idempotency-key`. It makes a POST or a PATCH
   * retryable: set it only for a server that deduplicates requests by it, or one can run twice.
   */
  idempotencyKeyHeader?: string | false
  /**
   * Resumes a GET response whose body fails on the network, with a range request for the missing bytes. It works only
   * for an uncompressed response with a strong `etag` that accepts byte ranges.
   */
  resumeBody?: boolean
}

/** The defaults of `@Retry()`, frozen. */
export const DEFAULT_RETRY_OPTIONS: Readonly<RetryOptions> = Object.freeze({
  maxAttempts: 3,
  methods: Object.freeze(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE', 'QUERY']),
  statusCodes: Object.freeze([408, 413, 429, 500, 502, 503, 504, 521, 522, 524]),
  backoff: exponential(),
  retryAfterHeader: 'retry-after',
})
