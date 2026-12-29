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

/** Base class of fetchy's errors. */
export class ErrFetchy extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrFetchy'
    this.code = code
  }
}

/** Thrown when a decorator is applied to a target it does not support, such as `@API()` on a method. */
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
 * Thrown when the declaration of an operation is not valid, such as a path placeholder with no `Param()` or a body on a
 * GET.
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
 * Thrown when the response is not ok. `body` is the error body as the response converter reads it, its text when the
 * converter cannot, or `undefined` when it is empty or unreadable.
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
 * converter threw.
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

const READ_THE_CAUSE = "Read the error's cause: it is the error the transport failed with, unchanged"

const NO_SERVER_CODES = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']

// What a transport failure class says: `Cannot <action> "<request>": <reason>`, the transport's code when it gave one, and
// the solutions.
type TransportFailure = {
  // The class that declares it, which a subclass outside fetchy keeps as its reference.
  readonly Class: TransportErrorClass
  readonly name: string
  readonly code: string
  readonly action: string
  readonly reason: string
  // Every solution, READ_THE_CAUSE included, which is the only one when this is unset.
  readonly solutions?: (transportCode: string | undefined) => readonly string[]
}

/**
 * Thrown when a request cannot be sent or its response cannot be received; a subclass says how it failed. `cause` is
 * the transport's own error, unredacted: its message may hold the whole URL or a header's value.
 */
export class ErrFetchyTransport extends ErrFetchy {
  protected static readonly failure: TransportFailure = {
    Class: ErrFetchyTransport,
    name: 'ErrFetchyTransport',
    code: 'ERR_FETCHY_TRANSPORT',
    action: 'send',
    reason: 'the transport failed',
  }

  declare readonly request: FetchyRequest
  readonly transportCode: string | undefined

  /**
   * @param cause - The error the transport failed with, kept as `cause`
   */
  constructor(request: FetchyRequest, cause: unknown) {
    const transportCode = transportCodeOf(cause)
    const failure = (new.target as typeof ErrFetchyTransport).failure
    const suffix = transportCode === undefined ? '' : ` (${transportCode})`

    super(
      errMessage(`Cannot ${failure.action} "${requestLabel(request)}": ${failure.reason}${suffix}`)
        .solutions(...(failure.solutions?.(transportCode) ?? [READ_THE_CAUSE]))
        .reference('@caffeinejs/fetchy', failure.Class)
        .build(),
      failure.code,
      { cause },
    )

    this.name = failure.name
    Object.defineProperty(this, 'request', { value: request })
    this.transportCode = transportCode
  }

  toJSON(): object {
    return { name: this.name, code: this.code, message: this.message, transportCode: this.transportCode }
  }
}

/**
 * Thrown when the request failed on the network and the server may have received it. Of its subclasses,
 * {@link ErrFetchyConnectionFailed} alone says that no connection was opened.
 */
export class ErrFetchyNetwork extends ErrFetchyTransport {
  protected static override readonly failure: TransportFailure = {
    Class: ErrFetchyNetwork,
    name: 'ErrFetchyNetwork',
    code: 'ERR_FETCHY_NETWORK',
    action: 'complete',
    reason: 'the request failed on the network',
    // The cause first: where there is no network panel, it is what says why the request failed.
    solutions: transportCode =>
      transportCode === undefined
        ? [READ_THE_CAUSE, 'Read the request in the network panel of the developer tools, which shows why it failed']
        : [READ_THE_CAUSE],
  }
}

/**
 * Thrown when no connection to the server could be opened: its name did not resolve, nothing listened, the connection
 * or its TLS handshake did not complete, or a proxy refused it. Nothing reached the server.
 */
export class ErrFetchyConnectionFailed extends ErrFetchyNetwork {
  protected static override readonly failure: TransportFailure = {
    Class: ErrFetchyConnectionFailed,
    name: 'ErrFetchyConnectionFailed',
    code: 'ERR_FETCHY_CONNECTION_FAILED',
    action: 'send',
    reason: 'no connection to the server could be opened',
    // The base URL most likely names no server when no host goes by its name or nothing listens there.
    solutions: transportCode =>
      transportCode !== undefined && NO_SERVER_CODES.includes(transportCode)
        ? ['Set FetchyBuilder.baseURL() to the scheme, host and port the server listens on', READ_THE_CAUSE]
        : [READ_THE_CAUSE],
  }
}

/**
 * Thrown when the connection closed before the response was complete. The server may have received the request, and
 * acted on it.
 */
export class ErrFetchyConnectionLost extends ErrFetchyNetwork {
  protected static override readonly failure: TransportFailure = {
    Class: ErrFetchyConnectionLost,
    name: 'ErrFetchyConnectionLost',
    code: 'ERR_FETCHY_CONNECTION_LOST',
    action: 'complete',
    reason: 'the connection closed before the response was complete',
  }
}

/**
 * Thrown when the server does not answer within the transport's own timeout. A call that `@Timeout()` or
 * `FetchyBuilder.timeout()` ends rejects with a `DOMException` named `TimeoutError` instead.
 */
export class ErrFetchyTimeout extends ErrFetchyTransport {
  protected static override readonly failure: TransportFailure = {
    Class: ErrFetchyTimeout,
    name: 'ErrFetchyTimeout',
    code: 'ERR_FETCHY_TIMEOUT',
    action: 'complete',
    reason: 'the server did not answer in time',
    solutions: () => ["Raise the transport's headers or body timeout, or answer faster on the server", READ_THE_CAUSE],
  }
}

/**
 * Thrown when the response is not valid HTTP or exceeds a limit of the transport, such as the size of its headers. The
 * server received the request.
 */
export class ErrFetchyInvalidResponse extends ErrFetchyTransport {
  protected static override readonly failure: TransportFailure = {
    Class: ErrFetchyInvalidResponse,
    name: 'ErrFetchyInvalidResponse',
    code: 'ERR_FETCHY_INVALID_RESPONSE',
    action: 'read the response to',
    reason: 'it is not valid HTTP or exceeds a limit',
  }
}

/**
 * Thrown when a response body is larger than the transport allows: `FetchTransportOptions.maxResponseSize`, or the
 * `maxResponseSize` of the dispatcher a transport sends through. The server received the request.
 */
export class ErrFetchyResponseTooLarge extends ErrFetchyInvalidResponse {
  protected static override readonly failure: TransportFailure = {
    Class: ErrFetchyResponseTooLarge,
    name: 'ErrFetchyResponseTooLarge',
    code: 'ERR_FETCHY_RESPONSE_TOO_LARGE',
    action: 'read the response to',
    reason: 'its body is larger than maxResponseSize',
    solutions: () => ["Raise the transport's maxResponseSize, such as 10 * MiB", READ_THE_CAUSE],
  }
}

/**
 * Thrown when the request cannot be built as given, such as with an invalid URL, method or header. Nothing is sent, and
 * `cause` is the platform's error, whose message may hold the header's value.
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
// connection-lost, timeout or invalid-response error its code names, or what `otherwise` makes of it: the error
// unchanged, as for an interceptor's own bug, unless given. A connection-failed code is left alone: a response
// already received rules it out, and one an interceptor could not open is its own.
export function toBodyReadError(
  error: unknown,
  request: FetchyRequest,
  otherwise: () => unknown = () => error,
): unknown {
  if (request.signal?.aborted) {
    return request.signal.reason
  }

  if (error instanceof ErrFetchy) {
    return error
  }

  const Class = classOf(transportCodeOf(error))

  return Class === undefined || Class === ErrFetchyConnectionFailed ? otherwise() : new Class(request, error)
}

// Whether a failure is a network one, an ErrFetchyNetwork or a subclass: already classified, or a raw error whose code
// names one, such as one an interceptor registered after RetryInterceptor throws.
export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof ErrFetchy) {
    return error instanceof ErrFetchyNetwork
  }

  const Class = classOf(transportCodeOf(error))

  return Class === ErrFetchyNetwork || Class?.prototype instanceof ErrFetchyNetwork
}

/** Thrown when the server answers every follow-up of an `Authenticator` with 401, 3 at most. */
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
 * Thrown when the follow-up an `Authenticator` returned targets another origin, or its body is a stream or an iterator.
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

/** Thrown when an operation is called with `undefined` or `null` for a path parameter. Nothing is sent. */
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
 * Thrown when a path argument would make its segment empty, `.` or `..`, which sends the call to another path. Nothing
 * is sent.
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
 * Thrown when an argument cannot be sent as the parameter it is bound to, such as an invalid `Date` in the query.
 * Nothing is sent.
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
 * Builds the {@link ErrFetchyInvalidArgument} for an argument holding a lone surrogate, naming the parameter, never the
 * value.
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

/**
 * Builds the {@link ErrFetchyInvalidArgument} for a query argument holding an invalid `Date`, naming the parameter,
 * never the value.
 */
export function invalidDateArgument(
  method: string,
  path: string,
  parameter: URLParamDescriptor,
): ErrFetchyInvalidArgument {
  return new ErrFetchyInvalidArgument(
    errMessage(`Cannot build request "${method} ${path}": ${parameterLabel(parameter)} holds an invalid Date`)
      .solutions(
        'Pass a valid Date, or its ISO 8601 text',
        'Check the Date before the call, such as with Number.isNaN(date.getTime())',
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
 * Thrown when a `Body()` argument cannot be sent as a form, such as a number, a `Date` or a `FormData`. Nothing is
 * sent.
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
 * Thrown when a multipart body holds a part that cannot be encoded, or its `Body()` argument is neither a `FormData`
 * nor a plain object. Nothing is sent.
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
 * Thrown when an operation is called on an object that `Fetchy.create()` did not build, such as one made with `new`, or
 * on a method detached from its client.
 */
export class ErrFetchyClientNotBuilt extends ErrFetchy {
  constructor(method: string) {
    super(
      errMessage(`Cannot call "${method}": "this" is not a client built by Fetchy.create() that includes it`)
        .reference('@caffeinejs/fetchy', ErrFetchyClientNotBuilt)
        .build(),
      'ERR_FETCHY_CLIENT_NOT_BUILT',
    )
    this.name = 'ErrFetchyClientNotBuilt'
  }
}
