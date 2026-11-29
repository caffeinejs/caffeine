import { errMessage, type ErrMessageBuilder } from '@caffeinejs/std/err'

import type { URLParamDescriptor } from './internal/param_descriptor.js'
import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'

// Names a request in a message without its query string, which often carries credentials.
export function requestLabel(request: FetchyRequest): string {
  const query = request.path.indexOf('?')
  const path = query === -1 ? request.path : request.path.slice(0, query)

  return `${request.method} ${request.origin}${path}`
}

// Names what a value is without showing it, since a part may carry a secret. A generator object's constructor has no
// name, so its tag names it: `AsyncGenerator`.
function typeName(value: unknown): string {
  if (typeof value !== 'object' || value === null) {
    return typeof value
  }

  const name: unknown = Object.getPrototypeOf(value)?.constructor?.name

  return typeof name === 'string' && name !== '' ? name : Object.prototype.toString.call(value).slice(8, -1)
}

// The fix for a part value that cannot be sent, by what the value most likely is. Bytes come first: a typed array is
// iterable too.
function partSolutions(value: unknown): string[] {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return ["Send bytes as new Blob([bytes]), or as new File([bytes], 'name.bin', { type }) to name them"]
  }

  if (value instanceof Date) {
    return ['Send a date as text: date.toISOString()']
  }

  if (typeof value === 'object' && value !== null) {
    if (Symbol.asyncIterator in value) {
      return [
        'Send a file from disk as the Blob that await fs.openAsBlob(path) returns',
        'Read any other stream into a Blob first: await new Response(stream).blob()',
      ]
    }

    if (Symbol.iterator in value) {
      return ['Pass the items as one flat array, one part each: Array.from(value) or value.flat()']
    }
  }

  return ["Send an object as JSON: new Blob([JSON.stringify(value)], { type: 'application/json' })"]
}

/** Base class of every error fetchy throws. */
export class ErrFetchy extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrFetchy'
    this.code = code
  }
}

/**
 * Thrown when a decorator is applied to a class/method/field it does not support
 * (e.g. `@API` applied to a method, `@GET` applied to a class).
 */
export class ErrFetchyInvalidDecoratorTarget extends ErrFetchy {
  constructor(decoratorName: string, expected: string) {
    super(
      errMessage(`Cannot apply @${decoratorName}: expected ${expected}`)
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidDecoratorTarget)
        .build(),
      'ERR_FETCHY_INVALID_DECORATOR_TARGET',
    )
    this.name = 'ErrFetchyInvalidDecoratorTarget'
  }
}

/**
 * Thrown when a decorated method's configuration is structurally invalid. A second HTTP verb on
 * one member is rejected when the class is defined; the rest when the client is built (missing
 * HTTP method, a body on GET/HEAD/OPTIONS, a path parameter with no matching `{key}` placeholder,
 * a form field without `@FormURLEncoded`, a part without `@Multipart`, more than one `@Body()`, and
 * so on). A client-build failure names the operation as `Class.member`, after the class that
 * declares it.
 */
export class ErrFetchyInvalidRoute extends ErrFetchy {
  constructor(method: string, reason: string) {
    super(
      errMessage(`Invalid route configuration for method "${method}": ${reason}`)
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidRoute)
        .build(),
      'ERR_FETCHY_INVALID_ROUTE',
    )
    this.name = 'ErrFetchyInvalidRoute'
  }
}

/**
 * Thrown when `create()` is called on a class that, with its base classes, declares no operation.
 */
export class ErrFetchyEmptyClient extends ErrFetchy {
  constructor(className: string) {
    super(
      errMessage(`Cannot create client for "${className}": neither the class nor its base classes declare an operation`)
        .reference('@caffeinejs/fetchy', ErrFetchyEmptyClient)
        .build(),
      'ERR_FETCHY_EMPTY_CLIENT',
    )
    this.name = 'ErrFetchyEmptyClient'
  }
}

/**
 * Thrown when `create()` is called on a class that neither carries `@API()` nor extends a class
 * that does.
 */
export class ErrFetchyMissingAPIDecorator extends ErrFetchy {
  constructor(className: string) {
    super(
      errMessage(`Cannot create client for "${className}": missing @API() class decorator`)
        .reference('@caffeinejs/fetchy', ErrFetchyMissingAPIDecorator)
        .build(),
      'ERR_FETCHY_MISSING_API_DECORATOR',
    )
    this.name = 'ErrFetchyMissingAPIDecorator'
  }
}

/**
 * Thrown by the default response handler when the underlying HTTP call resolves with a non-ok
 * response. Carries the request and the response for inspection by callers.
 *
 * `request` is the request the operation built, before interceptors or an authenticator replaced
 * it. `status`, `headers` and `body` come from the response that ended the call, which may answer a
 * retry or an authentication follow-up. `body` is what the response handler's converter made of
 * the body, the body's text when that converter cannot read it, or `undefined` when the body is
 * empty or cannot be read.
 *
 * The message names the request without its query string, which often carries credentials.
 * `request` keeps the whole request but is not enumerable, so a logger that serializes an error's
 * properties leaves its query and body out.
 */
export class ErrFetchyHTTP extends ErrFetchy {
  declare readonly request: FetchyRequest
  readonly status: number
  readonly statusText: string
  readonly headers: Headers
  readonly body: unknown

  constructor(request: FetchyRequest, response: FetchyResponse, body: unknown) {
    super(
      `Request "${requestLabel(request)}" failed with status ${response.status} ${response.statusText}`,
      'ERR_FETCHY_HTTP',
    )

    this.name = 'ErrFetchyHTTP'
    Object.defineProperty(this, 'request', { value: request })
    this.status = response.status
    this.statusText = response.statusText
    this.headers = response.headers
    this.body = body
  }

  toJSON(): object {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      status: this.status,
      statusText: this.statusText,
      body: this.body,
    }
  }
}

function conversionMessage(request: FetchyRequest, response: FetchyResponse): string {
  const type = response.headers.get('content-type')
  const contentType = type === null ? 'with no content-type' : `with content-type "${type}"`

  return errMessage(
    `Cannot convert the response to "${requestLabel(request)}": its converter failed on status ${response.status} ${contentType}`,
  )
    .solutions(
      "Read the error's cause: it is what the converter threw, or the error its read of the body failed with",
      'Set the converter that matches the response with @UseResponseConverter()',
    )
    .reference('@caffeinejs/fetchy', ErrFetchyConversion)
    .build()
}

/**
 * Thrown when the response converter fails on a response, such as a 200 whose body is not JSON. `cause` is what the
 * converter threw. A body that fails while it is read with a transport code naming a network, connection-lost, timeout
 * or invalid-response failure, such as `ECONNRESET`, rejects with that transport error instead, an `ErrFetchy` the
 * converter throws, such as `ErrFetchyResponseTooLarge`, as it is, and an aborted call with its signal's reason. Any
 * other failure rejects as this error: one with no code, a code no transport class names, such as `ETIMEDOUT`, or a
 * connection-failed code, such as `ECONNREFUSED`.
 *
 * `request` is the request the operation built; it is not enumerable. `status`, `statusText` and `headers` come from the
 * response the converter failed on. The message names the request without its query string, and `toJSON()` leaves
 * `request`, `headers` and `cause` out.
 */
export class ErrFetchyConversion extends ErrFetchy {
  declare readonly request: FetchyRequest
  readonly status: number
  readonly statusText: string
  readonly headers: Headers

  /**
   * @param cause - The error the converter threw, kept as `cause`
   */
  constructor(request: FetchyRequest, response: FetchyResponse, cause: unknown) {
    super(conversionMessage(request, response), 'ERR_FETCHY_CONVERSION', { cause })

    this.name = 'ErrFetchyConversion'
    Object.defineProperty(this, 'request', { value: request })
    this.status = response.status
    this.statusText = response.statusText
    this.headers = response.headers
  }

  toJSON(): object {
    return { name: this.name, code: this.code, message: this.message, status: this.status, statusText: this.statusText }
  }
}

// The code a transport failure carries: undici's errors and Node's and Bun's system errors on themselves, fetch's
// TypeError on Node on its cause.
export function transportCodeOf(error: unknown): string | undefined {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined
  const code = failure?.code
  const causeCode = failure?.cause?.code

  // A DOMException's code is a number, which names no transport failure.
  return typeof code === 'string' ? code : typeof causeCode === 'string' ? causeCode : undefined
}

type TransportErrorClass = (new (request: FetchyRequest, cause: unknown) => ErrFetchyTransport) & {
  readonly prototype: ErrFetchyTransport
}

// The first line of a transport failure: what failed for the request, and the transport's code when it gave one.
function failureLine(
  request: FetchyRequest,
  transportCode: string | undefined,
  action: string,
  reason: string,
): string {
  const code = transportCode === undefined ? '' : ` (${transportCode})`

  return `Cannot ${action} "${requestLabel(request)}": ${reason}${code}`
}

// The message of a transport failure: its first line, the solutions that hold for its code, and last the cause, which
// every failure has.
function failureMessage(
  request: FetchyRequest,
  transportCode: string | undefined,
  action: string,
  reason: string,
  Class: TransportErrorClass,
  ...solutions: string[]
): string {
  return errMessage(failureLine(request, transportCode, action, reason))
    .solutions(...solutions, READ_THE_CAUSE)
    .reference('@caffeinejs/fetchy', Class)
    .build()
}

const READ_THE_CAUSE = "Read the error's cause: it is the error the transport failed with, unchanged"

const NO_SERVER_CODES = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']

function transportMessage(request: FetchyRequest, transportCode: string | undefined): string {
  return failureMessage(request, transportCode, 'send', 'the transport failed', ErrFetchyTransport)
}

// The base URL most likely names no server when no host goes by its name or nothing listens there.
function connectionFailedMessage(request: FetchyRequest, transportCode: string | undefined): string {
  const reason = 'no connection to the server could be opened'

  return transportCode !== undefined && NO_SERVER_CODES.includes(transportCode)
    ? failureMessage(
        request,
        transportCode,
        'send',
        reason,
        ErrFetchyConnectionFailed,
        'Set FetchyBuilder.baseURL() to the scheme, host and port the server listens on',
      )
    : failureMessage(request, transportCode, 'send', reason, ErrFetchyConnectionFailed)
}

function connectionLostMessage(request: FetchyRequest, transportCode: string | undefined): string {
  return failureMessage(
    request,
    transportCode,
    'complete',
    'the connection closed before the response was complete',
    ErrFetchyConnectionLost,
  )
}

function timeoutMessage(request: FetchyRequest, transportCode: string | undefined): string {
  return failureMessage(
    request,
    transportCode,
    'complete',
    'the server did not answer in time',
    ErrFetchyTimeout,
    "Raise the transport's headers or body timeout, or answer faster on the server",
  )
}

function invalidResponseMessage(request: FetchyRequest, transportCode: string | undefined): string {
  return failureMessage(
    request,
    transportCode,
    'read the response to',
    'it is not valid HTTP or exceeds a limit',
    ErrFetchyInvalidResponse,
  )
}

type TransportFailure = {
  readonly name: string
  readonly code: string
  readonly message: (request: FetchyRequest, transportCode: string | undefined) => string
}

/**
 * Thrown when the transport fails to send a request or to deliver its response, and no subclass can be sure what
 * happened: a failure carrying a code none of them names, or none at all. Each subclass says what may have reached the
 * server.
 *
 * On a failed send, `request` is the request the transport was handed, after interceptors and an authenticator changed
 * it, so it may carry headers they set. On a failed read of the response body, it is the request the operation built.
 * It is not enumerable. The message names the request without its query string, and never repeats the cause's message.
 *
 * `cause` is the error the transport failed with, unchanged and unredacted: its message may name what the request
 * carried, such as a header value, or the whole URL with its query string, as Deno's does; Bun's carries that URL in an
 * enumerable `path` property. `toJSON()` leaves `request` and `cause` out, but `util.inspect`, pino's `err` serializer
 * and a logger the logging interceptor is given still write the cause's message and stack.
 *
 * `transportCode` is the code the failure carries, if any: undici's and Bun's on the error, fetch's on Node on its
 * cause. Deno and browsers report none. A `TypeError` with no code that `FetchTransport`'s `fetch` rejects with fails
 * as an {@link ErrFetchyNetwork}; any other failure without a code is an `ErrFetchyTransport` with no `transportCode`.
 * A response body that fails while it is read, by the response converter, an interceptor or an authenticator, is this
 * error or a subclass when its code names a network, connection-lost, timeout or invalid-response failure, such as
 * `ECONNRESET` or `ENETUNREACH`. Otherwise the converter's read fails as an {@link ErrFetchyConversion}, and an
 * interceptor's or an authenticator's with its own error. So does an error an interceptor or an authenticator throws:
 * one whose code names such a failure is this error, and one whose code names a connection-failed failure, such as
 * `ECONNREFUSED`, is a connection it could not open itself, and stays as it is. A failure of the request's own body
 * stream that carries a transport code, such as a piped upstream reset with `ECONNRESET`, is reported as this
 * request's. A body read after `@RawResponse()` fails with the transport's own error.
 */
export class ErrFetchyTransport extends ErrFetchy {
  protected static readonly failure: TransportFailure = {
    name: 'ErrFetchyTransport',
    code: 'ERR_FETCHY_TRANSPORT',
    message: transportMessage,
  }

  declare readonly request: FetchyRequest
  readonly transportCode: string | undefined

  /**
   * @param cause - The error the transport failed with, kept as `cause`
   */
  constructor(request: FetchyRequest, cause: unknown) {
    const transportCode = transportCodeOf(cause)
    const failure = (new.target as typeof ErrFetchyTransport).failure

    super(failure.message(request, transportCode), failure.code, { cause })

    this.name = failure.name
    Object.defineProperty(this, 'request', { value: request })
    this.transportCode = transportCode
  }

  toJSON(): object {
    return { name: this.name, code: this.code, message: this.message, transportCode: this.transportCode }
  }
}

// The cause first: where there is no network panel, it is what says why the request failed.
function networkMessage(request: FetchyRequest, transportCode: string | undefined): string {
  return errMessage(failureLine(request, transportCode, 'complete', 'the request failed on the network'))
    .solutions(
      READ_THE_CAUSE,
      ...(transportCode === undefined
        ? ['Read the request in the network panel of the developer tools, which shows why it failed']
        : []),
    )
    .reference('@caffeinejs/fetchy', ErrFetchyNetwork)
    .build()
}

/**
 * Thrown when the request failed on the network, and the transport cannot say whether it reached the server: a
 * `TypeError` with no code from `FetchTransport`'s `fetch`, which a browser gives for a refused connection, a bad port,
 * a CORS refusal and too many redirects alike, or a code such as `ENETUNREACH` or `EHOSTDOWN`, which the OS reports
 * whether a connection was open or not. Its subclasses {@link ErrFetchyConnectionFailed} and
 * {@link ErrFetchyConnectionLost} say what reached the server. `RetryInterceptor` retries it for a method in `methods`.
 */
export class ErrFetchyNetwork extends ErrFetchyTransport {
  protected static override readonly failure: TransportFailure = {
    name: 'ErrFetchyNetwork',
    code: 'ERR_FETCHY_NETWORK',
    message: networkMessage,
  }
}

/**
 * Thrown when no connection to the server could be opened: its name did not resolve, nothing listened, the connection
 * or its TLS handshake did not complete, or a proxy refused it. Nothing reached the server.
 */
export class ErrFetchyConnectionFailed extends ErrFetchyNetwork {
  protected static override readonly failure: TransportFailure = {
    name: 'ErrFetchyConnectionFailed',
    code: 'ERR_FETCHY_CONNECTION_FAILED',
    message: connectionFailedMessage,
  }
}

/**
 * Thrown when the connection closed before the response was complete. The server may have received the request, and
 * acted on it.
 */
export class ErrFetchyConnectionLost extends ErrFetchyNetwork {
  protected static override readonly failure: TransportFailure = {
    name: 'ErrFetchyConnectionLost',
    code: 'ERR_FETCHY_CONNECTION_LOST',
    message: connectionLostMessage,
  }
}

/**
 * Thrown when the server did not send the response headers, or the next part of the body, within the transport's own
 * timeout. The server received the request. A call that runs past its own timeout, set with `@Timeout()` or
 * `FetchyBuilder.timeout()`, rejects with a `DOMException` named `TimeoutError` instead. So does a call whose `Signal()`
 * argument times out, such as one from `AbortSignal.timeout()`.
 */
export class ErrFetchyTimeout extends ErrFetchyTransport {
  protected static override readonly failure: TransportFailure = {
    name: 'ErrFetchyTimeout',
    code: 'ERR_FETCHY_TIMEOUT',
    message: timeoutMessage,
  }
}

/**
 * Thrown when the response is not valid HTTP, or exceeds a limit of the transport: headers too large, a body longer or
 * shorter than its length, too many redirects, where the transport reports it with a code. The server received the
 * request.
 */
export class ErrFetchyInvalidResponse extends ErrFetchyTransport {
  protected static override readonly failure: TransportFailure = {
    name: 'ErrFetchyInvalidResponse',
    code: 'ERR_FETCHY_INVALID_RESPONSE',
    message: invalidResponseMessage,
  }
}

function responseTooLargeMessage(request: FetchyRequest, transportCode: string | undefined): string {
  return failureMessage(
    request,
    transportCode,
    'read the response to',
    'its body is larger than maxResponseSize',
    ErrFetchyResponseTooLarge,
    "Raise the transport's maxResponseSize, such as 10 * MiB",
  )
}

/**
 * Thrown when a response body is larger than the transport allows: `FetchTransportOptions.maxResponseSize`, or the
 * `maxResponseSize` of the dispatcher a transport sends through. The server received the request.
 */
export class ErrFetchyResponseTooLarge extends ErrFetchyInvalidResponse {
  protected static override readonly failure: TransportFailure = {
    name: 'ErrFetchyResponseTooLarge',
    code: 'ERR_FETCHY_RESPONSE_TOO_LARGE',
    message: responseTooLargeMessage,
  }
}

/**
 * Thrown when the request cannot be built as sent: an invalid header name or value, method, URL or `FetchTransport`
 * `init` option. Nothing is sent.
 *
 * `cause` is the error the platform threw, whose message may name the offending header value. `request` is the request
 * the transport was handed; it is not enumerable, and `toJSON()` leaves `cause` out.
 */
export class ErrFetchyInvalidRequest extends ErrFetchy {
  declare readonly request: FetchyRequest

  /**
   * @param cause - The error the platform threw, kept as `cause`
   */
  constructor(request: FetchyRequest, cause: unknown) {
    super(
      errMessage(`Cannot send "${requestLabel(request)}": its method, a header, its URL or an init option is not valid`)
        .solutions("Read the error's cause: it is the error the request was refused with")
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidRequest)
        .build(),
      'ERR_FETCHY_INVALID_REQUEST',
      { cause },
    )

    this.name = 'ErrFetchyInvalidRequest'
    Object.defineProperty(this, 'request', { value: request })
  }

  toJSON(): object {
    return { name: this.name, code: this.code, message: this.message }
  }
}

// Codes any runtime may report, by what they say reached the server. A code missing here makes a plain
// ErrFetchyTransport, which is not retried, such as ETIMEDOUT: a server too slow to answer is left to attemptTimeout.
const CLASS_BY_CODE = new Map<string, TransportErrorClass>(
  (
    [
      [
        ErrFetchyConnectionFailed,
        [
          ...NO_SERVER_CODES,
          'UND_ERR_CONNECT_TIMEOUT',
          'UND_ERR_PRX_CONN',
          'UND_ERR_PRX_TLS',
          'DEPTH_ZERO_SELF_SIGNED_CERT',
          'SELF_SIGNED_CERT_IN_CHAIN',
          'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
          'UNABLE_TO_GET_ISSUER_CERT',
          'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        ],
      ],
      [ErrFetchyNetwork, ['ENETDOWN', 'ENETUNREACH', 'EHOSTDOWN', 'EHOSTUNREACH']],
      [ErrFetchyConnectionLost, ['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET']],
      [ErrFetchyTimeout, ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']],
      [
        ErrFetchyInvalidResponse,
        ['UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'UND_ERR_HEADERS_OVERFLOW', 'UND_ERR_REDIRECT_MAX'],
      ],
      [ErrFetchyResponseTooLarge, ['UND_ERR_RES_EXCEEDED_MAX_SIZE']],
    ] as const
  ).flatMap(([Class, codes]) => codes.map(code => [code, Class] as const)),
)

const CLASS_BY_PREFIX: readonly (readonly [string, TransportErrorClass])[] = [
  ['CERT_', ErrFetchyConnectionFailed],
  ['ERR_TLS_', ErrFetchyConnectionFailed],
  ['ERR_SSL_', ErrFetchyConnectionFailed],
  ['UND_ERR_SOCKS5', ErrFetchyConnectionFailed],
  ['HPE_', ErrFetchyInvalidResponse],
]

function classOf(code: string | undefined): TransportErrorClass | undefined {
  if (code === undefined) {
    return undefined
  }

  return CLASS_BY_CODE.get(code) ?? CLASS_BY_PREFIX.find(([prefix]) => code.startsWith(prefix))?.[1]
}

// What a failed send rejects with: the signal's reason once the call is aborted, whatever the transport failed with, as
// not every fetch rejects with it; an ErrFetchy unchanged; anything else as the ErrFetchyTransport its code names.
export function toTransportError(error: unknown, request: FetchyRequest): unknown {
  if (request.signal?.aborted) {
    return request.signal.reason
  }

  if (error instanceof ErrFetchy) {
    return error
  }

  const Class = classOf(transportCodeOf(error)) ?? ErrFetchyTransport

  return new Class(request, error)
}

// What a failure inside the chain or a body read rejects with: by the converter, a response handler, an interceptor or
// an authenticator. The signal's reason once the call is aborted, as toTransportError gives; otherwise the network,
// connection-lost, timeout or invalid-response error its code names, or the error unchanged, as for an interceptor's
// own bug, and for a converter's failure, which the invoker wraps. A connection-failed code is left alone: a response
// already received rules it out, and one an interceptor could not open is its own.
export function toBodyReadError(error: unknown, request: FetchyRequest): unknown {
  if (request.signal?.aborted) {
    return request.signal.reason
  }

  if (error instanceof ErrFetchy) {
    return error
  }

  const Class = classOf(transportCodeOf(error))

  return Class === undefined || Class === ErrFetchyConnectionFailed ? error : new Class(request, error)
}

// Whether a failure is a network one, an ErrFetchyNetwork or a subclass: already classified, or a raw error whose code
// names one, such as one an interceptor registered after RetryInterceptor throws.
export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof ErrFetchy) {
    return error instanceof ErrFetchyNetwork
  }

  const Class = classOf(transportCodeOf(error))

  return Class !== undefined && (Class === ErrFetchyNetwork || Class.prototype instanceof ErrFetchyNetwork)
}

/**
 * Thrown when the server answers with 401 every follow-up an `Authenticator` returned for one request, 3 at most. The
 * authenticator is not asked about the last 401. The message names the request without its query string, which often
 * carries credentials.
 */
export class ErrFetchyTooManyAuthenticationAttempts extends ErrFetchy {
  constructor(request: FetchyRequest, followUps: number) {
    super(
      errMessage(
        `Cannot authenticate "${requestLabel(request)}": the server answered all ${followUps} follow-ups with 401, and fetchy sends no more`,
      )
        .solutions(
          'Return null from Authenticator.authenticate() once attempt is past the rounds the scheme needs: 2 covers the token held, then a refreshed one, and a Digest nonce gone stale',
          'Put the credentials the authenticator obtained on the request it returns',
        )
        .reference('@caffeinejs/fetchy', ErrFetchyTooManyAuthenticationAttempts)
        .build(),
      'ERR_FETCHY_TOO_MANY_AUTHENTICATION_ATTEMPTS',
    )
    this.name = 'ErrFetchyTooManyAuthenticationAttempts'
  }
}

/**
 * Thrown when fetchy refuses to send the follow-up an `Authenticator` returned: it targets another origin than the
 * call's, or its body is a stream or an iterator the first send may have read. The message names the request without
 * its query string, which often carries credentials, and the body's type, never the body.
 */
export class ErrFetchyFollowUpNotSent extends ErrFetchy {
  constructor(request: FetchyRequest, problem: 'origin')
  constructor(request: FetchyRequest, problem: 'body', body: unknown)
  constructor(request: FetchyRequest, problem: 'origin' | 'body', body?: unknown) {
    const first = `Cannot send the authentication follow-up of "${requestLabel(request)}"`
    // Names the call's own origin only: the one the authenticator built may carry anything.
    const message =
      problem === 'origin'
        ? errMessage(`${first}: it does not target "${request.origin}"`).solutions(
            'Build the follow-up with request.clone(), which keeps the origin',
          )
        : errMessage(
            `${first}: its body is a stream or an iterator (${typeName(body)}), which the first send may have read`,
          ).solutions(
            'Add the credentials with an interceptor, before the first send, so a streamed body needs no follow-up',
            'Send the body as a string, bytes or a Blob, which fetchy can send again',
          )

    super(message.reference('@caffeinejs/fetchy', ErrFetchyFollowUpNotSent).build(), 'ERR_FETCHY_FOLLOW_UP_NOT_SENT')
    this.name = 'ErrFetchyFollowUpNotSent'
  }
}

/**
 * Thrown when a `@Callback()`-decorated method is invoked without a function as its last
 * argument.
 */
export class ErrFetchyMissingCallbackArgument extends ErrFetchy {
  constructor() {
    super(
      errMessage('Cannot invoke a @Callback() method: the last call argument must be a function')
        .reference('@caffeinejs/fetchy', ErrFetchyMissingCallbackArgument)
        .build(),
      'ERR_FETCHY_MISSING_CALLBACK_ARGUMENT',
    )
    this.name = 'ErrFetchyMissingCallbackArgument'
  }
}

/**
 * Thrown when an operation is called with `undefined` or `null` for a path parameter. Nothing is
 * sent: `/users/undefined` would name a resource of its own.
 */
export class ErrFetchyMissingPathArgument extends ErrFetchy {
  constructor(method: string, path: string, key: string, value: null | undefined) {
    super(
      errMessage(`Cannot build request "${method} ${path}": the argument for "{${key}}" is ${value}`)
        .reference('@caffeinejs/fetchy', ErrFetchyMissingPathArgument)
        .build(),
      'ERR_FETCHY_MISSING_PATH_ARGUMENT',
    )
    this.name = 'ErrFetchyMissingPathArgument'
  }
}

// What a server ends up doing with a path segment of nothing, a dot or two dots, written as such or as `%2e`.
function segmentEffect(segment: string): string {
  if (segment === '') {
    return 'leaves the path segment empty, which many servers drop'
  }

  return segment.replace(/%2e/gi, '.') === '.'
    ? `makes the path segment "${segment}", which a URL parser drops`
    : `makes the path segment "${segment}", which a URL parser removes along with the segment before it`
}

/**
 * Thrown when an operation is called with a path parameter argument that would send the call to another path: one that
 * makes its segment empty, `"."` or `".."`, alone or with the text the path writes around its placeholder. Nothing is
 * sent. Encoding keeps such an argument in its segment, but a URL parser drops a `"."` segment and resolves a `".."` one
 * against the segment before it, and many servers merge the slashes around an empty one.
 */
export class ErrFetchyInvalidPathArgument extends ErrFetchy {
  /**
   * @param segment - The path segment the argument makes, as it would be sent
   */
  constructor(method: string, path: string, key: string, segment: string) {
    super(
      errMessage(`Cannot build request "${method} ${path}": the argument for "{${key}}" ${segmentEffect(segment)}`)
        .solutions(
          'Refuse an argument of "", "." or ".." before the call',
          'Send a value that can be one of these with Query(name) or in the body',
        )
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidPathArgument)
        .build(),
      'ERR_FETCHY_INVALID_PATH_ARGUMENT',
    )
    this.name = 'ErrFetchyInvalidPathArgument'
  }
}

/**
 * Thrown when a call's argument cannot be sent as the parameter it is bound to, such as a keyless `Query()` argument
 * that is not a `Map`, a `URLSearchParams` or a `QueryString`, or a path or query argument holding a lone surrogate,
 * which a URL cannot carry. Nothing is sent. The message names the parameter or the argument's type, never its value.
 */
export class ErrFetchyInvalidArgument extends ErrFetchy {
  constructor(message: string) {
    super(message, 'ERR_FETCHY_INVALID_ARGUMENT')
    this.name = 'ErrFetchyInvalidArgument'
  }
}

/**
 * Builds the {@link ErrFetchyInvalidArgument} for a keyless `Query()` argument that cannot be sent as a query, naming
 * the value's type, never the value.
 */
export function invalidQueryArgument(
  method: string,
  path: string,
  index: number,
  problem: 'type' | 'result',
  value: unknown,
): ErrFetchyInvalidArgument
export function invalidQueryArgument(
  method: string,
  path: string,
  index: number,
  problem: 'fragment' | 'unencoded',
): ErrFetchyInvalidArgument
export function invalidQueryArgument(
  method: string,
  path: string,
  index: number,
  problem: 'type' | 'result' | 'fragment' | 'unencoded',
  value?: unknown,
): ErrFetchyInvalidArgument {
  const message = queryMessage(
    `Cannot build request "${method} ${path}": the Query() argument at index ${index}`,
    problem,
    value,
  )

  return new ErrFetchyInvalidArgument(message.reference('@caffeinejs/fetchy', ErrFetchyInvalidArgument).build())
}

// How the message names a parameter.
function parameterLabel(parameter: URLParamDescriptor): string {
  switch (parameter.kind) {
    case 'path':
      return `the argument for "{${parameter.key}}"`
    case 'query':
      return `the argument for Query("${parameter.key}")`
    case 'query-map':
      return `the Query() argument at index ${parameter.index}`
    case 'query-name':
      return `the QueryName() argument at index ${parameter.index}`
  }
}

/**
 * Builds the {@link ErrFetchyInvalidArgument} for an argument holding a lone surrogate, which a URL cannot carry. It
 * names the parameter, never the value.
 */
export function malformedArgument(
  method: string,
  path: string,
  parameter: URLParamDescriptor,
): ErrFetchyInvalidArgument {
  return new ErrFetchyInvalidArgument(
    errMessage(
      `Cannot build request "${method} ${path}": ${parameterLabel(parameter)} holds a lone surrogate, which a URL cannot carry`,
    )
      .solutions(
        'Pass value.toWellFormed(), which replaces each lone surrogate with U+FFFD',
        'Cut strings at code point boundaries, such as with Array.from(value).slice(0, n).join("")',
      )
      .reference('@caffeinejs/fetchy', ErrFetchyInvalidArgument)
      .build(),
  )
}

// The first line and fix for each way a keyless Query() argument cannot be sent as a query.
function queryMessage(
  at: string,
  problem: 'type' | 'result' | 'fragment' | 'unencoded',
  value: unknown,
): ErrMessageBuilder {
  switch (problem) {
    case 'type':
      return errMessage(
        `${at} is not a Map, a URLSearchParams or an object with [kQueryString](), got ${typeName(value)}`,
      ).solutions(
        'Pass a plain object as new Map(Object.entries(value))',
        'Pass the entries as a URLSearchParams',
        'Bind a single value with Query(name)',
      )
    case 'result':
      return errMessage(
        `${at} has a [kQueryString]() that returned ${value === null ? 'null' : typeName(value)}, not a string`,
      ).solutions('Return the encoded query as a string, such as "page=1&tag=a"')
    case 'fragment':
      return errMessage(
        `${at} has a [kQueryString]() that returned a query holding "#", which would end the query and drop every parameter after it`,
      ).solutions('Encode "#" as "%23"')
    case 'unencoded':
      return errMessage(
        `${at} has a [kQueryString]() that returned a character that must be percent-encoded, such as a space, a quote, "<", ">" or a non-ASCII character`,
      ).solutions(`Percent-encode each key and value with encodeURIComponent(), then "'" as "%27"`)
  }
}

// Names what a form cannot be made of, and what to pass instead.
function formMessage(problem: 'pairs' | 'form-data' | 'value' | 'fields', value: unknown): ErrMessageBuilder {
  switch (problem) {
    case 'pairs':
      return errMessage(
        'Cannot convert to application/x-www-form-urlencoded: array body must be an array of [key, value] pairs',
      )
    case 'value':
      return errMessage(
        `Cannot convert the @Body() value to application/x-www-form-urlencoded: expected an object, an array of [key, value] pairs or an encoded string, got ${typeName(value)}`,
      ).solutions(
        'Pass the value as a field of an object: { name: value }',
        'Bind the value with Field(name) in place of Body()',
      )
    case 'fields':
      return errMessage(
        `Cannot convert the @Body() value to application/x-www-form-urlencoded: a ${typeName(value)} has no fields to encode`,
      ).solutions('Pass the values as fields of a plain object: { name: value }')
    case 'form-data':
      return errMessage(
        'Cannot convert a FormData to application/x-www-form-urlencoded: FormData is sent as multipart/form-data',
      ).solutions('Use @Multipart() instead of @FormURLEncoded() or FormRequestBodyConverter')
  }
}

/**
 * Thrown by `FormRequestBodyConverter` when given an array holding anything but `[key, value]` pairs, a `FormData` of
 * any implementation, which `@Multipart()` sends, a number, boolean, bigint, symbol or function, which is no form, or
 * an object that is not plain and has no field of its own, such as a `Date` or a `Set`. Nothing is sent. The message
 * names the value's type, never the value.
 */
export class ErrFetchyInvalidFormBody extends ErrFetchy {
  /**
   * @param value - The `@Body()` value, for the `'value'` and `'fields'` problems
   */
  constructor(problem: 'pairs' | 'form-data' | 'value' | 'fields', value?: unknown) {
    super(
      formMessage(problem, value).reference('@caffeinejs/fetchy', ErrFetchyInvalidFormBody).build(),
      'ERR_FETCHY_INVALID_FORM_BODY',
    )
    this.name = 'ErrFetchyInvalidFormBody'
  }
}

// Names a value the multipart body cannot take, by what it most likely is: a part, or the whole `@Body()` value.
function multipartMessage(value: unknown, part: string | undefined): ErrMessageBuilder {
  const tag = Object.prototype.toString.call(value).slice(8, -1)

  if (part === undefined) {
    return tag === 'FormData'
      ? errMessage(
          'Cannot convert the @Body() value to multipart/form-data: it calls itself a FormData without being one, as a stream of the form-data package does',
        ).solutions('Build the body with the global FormData')
      : errMessage(
          `Cannot convert the @Body() value to multipart/form-data: expected a FormData or a plain object, got ${typeName(value)}`,
        ).solutions('Pass a FormData, or a plain object with one property per part')
  }

  // formdata-node's File, say, is no Blob to the global FormData, or to a Blob composed of the parts.
  if ((tag === 'Blob' || tag === 'File') && !(value instanceof Blob)) {
    return errMessage(
      `Cannot add part "${part}" to the multipart body: it is a ${tag} of another implementation, which would be sent as the text "[object ${tag}]"`,
    ).solutions(
      tag === 'File'
        ? 'Copy it into a global File: new File([await part.arrayBuffer()], part.name, { type: part.type })'
        : 'Copy it into a global Blob: new Blob([await part.arrayBuffer()], { type: part.type })',
    )
  }

  return errMessage(
    `Cannot add part "${part}" to the multipart body: expected a string, number, boolean, bigint, Blob or File, got ${typeName(value)}`,
  ).solutions(...partSolutions(value))
}

/**
 * Thrown when an operation under `@Multipart()` is called with a body fetchy cannot encode: a part
 * value that is not a string, number, boolean, bigint, `Blob` or `File`, or a `@Body()` value that
 * is neither a `FormData`, of any implementation, nor a plain object. The transports fetchy ships
 * throw it too for a part of a `FormData` that is no `Blob` of the global class.
 * Nothing is sent. The message names the value's type, never the value.
 */
export class ErrFetchyInvalidMultipartBody extends ErrFetchy {
  /**
   * @param part - The part the value was given for, or `undefined` for a `@Body()` value
   */
  constructor(value: unknown, part?: string) {
    const message = multipartMessage(value, part)

    super(
      message.reference('@caffeinejs/fetchy', ErrFetchyInvalidMultipartBody).build(),
      'ERR_FETCHY_INVALID_MULTIPART_BODY',
    )
    this.name = 'ErrFetchyInvalidMultipartBody'
  }
}

/**
 * Thrown, synchronously, when an operation is called on something other than a client built by
 * `FetchyClient.create()` that serves it:
 *
 * - an instance constructed with `new` rather than `create()`;
 * - the class's own constructor, which runs before `create()` wires the client;
 * - a method operation called detached from its client, as in `const get = api.get; get()`;
 * - a method operation called with `this` bound to another object.
 */
export class ErrFetchyClientNotBuilt extends ErrFetchy {
  constructor(method: string) {
    super(
      errMessage(`Cannot call "${method}": "this" is not a client built by FetchyClient.create() that includes it`)
        .reference('@caffeinejs/fetchy', ErrFetchyClientNotBuilt)
        .build(),
      'ERR_FETCHY_CLIENT_NOT_BUILT',
    )
    this.name = 'ErrFetchyClientNotBuilt'
  }
}
