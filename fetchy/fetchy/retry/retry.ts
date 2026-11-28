import { type Duration, formatDuration } from '@caffeinejs/std/duration'

import type { Chain } from '../chain.js'
import type { MethodSpec } from '../decorators/registrar/index.js'
import { ErrFetchyConnectionFailed, isNetworkFailure } from '../errors.js'
import type { Interceptor } from '../interceptor.js'
import { discard } from '../internal/discard.js'
import { isReplayable } from '../internal/replayable.js'
import type { FetchyRequest } from '../request.js'
import type { FetchyResponse } from '../response.js'
import { MAX_TIMER_DELAY } from '../timeout/timeout.js'
import { attemptRequest, backoffDelay, pastDeadline } from './_attempt.js'
import { RetryBudget } from './_budget.js'
import { resumable } from './_resume.js'
import { rateLimitReset, retryAfter } from './_retry_after.js'
import { sleep } from './_sleep.js'
import { ErrFetchyInvalidRetryOptions, ErrFetchyRetryNotInstalled } from './errors.js'
import type { RetryOptions, RetryOutcome } from './options.js'

export interface RetryInterceptorOptions {
  /**
   * Stops retries while too many attempts fail, so an outage costs a bounded number of extra requests. Every
   * retryable failure takes a token, every other response received gives back `tokenRatio`, and a retry goes out
   * only while more than half of `maxTokens` remain. Defaults: 10 tokens, 0.1 per response.
   *
   * The budget belongs to the interceptor: every client it is added to shares it, so use one instance per upstream
   * service.
   */
  budget?: { maxTokens?: number; tokenRatio?: number }
}

function checkBudgetOption(name: 'maxTokens' | 'tokenRatio', value: number): void {
  if (!(Number.isFinite(value) && value > 0)) {
    throw new ErrFetchyInvalidRetryOptions(
      'RetryInterceptor',
      `budget.${name} must be a finite number greater than 0, got "${value}"`,
      name === 'maxTokens'
        ? 'Set budget.maxTokens to 10, or leave it unset'
        : 'Set budget.tokenRatio to 0.1, or leave it unset',
    )
  }
}

// The wait a response asks for: `retryAfterHeader`, else, on a 429, `rateLimitResetHeader`. APIs send their rate
// limit's reset on every response, where it says nothing about when a 502 or a 413 can go again.
function serverDelay(response: FetchyResponse, options: RetryOptions): Duration | undefined {
  const now = Date.now()
  const wait = retryAfter(response.headers.get(options.retryAfterHeader), now)

  if (wait !== undefined || options.rateLimitResetHeader === undefined || response.status !== 429) {
    return wait
  }

  return rateLimitReset(response.headers.get(options.rateLimitResetHeader), now)
}

// The request every attempt copies: the call's own, or a copy of it carrying a fresh idempotency key when the method is
// not idempotent by itself and the caller set no key.
function withIdempotencyKey(request: FetchyRequest, options: RetryOptions): FetchyRequest {
  const header = options.idempotencyKeyHeader

  if (typeof header !== 'string' || options.methods.includes(request.method) || request.headers.has(header)) {
    return request
  }

  const keyed = request.clone()
  keyed.headers.set(header, globalThis.crypto.randomUUID())
  return keyed
}

// What holds for every attempt of one call.
interface Call {
  /** The request every attempt copies. */
  readonly base: FetchyRequest
  readonly options: RetryOptions
  /** The request carries the idempotency key header, which makes any method retryable. */
  readonly keyed: boolean
  /** The body survives being sent again. */
  readonly replayable: boolean
}

/**
 * Retries a request per its operation's `@Retry()`: on a response that is not ok whose status is in `statusCodes`, or a
 * network failure (an `ErrFetchyNetwork`, or an error whose code names one), for a method in `methods`, waiting
 * `backoff` between attempts. Every `@Retry()` operation needs it: `FetchyClient.create()` throws
 * {@link ErrFetchyRetryNotInstalled} otherwise. Add it with `FetchyBuilder.addInterceptor(RetryInterceptor.INSTANCE)`,
 * or a `new RetryInterceptor({ budget })`.
 *
 * - An aborted call, and a body that can be read only once, such as a stream, are never retried.
 * - A connection that never opened (`ErrFetchyConnectionFailed`) is retried whatever the method, since nothing reached
 *   the server, as is a request carrying the `idempotencyKeyHeader`. A certificate or proxy failure is such a
 *   connection, and fails again quickly on each attempt.
 * - The transport's own timeout (`ErrFetchyTimeout`), an invalid response and any other error are not retried, unless
 *   `shouldRetry` says so; an attempt that runs past `attemptTimeout` is.
 * - A 413 is retried only when the server names a wait.
 * - `retryAfterHeader` or `rateLimitResetHeader` can lengthen a wait; one above `maxRetryAfter` ends retries.
 * - A wait that would end after the call's timeout is not started: the call ends with the last response or error,
 *   not a `TimeoutError`. The check covers the waits only; an attempt itself can still run into the timeout.
 * - `attemptTimeout` bounds each attempt until its response headers.
 * - `shouldRetry` decides first, but cannot retry an aborted call, a body that can be read only once, past
 *   `maxAttempts` or the budget, after a server wait above `maxRetryAfter`, or into a wait past the call's timeout.
 *
 * The retries run inside one `intercept()`: an interceptor added after this one sees every attempt, numbered by
 * `request.attempt`; one added before it sees the call's outcome once.
 */
export class RetryInterceptor implements Interceptor {
  /** An interceptor without a budget. */
  static readonly INSTANCE = new RetryInterceptor()

  readonly #budget: RetryBudget | undefined

  /**
   * @throws {@link ErrFetchyInvalidRetryOptions} when a budget option is not a finite number greater than 0.
   */
  constructor(options: RetryInterceptorOptions = {}) {
    if (options.budget !== undefined) {
      const { maxTokens = 10, tokenRatio = 0.1 } = options.budget
      checkBudgetOption('maxTokens', maxTokens)
      checkBudgetOption('tokenRatio', tokenRatio)
      this.#budget = new RetryBudget(maxTokens, tokenRatio)
    }
  }

  async intercept(chain: Chain): Promise<FetchyResponse> {
    const meta = chain.meta()

    if (meta.noRetry || !meta.retry) {
      return chain.proceed(chain.request())
    }

    return this.run(chain, meta.retry)
  }

  private async run(chain: Chain, options: RetryOptions): Promise<FetchyResponse> {
    const base = withIdempotencyKey(chain.request(), options)
    const header = options.idempotencyKeyHeader
    const call: Call = {
      base,
      options,
      keyed: typeof header === 'string' && base.headers.has(header),
      replayable: isReplayable(base.body),
    }

    for (let attempt = 1; ; attempt++) {
      const { request, clear, timedOut } = attemptRequest(base, attempt, options)
      let response: FetchyResponse | undefined
      let error: unknown

      try {
        response = await chain.proceed(request)
      } catch (thrown) {
        if (base.signal?.aborted) {
          throw thrown
        }

        error = thrown
      } finally {
        clear()
      }

      if (response?.ok) {
        this.#budget?.success()

        return options.resumeBody && base.method === 'GET' && response.status === 200
          ? resumable(response, { base, attempt, options, budget: this.#budget, send: next => chain.proceed(next) })
          : response
      }

      const outcome: RetryOutcome = response === undefined ? { request, error } : { request, response }
      let delay: Duration | undefined

      try {
        delay = this.nextDelay(call, outcome, response === undefined && timedOut())

        if (delay !== undefined) {
          await options.onRetry?.({ ...outcome, delay })
        }
      } catch (thrown) {
        if (response !== undefined) {
          await discard(response)
        }
        throw thrown
      }

      if (delay === undefined) {
        return this.finish(outcome, base)
      }

      if (response !== undefined) {
        await discard(response)
      }

      await sleep(delay, base.signal)
    }
  }

  // The wait before the next attempt, or undefined when the call ends with this outcome.
  private nextDelay(call: Call, outcome: RetryOutcome, timedOut: boolean): Duration | undefined {
    const { options } = call
    const budget = this.#budget
    const attempt = outcome.request.attempt

    // An aborted call ends with its reason: no hook hears of a retry it will never send.
    if (call.base.signal?.aborted) {
      return undefined
    }
    const wait = outcome.response === undefined ? undefined : serverDelay(outcome.response, options)

    if (!this.isRetryable(call, outcome, timedOut, wait)) {
      if (outcome.response !== undefined) {
        budget?.success()
      }
      return undefined
    }

    budget?.failure()

    if (attempt >= options.maxAttempts || budget?.allows() === false) {
      return undefined
    }

    // Without a cap, the call's deadline below bounds the wait.
    if (
      wait !== undefined &&
      (wait > MAX_TIMER_DELAY || (options.maxRetryAfter !== undefined && wait > options.maxRetryAfter))
    ) {
      return undefined
    }

    const delay = Math.max(backoffDelay(options, attempt), wait ?? 0)

    if (pastDeadline(call.base, delay)) {
      return undefined
    }

    return delay
  }

  private isRetryable(call: Call, outcome: RetryOutcome, timedOut: boolean, wait: Duration | undefined): boolean {
    const { options } = call

    if (!call.replayable) {
      return false
    }

    if (options.shouldRetry !== undefined) {
      const verdict: unknown = options.shouldRetry(outcome)

      if (verdict === true || verdict === false) {
        return verdict
      }

      if (verdict !== undefined) {
        throw new ErrFetchyInvalidRetryOptions(
          '@Retry',
          `shouldRetry returned ${typeof verdict}`,
          'Return true, false or undefined',
        )
      }
    }

    const allowed = call.keyed || options.methods.includes(call.base.method)
    const { response, error } = outcome

    if (response !== undefined) {
      return (
        allowed &&
        options.statusCodes.includes(response.status) &&
        // The same body gets the same 413 unless the server names a wait.
        (response.status !== 413 || wait !== undefined)
      )
    }

    if (timedOut) {
      return allowed
    }

    // Nothing reached the server of a connection that never opened, so any method can go again.
    return isNetworkFailure(error) && (allowed || error instanceof ErrFetchyConnectionFailed)
  }

  // Ends the call with the outcome of its last attempt. An aborted call rejects with its reason instead of a response,
  // which is released.
  private async finish(outcome: RetryOutcome, base: FetchyRequest): Promise<FetchyResponse> {
    if (outcome.response === undefined) {
      throw outcome.error
    }

    if (base.signal?.aborted) {
      await discard(outcome.response)
      base.signal.throwIfAborted()
    }

    return outcome.response
  }
}

// Checks, when a client creates an operation, that its retry can run: the client carries a RetryInterceptor, no fixed
// header stands in for a per-call idempotency key, and an attempt timeout leaves room for a retry within the timeout.
export function checkRetry(label: string, meta: MethodSpec, interceptors: readonly Interceptor[]): void {
  if (meta.retry === undefined || meta.noRetry) {
    return
  }

  if (!interceptors.some(interceptor => interceptor instanceof RetryInterceptor)) {
    throw new ErrFetchyRetryNotInstalled(label)
  }

  const key = meta.retry.idempotencyKeyHeader

  // A key set once for the operation goes out on every call: a deduplicating server would answer a new request with
  // the stored result of another.
  if (typeof key === 'string' && meta.headers.has(key)) {
    throw new ErrFetchyInvalidRetryOptions(
      '@Retry',
      `idempotencyKeyHeader ${JSON.stringify(key)} of "${label}" has a fixed value, so every call would send the same key`,
      'Remove the header from @HeaderMap(), and let RetryInterceptor make one per call or pass one with Header()',
    )
  }

  const attemptTimeout = meta.retry.attemptTimeout
  const timeout = meta.timeout

  if (attemptTimeout !== undefined && timeout !== undefined && attemptTimeout >= timeout) {
    throw new ErrFetchyInvalidRetryOptions(
      '@Retry',
      `attemptTimeout ${formatDuration(attemptTimeout)} of "${label}" is not shorter than its call timeout ${formatDuration(timeout)}`,
      'Set attemptTimeout below the timeout, or raise the timeout with @Timeout()',
    )
  }
}
