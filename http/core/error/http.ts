import { ErrCaffeineWebApplication } from './common.js'
import { newProblem, type Problem, type ProblemIssue } from './problem.js'

export interface ErrHTTPOptions {
  cause?: unknown
  /**
   * The body to send in place of the error's {@link Problem}, unchanged, under the `Content-Type` that `headers` or an
   * `onError` hook sets, or else the one the body implies. The other problem options here are then not sent. Not a
   * `Responder`: return one from a `@Catch` handler instead.
   */
  body?: unknown
  headers?: Record<string, string>
  code?: string
  /** URI reference naming the kind of problem, sent as {@link Problem.type}. `about:blank` when absent. */
  type?: string
  /** A short summary of the kind of problem, sent as {@link Problem.title}. The status phrase when absent. */
  title?: string
  /** URI reference naming this occurrence, sent as {@link Problem.instance}. */
  instance?: string
  /** The class of error a client branches on, sent as {@link Problem.category}. */
  category?: string
  /** What the reader, a person or an agent, should do next, sent as {@link Problem.what_you_should_do}. */
  whatYouShouldDo?: string
  /** RFC 9457 extension members, sent beside the members a {@link Problem} defines, which they cannot replace. */
  extensions?: Record<string, unknown>
  /** Each rule the request broke, sent as {@link Problem.errors}. Left out when empty. */
  errors?: ProblemIssue[]
}

/**
 * An error that answers with an HTTP status. Thrown from a handler, it is rendered as a {@link Problem}, its
 * `message` the problem's `detail`, unless it carries a `body`.
 */
export class ErrHTTP extends ErrCaffeineWebApplication {
  override readonly cause?: unknown
  readonly body?: unknown
  readonly headers?: Record<string, string>
  readonly type?: string
  readonly title?: string
  readonly instance?: string
  readonly category?: string
  readonly whatYouShouldDo?: string
  readonly extensions?: Record<string, unknown>
  readonly errors?: ProblemIssue[]

  constructor(
    readonly statusCode: number,
    message: string,
    options?: ErrHTTPOptions,
  ) {
    super(message, options?.code ?? 'ERR_HTTP')
    this.name = 'ErrHTTP'
    this.cause = options?.cause
    this.body = options?.body
    this.headers = options?.headers
    this.type = options?.type
    this.title = options?.title
    this.instance = options?.instance
    this.category = options?.category
    this.whatYouShouldDo = options?.whatYouShouldDo
    this.extensions = options?.extensions
    this.errors = options?.errors
  }

  /**
   * The {@link Problem} the error handler sends for this error, for a `@Catch` handler that keeps the contract.
   *
   * Ignores {@link ErrHTTPOptions.body}, and never carries a stack trace.
   */
  toProblem(): Problem {
    return newProblem({
      status: this.statusCode,
      code: this.code,
      detail: this.message,
      type: this.type,
      title: this.title,
      instance: this.instance,
      category: this.category,
      whatYouShouldDo: this.whatYouShouldDo,
      extensions: this.extensions,
      errors: this.errors,
    })
  }

  static builder() {
    return new ErrHTTPBuilder()
  }
}

/**
 * Builds an {@link ErrHTTP} member by member, its {@link Problem} fields included.
 *
 * ```ts
 * throw ErrHTTP.builder()
 *   .statusCode(409)
 *   .message('Order 42 is already paid')
 *   .code('ERR_ORDER_PAID')
 *   .type('https://example.com/problems/order-paid')
 *   .title('Order already paid')
 *   .instance('/orders/42')
 *   .category('billing')
 *   .whatYouShouldDo('Fetch the order to read its receipt instead of paying again')
 *   .extension('orderID', '42')
 *   .build()
 * ```
 */
export class ErrHTTPBuilder {
  #statusCode: number = 500
  #message: string = ''
  #options: ErrHTTPOptions = {}

  statusCode(statusCode: number) {
    this.#statusCode = statusCode
    return this
  }

  /** The problem's `detail`: what went wrong this time, written for the client. */
  message(message: string) {
    this.#message = message
    return this
  }

  cause(cause: unknown) {
    this.#options.cause = cause
    return this
  }

  body(body: unknown) {
    this.#options.body = body
    return this
  }

  headers(headers: Record<string, string>) {
    this.#options.headers = headers
    return this
  }

  code(code: string) {
    this.#options.code = code
    return this
  }

  type(type: string) {
    this.#options.type = type
    return this
  }

  /** The problem's `title`: a short summary of the kind of problem, the same on every occurrence. */
  title(title: string) {
    this.#options.title = title
    return this
  }

  instance(instance: string) {
    this.#options.instance = instance
    return this
  }

  /** The class of error a client branches on, such as `rate_limit`. Absent unless set. */
  category(category: string) {
    this.#options.category = category
    return this
  }

  /** What the reader, a person or an agent, should do next, such as when to retry. Absent unless set. */
  whatYouShouldDo(text: string) {
    this.#options.whatYouShouldDo = text
    return this
  }

  /** Adds one extension member. A name {@link Problem} defines itself is not sent. */
  extension(name: string, value: unknown) {
    this.#options.extensions = { ...this.#options.extensions, [name]: value }
    return this
  }

  /** Adds extension members, over those added before. A name {@link Problem} defines itself is not sent. */
  extensions(extensions: Record<string, unknown>) {
    this.#options.extensions = { ...this.#options.extensions, ...extensions }
    return this
  }

  /**
   * Adds entries to the problem's `errors`, after those added before, such as each rule a business check broke:
   *
   * ```ts
   * throw ErrHTTP.builder()
   *   .statusCode(422)
   *   .message('2 items cannot be bought')
   *   .errors(
   *     { code: 'ERR_ITEM_UNAVAILABLE', detail: 'Item 7 is sold out', source: { in: 'body', pointer: '/items/0' } },
   *     { code: 'ERR_QUANTITY_LIMIT', detail: 'At most 3 of item 9', params: { maximum: 3 } },
   *   )
   *   .build()
   * ```
   *
   * Every entry is sent, with no cap. `.options({ errors })` replaces what earlier calls added.
   */
  errors(...issues: ProblemIssue[]) {
    this.#options.errors = [...(this.#options.errors ?? []), ...issues]
    return this
  }

  options(options: ErrHTTPOptions) {
    this.#options = { ...this.#options, ...options }
    return this
  }

  build(): ErrHTTP {
    return new ErrHTTP(this.#statusCode, this.#message, { ...this.#options })
  }
}

export function newHTTPError(): ErrHTTPBuilder {
  return new ErrHTTPBuilder()
}

// 4xx Client Errors
// ---

export class ErrHTTPBadRequest extends ErrHTTP {
  constructor(message: string = 'Bad Request', options?: ErrHTTPOptions) {
    super(400, message, { code: 'ERR_HTTP_BAD_REQUEST', ...options })
    this.name = 'ErrHTTPBadRequest'
  }
}

export class ErrHTTPUnauthorized extends ErrHTTP {
  constructor(message: string = 'Unauthorized', options?: ErrHTTPOptions) {
    super(401, message, { code: 'ERR_HTTP_UNAUTHORIZED', ...options })
    this.name = 'ErrHTTPUnauthorized'
  }
}

export class ErrHTTPPaymentRequired extends ErrHTTP {
  constructor(message: string = 'Payment Required', options?: ErrHTTPOptions) {
    super(402, message, { code: 'ERR_HTTP_PAYMENT_REQUIRED', ...options })
    this.name = 'ErrHTTPPaymentRequired'
  }
}

export class ErrHTTPForbidden extends ErrHTTP {
  constructor(message: string = 'Forbidden', options?: ErrHTTPOptions) {
    super(403, message, { code: 'ERR_HTTP_FORBIDDEN', ...options })
    this.name = 'ErrHTTPForbidden'
  }
}

export class ErrHTTPNotFound extends ErrHTTP {
  constructor(message: string = 'Not Found', options?: ErrHTTPOptions) {
    super(404, message, { code: 'ERR_HTTP_NOT_FOUND', ...options })
    this.name = 'ErrHTTPNotFound'
  }
}

export class ErrHTTPMethodNotAllowed extends ErrHTTP {
  constructor(message: string = 'Method Not Allowed', options?: ErrHTTPOptions) {
    super(405, message, { code: 'ERR_HTTP_METHOD_NOT_ALLOWED', ...options })
    this.name = 'ErrHTTPMethodNotAllowed'
  }
}

export class ErrHTTPNotAcceptable extends ErrHTTP {
  constructor(message: string = 'Not Acceptable', options?: ErrHTTPOptions) {
    super(406, message, { code: 'ERR_HTTP_NOT_ACCEPTABLE', ...options })
    this.name = 'ErrHTTPNotAcceptable'
  }
}

export class ErrHTTPProxyAuthenticationRequired extends ErrHTTP {
  constructor(message: string = 'Proxy Authentication Required', options?: ErrHTTPOptions) {
    super(407, message, { code: 'ERR_HTTP_PROXY_AUTHENTICATION_REQUIRED', ...options })
    this.name = 'ErrHTTPProxyAuthenticationRequired'
  }
}

export class ErrHTTPRequestTimeout extends ErrHTTP {
  constructor(message: string = 'Request Timeout', options?: ErrHTTPOptions) {
    super(408, message, { code: 'ERR_HTTP_REQUEST_TIMEOUT', ...options })
    this.name = 'ErrHTTPRequestTimeout'
  }
}

export class ErrHTTPConflict extends ErrHTTP {
  constructor(message: string = 'Conflict', options?: ErrHTTPOptions) {
    super(409, message, { code: 'ERR_HTTP_CONFLICT', ...options })
    this.name = 'ErrHTTPConflict'
  }
}

export class ErrHTTPGone extends ErrHTTP {
  constructor(message: string = 'Gone', options?: ErrHTTPOptions) {
    super(410, message, { code: 'ERR_HTTP_GONE', ...options })
    this.name = 'ErrHTTPGone'
  }
}

export class ErrHTTPPreconditionFailed extends ErrHTTP {
  constructor(message: string = 'Precondition Failed', options?: ErrHTTPOptions) {
    super(412, message, { code: 'ERR_HTTP_PRECONDITION_FAILED', ...options })
    this.name = 'ErrHTTPPreconditionFailed'
  }
}

export class ErrHTTPContentTooLarge extends ErrHTTP {
  constructor(message: string = 'Content Too Large', options?: ErrHTTPOptions) {
    super(413, message, { code: 'ERR_HTTP_CONTENT_TOO_LARGE', ...options })
    this.name = 'ErrHTTPContentTooLarge'
  }
}

export class ErrHTTPUnsupportedMediaType extends ErrHTTP {
  constructor(message: string = 'Unsupported Media Type', options?: ErrHTTPOptions) {
    super(415, message, { code: 'ERR_HTTP_UNSUPPORTED_MEDIA_TYPE', ...options })
    this.name = 'ErrHTTPUnsupportedMediaType'
  }
}

export class ErrHTTPImATeapot extends ErrHTTP {
  constructor(message: string = "I'm a Teapot", options?: ErrHTTPOptions) {
    super(418, message, { code: 'ERR_HTTP_IM_A_TEAPOT', ...options })
    this.name = 'ErrHTTPImATeapot'
  }
}

export class ErrHTTPMisdirectedRequest extends ErrHTTP {
  constructor(message: string = 'Misdirected Request', options?: ErrHTTPOptions) {
    super(421, message, { code: 'ERR_HTTP_MISDIRECTED_REQUEST', ...options })
    this.name = 'ErrHTTPMisdirectedRequest'
  }
}

export class ErrHTTPUnprocessableContent extends ErrHTTP {
  constructor(message: string = 'Unprocessable Content', options?: ErrHTTPOptions) {
    super(422, message, { code: 'ERR_HTTP_UNPROCESSABLE_CONTENT', ...options })
    this.name = 'ErrHTTPUnprocessableContent'
  }
}

export class ErrHTTPLocked extends ErrHTTP {
  constructor(message: string = 'Locked', options?: ErrHTTPOptions) {
    super(423, message, { code: 'ERR_HTTP_LOCKED', ...options })
    this.name = 'ErrHTTPLocked'
  }
}

export class ErrHTTPFailedDependency extends ErrHTTP {
  constructor(message: string = 'Failed Dependency', options?: ErrHTTPOptions) {
    super(424, message, { code: 'ERR_HTTP_FAILED_DEPENDENCY', ...options })
    this.name = 'ErrHTTPFailedDependency'
  }
}

export class ErrHTTPTooManyRequests extends ErrHTTP {
  constructor(message: string = 'Too Many Requests', options?: ErrHTTPOptions) {
    super(429, message, { code: 'ERR_HTTP_TOO_MANY_REQUESTS', ...options })
    this.name = 'ErrHTTPTooManyRequests'
  }
}

// 5xx Server Errors
// ---

export class ErrHTTPInternalServerError extends ErrHTTP {
  constructor(message: string = 'Internal Server Error', options?: ErrHTTPOptions) {
    super(500, message, { code: 'ERR_HTTP_INTERNAL_SERVER_ERROR', ...options })
    this.name = 'ErrHTTPInternalServerError'
  }
}

export class ErrHTTPNotImplemented extends ErrHTTP {
  constructor(message: string = 'Not Implemented', options?: ErrHTTPOptions) {
    super(501, message, { code: 'ERR_HTTP_NOT_IMPLEMENTED', ...options })
    this.name = 'ErrHTTPNotImplemented'
  }
}

export class ErrHTTPBadGateway extends ErrHTTP {
  constructor(message: string = 'Bad Gateway', options?: ErrHTTPOptions) {
    super(502, message, { code: 'ERR_HTTP_BAD_GATEWAY', ...options })
    this.name = 'ErrHTTPBadGateway'
  }
}

export class ErrHTTPServiceUnavailable extends ErrHTTP {
  constructor(message: string = 'Service Unavailable', options?: ErrHTTPOptions) {
    super(503, message, { code: 'ERR_HTTP_SERVICE_UNAVAILABLE', ...options })
    this.name = 'ErrHTTPServiceUnavailable'
  }
}

export class ErrHTTPGatewayTimeout extends ErrHTTP {
  constructor(message: string = 'Gateway Timeout', options?: ErrHTTPOptions) {
    super(504, message, { code: 'ERR_HTTP_GATEWAY_TIMEOUT', ...options })
    this.name = 'ErrHTTPGatewayTimeout'
  }
}

export class ErrHTTPVersionNotSupported extends ErrHTTP {
  constructor(message: string = 'HTTP Version Not Supported', options?: ErrHTTPOptions) {
    super(505, message, { code: 'ERR_HTTP_VERSION_NOT_SUPPORTED', ...options })
    this.name = 'ErrHTTPVersionNotSupported'
  }
}

export class ErrHTTPInsufficientStorage extends ErrHTTP {
  constructor(message: string = 'Insufficient Storage', options?: ErrHTTPOptions) {
    super(507, message, { code: 'ERR_HTTP_INSUFFICIENT_STORAGE', ...options })
    this.name = 'ErrHTTPInsufficientStorage'
  }
}
