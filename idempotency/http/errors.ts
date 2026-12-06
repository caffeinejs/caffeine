import {
  ErrHTTPBadRequest,
  ErrHTTPConflict,
  ErrHTTPServiceUnavailable,
  ErrHTTPUnprocessableContent,
} from '@caffeinejs/http'
import { Second, type Duration } from '@caffeinejs/std/duration'

/** 400: the route declares idempotency, requires a key, and the request carries none. */
export class ErrHTTPIdempotencyKeyRequired extends ErrHTTPBadRequest {
  constructor(header: string) {
    super(`Cannot accept the request: the ${header} header is required`, { code: 'ERR_HTTP_IDEMPOTENCY_KEY_REQUIRED' })
    this.name = 'ErrHTTPIdempotencyKeyRequired'
  }
}

/** 400: the key is not 1 to 255 printable ASCII characters. */
export class ErrHTTPIdempotencyKeyInvalid extends ErrHTTPBadRequest {
  constructor(cause?: unknown) {
    super('Cannot accept the request: the idempotency key must be 1 to 255 printable ASCII characters', {
      code: 'ERR_HTTP_IDEMPOTENCY_KEY_INVALID',
      cause,
    })
    this.name = 'ErrHTTPIdempotencyKeyInvalid'
  }
}

/** 422: the key came first with another method, route, parameters, query or body. */
export class ErrHTTPIdempotencyKeyReused extends ErrHTTPUnprocessableContent {
  constructor(cause?: unknown) {
    super('Cannot accept the request: this idempotency key was already used for a different request', {
      code: 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED',
      cause,
    })
    this.name = 'ErrHTTPIdempotencyKeyReused'
  }
}

/** 409 with `Retry-After`: a request with the key is still being processed. */
export class ErrHTTPIdempotencyKeyInFlight extends ErrHTTPConflict {
  readonly retryAfter: Duration

  constructor(retryAfter: Duration, cause?: unknown) {
    super('Cannot accept the request: a request with this idempotency key is still being processed', {
      code: 'ERR_HTTP_IDEMPOTENCY_KEY_IN_FLIGHT',
      cause,
      // A client told to wait must not come back early, so the seconds round up, and never to zero.
      headers: { 'retry-after': String(Math.max(1, Math.ceil(retryAfter / Second))) },
    })
    this.name = 'ErrHTTPIdempotencyKeyInFlight'
    this.retryAfter = retryAfter
  }
}

/** 409: the request completed, and its response could not be stored: streamed, coded, or too large. */
export class ErrHTTPIdempotencyResponseUnavailable extends ErrHTTPConflict {
  constructor() {
    super('Cannot replay the request: it completed, and its response was not stored', {
      code: 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE',
    })
    this.name = 'ErrHTTPIdempotencyResponseUnavailable'
  }
}

/** 503: the store failed at claim time, or a stored response cannot be opened. Nothing ran. */
export class ErrHTTPIdempotencyUnavailable extends ErrHTTPServiceUnavailable {
  constructor(cause?: unknown) {
    super('Cannot accept the request: idempotency cannot be guaranteed right now', {
      code: 'ERR_HTTP_IDEMPOTENCY_UNAVAILABLE',
      cause,
    })
    this.name = 'ErrHTTPIdempotencyUnavailable'
  }
}
