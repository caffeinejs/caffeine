import { type Duration, formatDuration } from '@caffeinejs/std/duration'

import { classOrMember } from '../decorators/decorator_util.js'
import { configureClass, configureMethod } from '../decorators/registrar/registrar.js'
import { ErrFetchyInvalidDecoratorTarget } from '../errors.js'
import { MAX_TIMER_DELAY } from '../timeout/timeout.js'
import { ErrFetchyInvalidRetryOptions } from './errors.js'
import { DEFAULT_RETRY_OPTIONS, type RetryOptions } from './options.js'

// An HTTP token (RFC 9110), the names `Headers` accepts and the form of a method.
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function invalid(reason: string, solution: string): ErrFetchyInvalidRetryOptions {
  return new ErrFetchyInvalidRetryOptions('@Retry', reason, solution)
}

// Request headers HTTP or a client already gives a meaning, which no idempotency key can reuse.
const STANDARD_REQUEST_HEADER =
  /^(accept(-.+)?|authorization|cache-control|connection|content-.+|cookie|expect|host|if-.+|origin|pragma|range|referer|te|trailer|transfer-encoding|upgrade|user-agent|via)$/i

const HEADER_EXAMPLES = {
  retryAfterHeader: 'retry-after',
  rateLimitResetHeader: 'x-ratelimit-reset',
  idempotencyKeyHeader: 'idempotency-key',
} as const

function checkHeaderName(name: keyof typeof HEADER_EXAMPLES, value: string): void {
  if (!HEADER_NAME.test(value)) {
    throw invalid(
      `${name} ${JSON.stringify(value)} is not a valid header name`,
      `Set ${name} to a header name of letters, digits and "-", such as "${HEADER_EXAMPLES[name]}"`,
    )
  }
}

function checkFunction(name: 'shouldRetry' | 'onRetry', value: unknown): void {
  if (value !== undefined && typeof value !== 'function') {
    throw invalid(`${name} must be a function, got ${typeof value}`, `Pass a function, or leave ${name} unset`)
  }
}

function isDuration(value: unknown): value is Duration {
  return typeof value === 'number' && !Number.isNaN(value)
}

// A value in a message, quoted: a Duration as one, anything else as it is, since an untyped caller can pass anything.
function shown(value: unknown): string {
  return typeof value === 'number' ? `"${formatDuration(value)}"` : (JSON.stringify(value) ?? String(value))
}

// Fills the defaults, checks every option and freezes the result, so a request never runs on options that cannot work
// and no caller can change a retry once declared. A field set to `undefined` takes its default.
function resolveRetryOptions(options: Partial<RetryOptions>): RetryOptions {
  const defined = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
  const resolved: RetryOptions = { ...DEFAULT_RETRY_OPTIONS, ...defined }
  const { maxAttempts, backoff, maxRetryAfter, attemptTimeout, idempotencyKeyHeader, resumeBody } = resolved

  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw invalid(
      `maxAttempts must be a whole number of at least 1, got "${maxAttempts}"`,
      'Set maxAttempts to 3, or 1 for no retry',
    )
  }

  if (typeof backoff === 'number') {
    if (!(backoff >= 0 && backoff <= MAX_TIMER_DELAY)) {
      throw invalid(
        `backoff must be between 0s and ${formatDuration(MAX_TIMER_DELAY)}, got ${shown(backoff)}`,
        'Pass a Duration such as 500 * Millisecond, or exponential()',
      )
    }
  } else if (typeof backoff !== 'function') {
    throw invalid(
      `backoff must be a Duration or a function, got ${typeof backoff}`,
      'Pass a Duration such as 500 * Millisecond, or exponential()',
    )
  }

  for (const name of ['methods', 'statusCodes', 'errorCodes'] as const) {
    if (!Array.isArray(resolved[name])) {
      throw invalid(`${name} must be a list, got ${typeof resolved[name]}`, `Pass ${name} as an array`)
    }
  }

  for (const method of resolved.methods) {
    if (typeof method !== 'string' || !HEADER_NAME.test(method)) {
      throw invalid(
        `methods has ${JSON.stringify(method)}, which is not an HTTP method`,
        'List methods such as "GET" and "PUT"',
      )
    }
  }

  for (const status of resolved.statusCodes) {
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw invalid(
        `statusCodes has "${status}", which is not an error status`,
        'List statuses from 400 to 599, such as 503',
      )
    }
  }

  for (const code of resolved.errorCodes) {
    if (typeof code !== 'string' || code === '') {
      throw invalid(
        `errorCodes has ${JSON.stringify(code)}, which is not an error code`,
        'List codes such as "ECONNRESET"',
      )
    }
  }

  checkHeaderName('retryAfterHeader', resolved.retryAfterHeader)

  if (resolved.rateLimitResetHeader !== undefined) {
    checkHeaderName('rateLimitResetHeader', resolved.rateLimitResetHeader)
  }

  if (idempotencyKeyHeader !== undefined && idempotencyKeyHeader !== false) {
    if (typeof idempotencyKeyHeader !== 'string') {
      throw invalid(
        `idempotencyKeyHeader must be a header name or false, got "${String(idempotencyKeyHeader)}"`,
        'Set idempotencyKeyHeader to "idempotency-key", or to false to send no key',
      )
    }
    checkHeaderName('idempotencyKeyHeader', idempotencyKeyHeader)

    // A header every request may carry would make every POST look keyed, and retryable, with no key at all.
    if (STANDARD_REQUEST_HEADER.test(idempotencyKeyHeader)) {
      throw invalid(
        `idempotencyKeyHeader ${JSON.stringify(idempotencyKeyHeader)} is a standard request header`,
        'Set idempotencyKeyHeader to a header of its own, such as "idempotency-key"',
      )
    }
  }

  if (maxRetryAfter !== undefined && !(isDuration(maxRetryAfter) && maxRetryAfter >= 0)) {
    throw invalid(
      `maxRetryAfter must be 0s or more, got ${shown(maxRetryAfter)}`,
      'Pass a Duration such as 30 * Second',
    )
  }

  if (
    attemptTimeout !== undefined &&
    !(isDuration(attemptTimeout) && attemptTimeout > 0 && attemptTimeout <= MAX_TIMER_DELAY)
  ) {
    throw invalid(
      `attemptTimeout must be greater than 0s and at most ${formatDuration(MAX_TIMER_DELAY)}, got ${shown(attemptTimeout)}`,
      'Pass a Duration such as 2 * Second',
    )
  }

  checkFunction('shouldRetry', resolved.shouldRetry)
  checkFunction('onRetry', resolved.onRetry)

  if (resumeBody !== undefined && typeof resumeBody !== 'boolean') {
    throw invalid(`resumeBody must be true or false, got ${typeof resumeBody}`, 'Set resumeBody to true or false')
  }

  return Object.freeze({
    ...resolved,
    methods: Object.freeze(resolved.methods.map(method => method.toUpperCase())),
    statusCodes: Object.freeze([...resolved.statusCodes]),
    errorCodes: Object.freeze([...resolved.errorCodes]),
  })
}

/**
 * Opts a class (default for all its operations) or an operation into retry, carried out by `RetryInterceptor`
 * (`@caffeinejs/fetchy/retry`). Unset fields take `DEFAULT_RETRY_OPTIONS`: 3 attempts, idempotent methods and QUERY,
 * a jittered exponential backoff from 500 ms. A method-level `@Retry()` replaces a class-level one whole; options are
 * not merged across levels. `RetryInterceptor` says what is retried and when.
 *
 * The client must carry a `RetryInterceptor`: `FetchyClient.create()` throws `ErrFetchyRetryNotInstalled` otherwise.
 * @throws {@link ErrFetchyInvalidRetryOptions} when an option cannot work, such as `maxAttempts: 0`, a negative
 * `backoff`, a method that is not an HTTP token, or a header option that is not a valid header name.
 */
export function Retry(options: Partial<RetryOptions> = {}) {
  // Validated at declaration, before a request could run on options that cannot work.
  const resolved = resolveRetryOptions(options)

  return classOrMember(
    'Retry',
    (_target, context) => configureClass(context, spec => spec.retry(resolved)),
    context => configureMethod(context, spec => spec.retry(resolved)),
  )
}

/**
 * Cancels an inherited class-level `@Retry()` for this method (or field-declared operation).
 */
export function NoRetry() {
  return function (_value: unknown, context: ClassMethodDecoratorContext | ClassFieldDecoratorContext): void {
    if ((context.kind !== 'method' && context.kind !== 'field') || context.static) {
      throw new ErrFetchyInvalidDecoratorTarget('NoRetry', 'an instance method or field')
    }

    configureMethod(context, spec => spec.noRetry(true))
  }
}
