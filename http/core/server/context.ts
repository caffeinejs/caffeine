import type { ConfigSnapshot, ConfigStore } from '@caffeinejs/application/config'
import type { Logger } from '@caffeinejs/application/logger'
import type { ContextKey } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'

import { resolveAppURL } from '../../base_path.js'
import type { ContextVars, HeaderOptions, IContext, ServerContext, TrailerValue } from '../../context.js'
import type { InferBody, IRequest, UnsignedCookie } from '../../request.js'
import { Responder, type ResponderKit } from '../../response.js'
import type { CompiledConstraints } from '../constraints/derive.js'
import type { CookieSerializeOptions } from '../cookie/options.js'
import type { CookieOperation } from '../cookie/serialize.js'
import {
  kCookieFlush,
  kPendingCookies,
  requireCookies,
  type CookieFlushState,
  type CookieJar,
  type PendingCookie,
  type ServerCookies,
} from '../cookie/server_cookies.js'
import type { CookieSecret, CookieUnsignResult } from '../cookie/signer.js'
import type { CorrelationIDProvider } from '../correlation/correlation.js'
import { errorStatus, type ProblemEncoder } from '../error/encode.js'
import type { GlobalErrorHandlerOptions } from '../error/error.js'
import type { ErrorHandlerProvider } from '../error/handler.js'
import { ErrHTTPBadRequest } from '../error/http.js'
import { newProblem } from '../error/problem.js'
import type { ValidationSlot } from '../error/validation.js'
import { isThenable, type SendPayload, type ValueEntry } from '../lifecycle/lifecycle.js'
import { kNoRouteOptions, type RouteOptions } from '../routing/options.js'
import type { Route } from '../routing/route.js'
import type { AuthenticationState } from '../security/auth/authentication_state.js'
import type { Principal } from '../security/identity.js'
import type { CompiledSerializer } from '../validation/validation.js'
import {
  type ChunkBody,
  HeldStream,
  isHopByHop,
  kAbandon,
  kAnswer,
  kChunkBody,
  kClientLeft,
  kOnClientLeave,
  kResponderKit,
  kUnlinkClient,
  noop,
  onStreamError,
  REPRESENTATION_HEADERS,
  shapeAnswer,
  Unwritten,
} from './answer.js'
import { contentTooLarge, ErrRequestBodyConsumed, limitStream, refusableBody } from './body.js'
import type { BodyParserEntry } from './body_parser.js'
import { configurationError, kindOf, sendProblem } from './error.js'
import type { Pipeline } from './pipeline.js'
import type { ContextPlatform, HijackedResponse, ServerPlatform } from './platform.js'
import { Bare, parseQuery } from './query.js'
import type { RouteStore } from './server.js'
import { HEADER_NAME, type ResolvedServerSettings } from './settings.js'
import { clientAddress, forwardedAddresses } from './trust.js'

/** On `ContextRequest`: the {@link BodyDecoder} of the request's body, if any. */
export const kDecodeBody = Symbol('caffeine.http.decode-body')

/** On `ContextRequest`: the parser picked for the request's body, before it is read. */
export const kBodyParser = Symbol('caffeine.http.body-parser')

/** On `ContextRequest`: what is known of the request's multipart body. */
export const kMultipartBody = Symbol('caffeine.http.multipart-body')

/** How a request body sent with a `Content-Encoding` is decoded as the route reads it. */
export interface BodyDecoder {
  /** The decoded bytes of `encoded`, at most `limit` of them: past it, rejects with a 413. */
  bytes(encoded: Uint8Array, limit: ByteSize): Promise<Uint8Array>
  /** `encoded` decoded as it is read, only as far as the reader pulls. */
  stream(encoded: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>
}

/** On `Context`: the engine's `Set-Cookie` writer. */
export const kAppendCookies = Symbol('caffeine.http.cookies.append')

/** What every context of one server shares. */
export interface ServerShared extends Pick<
  ResolvedServerSettings,
  'application' | 'trustProxy' | 'requestIDHeader' | 'bodyLimit'
> {
  readonly correlationID: CorrelationIDProvider
  /** The slot of each request's frame that holds its context. */
  readonly contextKey: ContextKey<Context>
  readonly store: ConfigStore<unknown>
  readonly logger: Logger
  /**
   * Observes background work, and logs its failure.
   *
   * @throws ErrWaitUntilClosed when `open` is `false`, or once the server has drained or was forced to close.
   */
  readonly trackWork: (work: Promise<unknown>, reqId: string, open: boolean, host?: ServerContext['waitUntil']) => void
  readonly errors: ErrorHandlerProvider
  readonly options: Required<GlobalErrorHandlerOptions>
  readonly encodeProblem: ProblemEncoder
  /** `undefined` when the cookie feature is off. */
  readonly cookies: ServerCookies<Context> | undefined
  readonly responderKit: ResponderKit
  /** Adds the headers the routes' constraints read to `Vary`. */
  readonly constraints: Pick<CompiledConstraints, 'vary'>
}

type Params = Readonly<Record<string, string | undefined>>

function serverView(
  ctx: Context,
  trackWork: ServerShared['trackWork'],
  lifetime: 'local' | ServerContext['waitUntil'],
): ServerContext {
  const view = {
    get remoteAddress() {
      return ctx.remoteAddress
    },
  }
  if (lifetime === undefined) {
    return view
  }

  const host = lifetime === 'local' ? undefined : lifetime
  return Object.assign(view, {
    waitUntil(work: Promise<unknown>): void {
      trackWork(work, ctx.req.id, !ctx.responded && !ctx.expired, host)
    },
  })
}

// Fastify's fields a recipient needs before the body, beside those that describe the connection.
const NOT_TRAILERS = new Set([
  'content-length',
  'host',
  'cache-control',
  'max-forwards',
  'authorization',
  'set-cookie',
  'content-encoding',
  'content-type',
  'content-range',
])

// What every `ctx.vars` inherits: its two methods and nothing of `Object`. Defined by descriptor, so neither is
// enumerable and no entry can replace one.
const varsMethods = Object.create(null, {
  get: {
    value(this: Record<PropertyKey, unknown>, key: PropertyKey): unknown {
      return Object.hasOwn(this, key) ? this[key] : undefined
    },
  },
  set: {
    value(this: Record<PropertyKey, unknown>, key: PropertyKey, value: unknown): void {
      this[key] = value
    },
  },
}) as object

/**
 * The {@link IContext} the engine builds for every request, handed to a group's `onRequest` hook as both its request
 * and its reply.
 */
export class Context implements IContext<Record<never, never>, Record<never, never>>, CookieJar {
  [kPendingCookies]: Map<string, PendingCookie> | null = null;
  [kCookieFlush]: CookieFlushState = 'open'

  /** @see {@link IContext.auth} */
  auth?: AuthenticationState

  /** `null` until authentication writes it. */
  user: Principal = null as unknown as Principal

  /** The controller instance a decorated group's `onRequest` resolved. */
  routeTarget: Record<string | symbol, (...args: unknown[]) => unknown> | null = null

  readonly #shared: ServerShared
  readonly #platform: ServerPlatform<unknown, ContextPlatform, unknown>
  readonly #native: unknown
  readonly #extra: unknown
  readonly #method: string
  readonly #url: string
  readonly #path: string
  readonly #basePath: string
  readonly #params: Params
  readonly #query: string
  readonly #store: RouteStore
  /** What runs the request. */
  readonly pipeline: Pipeline
  /** Why the request is refused before it is routed. */
  readonly refusal: Error | undefined
  readonly #acceptsWork: boolean

  #req?: ContextRequest
  #server?: ServerContext
  #serverFailure?: { reason: unknown }
  #context?: ContextPlatform
  #vars?: ContextVars
  #config?: ConfigSnapshot<Record<never, never>>

  #status = 200
  readonly #headers: Record<string, string | string[]> = new Bare()
  #payload: SendPayload | HeldStream | Unwritten | undefined
  /** The Node stream the answer held before {@link payload} read it as web bytes. */
  #held: HeldStream | undefined
  #answered = false
  #responded = false
  /** The response other code answers on, once it hijacked the request. */
  #hijacked?: HijackedResponse
  #expired = false
  #connectionFields = false
  #trailers: Map<string, TrailerValue> | undefined
  /** While `onBeforeSerialization` or `onSend` hooks run: the status and headers may still be written. */
  #sending = false
  #returned = false
  /** Whether the `onSend` hook running now wrote `Content-Length`. */
  #lengthWritten = false

  #signal?: AbortController
  /** What stops the platform watching the client: set while it watches. */
  #unwatchClient?: () => void
  /** Why the client left, once it has: any value the runtime gave, `null` included. */
  #left?: { readonly reason: unknown }
  /** Why a server close cut the request, once it has. */
  #cut?: { readonly reason: unknown }
  /** What runs when the client leaves, each until it is removed. */
  #onLeave?: Array<(reason: unknown) => void>
  #unlinked = false
  /** What stops the client leaving from aborting {@link signal}. */
  #unlinkSignal?: () => void
  /** Why `ctx.signal` aborts, before it was first read: the first reason given. */
  #abortReason?: { readonly reason: unknown };

  [kChunkBody]?: ChunkBody

  constructor(
    shared: ServerShared,
    platform: ServerPlatform<unknown, ContextPlatform, unknown>,
    native: unknown,
    extra: unknown,
    method: string,
    url: string,
    path: string,
    basePath: string,
    params: Params,
    query: string,
    store: RouteStore,
    pipeline: Pipeline,
    acceptsWork: boolean,
    refusal: Error | undefined,
  ) {
    this.#shared = shared
    this.#platform = platform
    this.#native = native
    this.#extra = extra
    this.#method = method
    this.#url = url
    this.#path = path
    this.#basePath = basePath
    this.#params = params
    this.#query = query
    this.#store = store
    this.pipeline = pipeline
    this.#acceptsWork = acceptsWork
    this.refusal = refusal
  }

  get req(): ContextRequest {
    return (this.#req ??= new ContextRequest(
      this.#shared,
      this.#platform,
      this.#native,
      this.#method,
      this.#url,
      this.#path,
      this.#basePath,
      this.#params,
      this.#query,
      this.bodyLimit,
      // Only a matched route reads its body, so only a matched route's name is ever read here.
      this.#store.input?.route ?? '',
      this,
    ))
  }

  /** Whether the answer goes out without its body. */
  get isHead(): boolean {
    return this.#method === 'HEAD'
  }

  /** The limit the request's body is held to: the route's, or the server's where no route says. */
  get bodyLimit(): ByteSize {
    return this.#store.input?.limit ?? this.#shared.bodyLimit
  }

  /** @see {@link IContext.platform} */
  get platform(): ContextPlatform {
    return (this.#context ??= this.#platform.context(this.#native, this.#extra))
  }

  get server(): ServerContext {
    if (this.#serverFailure !== undefined) {
      throw this.#serverFailure.reason
    }
    if (this.#server === undefined) {
      const lifetime = this.#acceptsWork ? this.#platform.requestLifetime : undefined
      try {
        let binding: 'local' | ServerContext['waitUntil']
        if (typeof lifetime === 'function') {
          binding = lifetime(this.#extra)
          if (binding !== undefined && typeof binding !== 'function') {
            // An async resolver may already have started work. Observe its rejection before refusing the result.
            void Promise.resolve(binding).catch(() => undefined)
            throw configurationError(
              `Cannot resolve fetchWaitUntil: expected a function or undefined, received ${kindOf(binding)}`,
              'Return a bound host method or undefined',
            )
          }
        } else {
          binding = lifetime
        }
        this.#server = serverView(this, this.#shared.trackWork, binding)
      } catch (reason) {
        this.#serverFailure = { reason }
        throw reason
      }
    }
    return this.#server
  }

  get vars(): ContextVars {
    return (this.#vars ??= Object.create(varsMethods) as ContextVars)
  }

  /** The application configuration, as the snapshot current the first time this reads. */
  get config(): ConfigSnapshot<Record<never, never>> {
    return (this.#config ??= this.#shared.store.current as ConfigSnapshot<Record<never, never>>)
  }

  /** This context, for a custom pick written as `req => req.httpContext…`. */
  get httpContext(): this {
    return this
  }

  /** Whether a header that describes the connection was set. */
  get hasConnectionFields(): boolean {
    return this.#connectionFields
  }

  /** The trailers set with {@link trailer}, by lower-case name; `undefined` for none. */
  get trailers(): ReadonlyMap<string, TrailerValue> | undefined {
    return this.#trailers
  }

  /** Where the request came from, as the runtime says: `127.0.0.1` for `request()`, `undefined` when it says nothing. */
  get remoteAddress(): string | undefined {
    return this.#platform.remoteAddress(this.#native)
  }

  get statusCode(): number {
    return this.#hijacked?.statusCode ?? this.#status
  }

  /** @see {@link IContext.sent} */
  get sent(): boolean {
    return this.#answered
  }

  /** @see {@link IContext.route} */
  get route(): Route | undefined {
    return this.#store.definition
  }

  /** @see {@link IContext.options} */
  get options(): Readonly<Partial<RouteOptions>> {
    return this.#store.definition?.options ?? kNoRouteOptions
  }

  /** The route's serializer for an answer of `status` and media type `type`, when its schema declares one. */
  serializerFor(status: number, type?: string): CompiledSerializer | undefined {
    return this.#store.serializerFor(status, type)
  }

  /** The hooks a value goes through before it is written as JSON. */
  get beforeSerialization(): readonly ValueEntry<Context>[] {
    return this.#store.hooks.onBeforeSerialization
  }

  /** The value the answer is to be written from as JSON, once the `onBeforeSerialization` hooks have run over it. */
  get unwritten(): Unwritten | undefined {
    const payload = this.#payload
    return payload instanceof Unwritten ? payload : undefined
  }

  /** Writes `value` as JSON, in place of {@link unwritten}: under the status and the type the hooks left. */
  write(value: unknown): void {
    const write = this.serializerFor(this.#status, this.getHeader('content-type') ?? 'application/json')
    this.#payload = write === undefined ? JSON.stringify(value) : write(value)
  }

  /**
   * Whether the answer is a value the handler, or its `Responder`, returned, rather than one given through this
   * context.
   */
  get returned(): boolean {
    return this.#returned
  }

  /** @see {@link IContext.signal} */
  get signal(): AbortSignal {
    if (this.#signal === undefined) {
      this.#signal = new AbortController()

      if (this.#abortReason !== undefined) {
        this.#signal.abort(this.#abortReason.reason)
      } else {
        this.linkSignal()
      }
    }

    return this.#signal.signal
  }

  /** From here on, the client leaving aborts {@link signal}, once it was read, in the async context of this call. */
  linkSignal(): void {
    const controller = this.#signal
    if (controller === undefined || this.#unlinked) {
      return
    }
    this.#unlinkSignal?.()
    this.#unlinkSignal = this[kOnClientLeave](reason => controller.abort(reason))
  }

  [kClientLeft](): { readonly reason: unknown } | undefined {
    if (this.#unwatchClient === undefined) {
      // Set first: the platform calls back at once for a client already gone.
      this.#unwatchClient = ignore
      this.#unwatchClient = this.#platform.watch(this.#native, reason => this.#clientLeaves(reason))
      this.#stopWatchingIfIdle()
    }
    return this.#left
  }

  [kOnClientLeave](listener: (reason: unknown) => void): () => void {
    const over = this.#left ?? this.#cut
    if (over !== undefined) {
      listener(over.reason)
      return ignore
    }
    let tell!: (reason: unknown) => void
    const told = new Promise<unknown>(resolve => {
      tell = resolve
    })
    // Listed before the platform is asked: the watch then stays for it though the request is over.
    this.#onLeave ??= []
    this.#onLeave.push(tell)
    const gone = this[kClientLeft]()
    if (gone !== undefined) {
      listener(gone.reason)
      return ignore
    }
    // Called from here, in its caller's async context, wherever the platform tells of it from.
    void told.then(listener)
    return () => {
      const listeners = this.#onLeave
      const at = listeners?.indexOf(tell) ?? -1
      if (at !== -1) {
        listeners!.splice(at, 1)
      }
      this.#stopWatchingIfIdle()
    }
  }

  [kAbandon](reason: unknown): void {
    this.#cut = { reason }
    const listeners = this.#onLeave
    this.#onLeave = undefined
    this.#stopWatchingIfIdle()
    for (const listener of listeners ?? []) {
      listener(reason)
    }
  }

  [kUnlinkClient](): void {
    this.#unlinked = true
    this.#unlinkSignal?.()
    this.#stopWatchingIfIdle()
  }

  // Once the request is over, the platform watches only for the listeners still waiting, such as a source a timeout's
  // catch handler answered with. None left, it stops, and a later ask why the client left watches anew.
  #stopWatchingIfIdle(): void {
    if (this.#unlinked && (this.#onLeave === undefined || this.#onLeave.length === 0)) {
      const unwatch = this.#unwatchClient
      this.#unwatchClient = undefined
      unwatch?.()
    }
  }

  // Once. A platform that gives no reason leaves the one an `AbortController` aborts with.
  #clientLeaves(reason: unknown): void {
    if (this.#left !== undefined) {
      return
    }
    const left = {
      reason: reason === undefined ? new DOMException('This operation was aborted', 'AbortError') : reason,
    }
    this.#left = left
    const listeners = this.#onLeave
    this.#onLeave = undefined
    this.#stopWatchingIfIdle()
    for (const listener of listeners ?? []) {
      listener(left.reason)
    }
  }

  /** @throws ErrConfiguration for anything but an integer from 200 to 599. */
  status(code: number): this {
    if (this.#late('status')) {
      return this
    }

    if (!Number.isInteger(code) || code < 200 || code > 599) {
      throw configurationError(
        `Cannot set status "${code}": the ${this.#shared.application} sends a status from 200 to 599`,
        'Pass an HTTP status such as 200, 404 or 503',
      )
    }

    this.#status = code
    return this
  }

  header(key: string, value: string, opts?: HeaderOptions): this {
    if (this.#late('header')) {
      return this
    }

    const name = key.toLowerCase()

    if (name === 'content-length') {
      // A value appended to an older length makes two, which stand for no payload.
      this.#lengthWritten = opts?.append !== true || this.#headers[name] === undefined
    }

    // An append adds a value, and so does a cookie: it is a value of its own, never a replacement for another.
    if (opts?.append || (name === 'set-cookie' && this.#headers[name] !== undefined)) {
      return this.#append(name, value)
    }

    if (isHopByHop(name)) {
      this.#connectionFields = true
    }

    this.#headers[name] = value
    return this
  }

  headers(headers: Record<string, string>): this {
    for (const [key, value] of Object.entries(headers)) {
      this.header(key, value)
    }

    return this
  }

  hasHeader(key: string): boolean {
    return this.#headers[key.toLowerCase()] !== undefined
  }

  getHeader(key: string): string | undefined {
    const value = this.#headers[key.toLowerCase()]
    return Array.isArray(value) ? value.join(', ') : value
  }

  /** @see {@link IContext.getHeaders} */
  getHeaders(): Record<string, string | string[]> {
    const copy: Record<string, string | string[]> = Object.create(null)
    for (const name in this.#headers) {
      const value = this.#headers[name]
      copy[name] = Array.isArray(value) ? [...value] : value
    }
    return copy
  }

  removeHeader(key: string): this {
    if (this.#late('removeHeader')) {
      return this
    }

    delete this.#headers[key.toLowerCase()]
    return this
  }

  trailer(name: string, value: TrailerValue): this {
    if (this.#late('trailer')) {
      return this
    }
    const lower = name.toLowerCase()
    if (!HEADER_NAME.test(name)) {
      throw configurationError(
        `Cannot set trailer "${name}": it is not a field name`,
        "Name the trailer with letters, digits and !#$%&'*+-.^_`|~ only",
      )
    }
    if (isHopByHop(lower) || lower === 'http2-settings') {
      throw configurationError(
        `Cannot set trailer "${name}": it describes the connection, which the server writes itself`,
        `Remove the ctx.trailer("${name}", …) call`,
      )
    }
    if (NOT_TRAILERS.has(lower)) {
      throw configurationError(
        `Cannot set trailer "${name}": a recipient needs it before the body`,
        `Set it as a header with ctx.header("${name}", value)`,
      )
    }
    if (typeof value !== 'function') {
      throw configurationError(
        `Cannot set trailer "${name}": its value must be a function, not ${kindOf(value)}`,
        'Pass a function that returns the value once the body is sent, such as () => hash.digest("hex")',
      )
    }
    ;(this.#trailers ??= new Map<string, TrailerValue>()).set(lower, value)
    return this
  }

  hasTrailer(name: string): boolean {
    return this.#trailers?.has(name.toLowerCase()) === true
  }

  removeTrailer(name: string): this {
    if (this.#late('removeTrailer')) {
      return this
    }
    this.#trailers?.delete(name.toLowerCase())
    return this
  }

  /**
   * @throws ErrCookiesDisabled when the server's cookies are off.
   * @throws ErrCookieTooLate once the answer takes no more cookies.
   */
  cookie(name: string, value: string, opts?: CookieSerializeOptions): this {
    return this.#queueCookie('set', name, value, opts)
  }

  /** Throws as {@link cookie} does. */
  deleteCookie(name: string, opts?: CookieSerializeOptions): this {
    return this.#queueCookie('delete', name, '', opts)
  }

  /** The engine's cookie writer, keyed by a symbol so that no handler writes a cookie that skips its checks. */
  [kAppendCookies](lines: readonly string[]): void {
    for (const line of lines) {
      this.#append('set-cookie', line)
    }
  }

  get [kResponderKit](): ResponderKit {
    return this.#shared.responderKit
  }

  [kAnswer](body: unknown): this {
    this.#returned = true
    return this.#answerWith(body)
  }

  body(body?: unknown): this {
    return this.#send('body', body)
  }

  badRequest(body?: unknown): this {
    return this.#fail(400, 'ERR_HTTP_BAD_REQUEST', 'badRequest', body)
  }

  notFound(body?: unknown): this {
    return this.#fail(404, 'ERR_HTTP_NOT_FOUND', 'notFound', body)
  }

  unprocessableContent(body?: unknown): this {
    return this.#fail(422, 'ERR_HTTP_UNPROCESSABLE_CONTENT', 'unprocessableContent', body)
  }

  internalServerError(body?: unknown): this {
    return this.#fail(500, 'ERR_HTTP_INTERNAL_SERVER_ERROR', 'internalServerError', body)
  }

  redirect(url: string, status = 302): this {
    if (this.#alreadyAnswered()) {
      return this
    }

    this.status(status)
    this.header('location', resolveAppURL(url, this.#basePath))
    this.#payload = null
    this.#markAnswered()
    return this
  }

  /** The server's logger, for what the engine reports about this request. */
  get logger(): Logger {
    return this.#shared.logger
  }

  /** What goes out as the body, a held Node stream as web bytes; `undefined` until the request is answered. */
  get payload(): SendPayload | undefined {
    const payload = this.#payload

    if (payload instanceof Unwritten) {
      return undefined
    }
    if (payload instanceof HeldStream) {
      this.#held = payload
      const bytes = payload.bytes(this)
      this.#payload = bytes
      return bytes
    }

    return payload
  }

  /** The stream or `Blob` the answer holds, while nothing has read it. */
  get heldStream(): HeldStream | undefined {
    const payload = this.#payload
    if (payload instanceof HeldStream) {
      return payload
    }

    const held = this.#held
    return held !== undefined && held.untouched(payload) ? held : undefined
  }

  /** The response headers written so far, by lower-case name. */
  get responseHeaders(): Record<string, string | string[]> {
    return this.#headers
  }

  /** Whether the answer has been handed to the platform. */
  get responded(): boolean {
    return this.#responded
  }

  markResponded(): void {
    this.#responded = true
  }

  /** Leaves the answer to the code that writes `response`, under the status set so far. */
  hijack(response: HijackedResponse): void {
    // That code may have answered already.
    if (!response.headersSent) {
      response.statusCode = this.#status
    }
    this.#hijacked = response
    this.#answered = true
    this.#responded = true
  }

  /** Lets another answer take the place of one the platform refused. */
  takeBack(): void {
    this.#responded = false
  }

  /** Forgets every response header written so far. */
  dropHeaders(): void {
    for (const name of Object.keys(this.#headers)) {
      delete this.#headers[name]
    }
  }

  /** Answers with `body` under `status`, whatever the status of a `Response` given as `body`. */
  answerWithStatus(body: unknown, status: number): this {
    return this.#send('body', body, status)
  }

  /**
   * Whether the first pass is over, as once the timeout fired: what its hooks and handler settle with later is dropped.
   */
  get expired(): boolean {
    return this.#expired
  }

  /** Ends the first pass. */
  expire(): void {
    this.#expired = true
  }

  /** Lets the status and headers be written again, but not the body. */
  openSending(): this {
    this.#sending = true
    this.#lengthWritten = false
    return this
  }

  closeSending(): void {
    this.#sending = false
  }

  /**
   * Called after each `onSend` hook: a payload the hook replaced loses its `Content-Length`, unless the hook wrote one.
   */
  afterSendHook(replaced: boolean): void {
    if (replaced && !this.#lengthWritten) {
      delete this.#headers['content-length']
    }

    this.#lengthWritten = false
  }

  replacePayload(payload: SendPayload): void {
    this.#payload = payload
  }

  /**
   * Starts the answer to `err` in place of an earlier one, dropping the headers of its body and a status that would
   * hide the error.
   */
  startError(err: Error): void {
    this.#payload = undefined
    this.#answered = false
    this.closeSending()
    for (const name of REPRESENTATION_HEADERS) {
      if (this.#headers[name] !== undefined) {
        delete this.#headers[name]
      }
    }

    const status = this.#status
    if (status === 204 || status === 205 || (status >= 300 && status < 400)) {
      this.#status = errorStatus(err)
    }
  }

  /** Aborts {@link signal} with `reason`, now or when it is first read; the first reason stays. */
  abort(reason: unknown): void {
    if (this.#signal === undefined) {
      this.#abortReason ??= { reason }
    } else if (!this.#signal.signal.aborted) {
      this.#signal.abort(reason)
    }
  }

  #append(name: string, value: string): this {
    if (isHopByHop(name)) {
      this.#connectionFields = true
    }

    const current = this.#headers[name]

    if (current === undefined) {
      this.#headers[name] = value
    } else if (Array.isArray(current)) {
      current.push(value)
    } else {
      this.#headers[name] = [current, value]
    }

    return this
  }

  #queueCookie(op: CookieOperation, name: string, value: string, opts: CookieSerializeOptions | undefined): this {
    // Too late once handed to the platform, or once the cookies of an error's answer failed to sign with no error handler
    // left to ask: the 500 that answers then gets no cookie pass. Any other failure reopens the jar for the next error
    // handler's answer.
    const late = this.#responded || this[kCookieFlush] === 'failed'
    const secure = this.req.protocol === 'https'

    requireCookies(this.#shared.cookies, `${op} cookies`).queue(this, op, name, value, opts, { secure, late })
    return this
  }

  #markAnswered(): void {
    this.#answered = true
    this.pipeline.answered()
  }

  // A write once the request is answered cannot reach the answer: it is final at `ctx.body`, but for the hooks that run
  // over it.
  #late(method: string): boolean {
    if (!this.#answered || this.#sending) {
      return false
    }

    this.#shared.logger.warn({ reqId: this.req.id, method }, 'Cannot change the response once it is sent: ignoring')
    return true
  }

  #alreadyAnswered(): boolean {
    if (!this.#answered) {
      return false
    }

    this.#shared.logger.warn(
      { reqId: this.req.id },
      'Cannot answer a request already answered: dropping the late answer',
    )
    return true
  }

  /** Answers with an error status, and with the problem a thrown `ErrHTTP` renders to when no `body` is given. */
  #fail(statusCode: number, code: string, method: string, body?: unknown): this {
    // `#send` refuses a late answer, with the one warning.
    if (body !== undefined || this.#answered) {
      return this.#send(method, body, statusCode)
    }

    sendProblem(this.#shared, this, newProblem({ status: statusCode, code }))
    return this
  }

  /** Answers with `body`, under `statusCode` when given, which stands over a Response's own. */
  #send(method: string, body: unknown, statusCode?: number): this {
    // Refused before anything is written: a promise would go out as `{}`. The context stays unanswered, so the
    // handler can still answer with what it resolves to.
    if (isThenable(body)) {
      throw configurationError(
        `Cannot send a promise with ctx.${method}(...): it would go out as {}`,
        `Await it first: ctx.${method}(await value)`,
        ...(method === 'body' ? ['Return the promise from the handler instead: the route waits for it'] : []),
      )
    }

    // Refused before anything is written, as a promise is: `respond()` runs only for what a handler returns.
    if (body instanceof Responder) {
      throw configurationError(
        'Cannot send a Responder as a body: only one a handler returns is unwrapped',
        'Return the Responder from the handler, or from a @Catch handler to answer an error',
        'Return the value to send from respond(), not another Responder',
      )
    }

    return this.#answerWith(body, statusCode)
  }

  // `#send` past its refusals.
  #answerWith(body: unknown, statusCode?: number): this {
    if (this.#alreadyAnswered()) {
      // Not closed: it may be the stream being sent.
      onStreamError(body, noop)
      return this
    }

    // Shaped first: an answer that cannot be sent at all throws with nothing written, and the context stays unanswered.
    const payload = shapeAnswer(this, body, statusCode !== undefined, statusCode ?? this.#status)
    if (statusCode !== undefined) {
      this.status(statusCode)
    }
    this.#payload = payload
    if (payload instanceof Unwritten) {
      // Its hooks write the status and headers, and do not answer.
      this.openSending()
    }
    this.#markAnswered()
    return this
  }
}

const VALIDATORS: ReadonlySet<string> = new Set(['if-none-match', 'if-modified-since'])

/**
 * Hides `If-None-Match` and `If-Modified-Since` from `ctx.req.header(...)` until the returned function is called, so
 * the handler answers whole rather than with a 304. `ctx.req.raw` still carries them.
 *
 * @throws ErrConfiguration for a context the engine did not build.
 */
export function withholdValidators(ctx: IContext): () => void {
  if (!(ctx instanceof Context)) {
    throw configurationError(
      'Cannot withhold the request validators: the context is not one the engine built',
      'Build the application with createWebApplication() from "@caffeinejs/http"',
    )
  }

  return ctx.req.withholdValidators()
}

/**
 * Leaves the answer of `ctx` to other code, on a platform with `hijack`. Returns `false`, and changes nothing, for a
 * request that has an answer.
 */
export function tryHijack(ctx: IContext<object, object, object, object, object, unknown>): boolean {
  // A request a forced close cut has no answer, but nothing can be sent for it either.
  if (!(ctx instanceof Context) || ctx.sent || ctx.responded) {
    return false
  }

  ctx.pipeline.hijack()
  return true
}

/** Where the path of the request target `url` ends: at its first `?` or `#`, else at its end. */
export function pathEnd(url: string): number {
  const end = url.search(/[?#]/)
  return end === -1 ? url.length : end
}

/**
 * `ctx.req.path` of the request target `url`, an absolute-form one included: the part before `?` or `#`, decoded
 * but for the escapes of reserved characters and of `%`.
 *
 * @throws ErrHTTPBadRequest for a malformed escape, or an absolute-form target that names no path.
 */
export function requestPath(url: string): string {
  return decodedPath(url.slice(0, pathEnd(url)))
}

/**
 * {@link requestPath} of a target already cut at its `?` or `#`.
 *
 * @throws ErrHTTPBadRequest for a malformed escape, or an absolute-form target that names no path.
 */
export function decodedPath(target: string): string {
  let path = target

  if (path.charCodeAt(0) !== 47) {
    const absolute = pathFromAbsoluteURL(path)
    if (absolute === null) {
      throw malformedURL()
    }
    path = absolute
  }

  if (!path.includes('%')) {
    return path
  }

  try {
    // `decodeURI` keeps the escapes of reserved characters; `%25` is held back, so a `%` never decodes.
    return decodeURI(path.replaceAll('%25', '%2525'))
  } catch {
    throw malformedURL()
  }
}

function pathFromAbsoluteURL(url: string): string | null {
  const schemeEnd = url.indexOf('://')
  if (schemeEnd === -1) {
    return url
  }

  const scheme = url.slice(0, schemeEnd).toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') {
    return url
  }

  const authorityStart = schemeEnd + 3
  const pathStart = url.indexOf('/', authorityStart)
  if (pathStart === authorityStart || !URL.canParse(url)) {
    return null
  }

  return pathStart === -1 ? '/' : url.slice(pathStart)
}

// What stops watching nothing.
const ignore = (): void => undefined

function malformedURL(): Error {
  return new ErrHTTPBadRequest('Cannot match the request path: the URL is malformed')
}

/** What a request handler reads of the request the engine is serving. */
export class ContextRequest implements IRequest<
  Record<string, string>,
  Record<string, string>,
  Record<string, string>,
  unknown
> {
  readonly #shared: ServerShared
  readonly #platform: ServerPlatform<unknown, ContextPlatform, unknown>
  readonly #native: unknown
  readonly #method: string
  readonly #url: string
  readonly #path: string
  readonly #basePath: string
  readonly #params: Params
  readonly #query: string
  readonly #limit: ByteSize
  /** The route in failures, e.g. `POST /pets`. */
  readonly #route: string
  readonly #ctx: Context

  #parsedQuery?: Record<string, string | string[]>
  #headers?: Record<string, string>
  #cookies?: Record<string, string>
  #requestID?: string
  #trusted?: boolean
  #raw?: Request
  #body?: unknown
  #validatedParams?: Record<string, string>
  /** The headers validation produced, by lower-case name. */
  #validatedHeaders?: Record<string, string>
  /** The header names `withholdValidators` hides, while it does. */
  #withheld?: ReadonlySet<string>;

  /** Decodes the body as the route reads it, when set: the limit then holds both the encoded and the decoded bytes. */
  [kDecodeBody]: BodyDecoder | undefined;

  /** What reads the body once it is whole, picked by its `Content-Type`. */
  [kBodyParser]: BodyParserEntry | undefined;

  /** The multipart body's `Content-Type`, or the body once `multipartBody(ctx)` built it. */
  [kMultipartBody]: unknown

  constructor(
    shared: ServerShared,
    platform: ServerPlatform<unknown, ContextPlatform, unknown>,
    native: unknown,
    method: string,
    url: string,
    path: string,
    basePath: string,
    params: Params,
    query: string,
    limit: ByteSize,
    route: string,
    ctx: Context,
  ) {
    this.#shared = shared
    this.#platform = platform
    this.#native = native
    this.#method = method
    this.#url = url
    this.#path = path
    this.#basePath = basePath
    this.#params = params
    this.#query = query
    this.#limit = limit
    this.#route = route
    this.#ctx = ctx
  }

  /** @see {@link IRequest.raw} */
  get raw(): Request {
    return (this.#raw ??= this.#platform.request(this.#native, this.#limit, this.#ctx))
  }

  /** Whether the request declares a body. */
  hasBody(): boolean {
    return this.#platform.hasBody(this.#native)
  }

  /**
   * The bytes of the body, once they have all come, held to the route's limit.
   *
   * @throws ErrRequestBodyConsumed when something started reading the body first.
   * @throws ErrHTTPContentTooLarge when the body declares more than the limit.
   */
  bodyBytes(): Promise<Uint8Array> {
    const bytes = this.#platform.readBody(this.#native, this.#limit, this.#assertReadable())
    const decoder = this[kDecodeBody]
    return decoder === undefined ? bytes : bytes.then(encoded => decoder.bytes(encoded, this.#limit))
  }

  /**
   * The body as a stream held to the route's limit, for `@Body('stream')`.
   *
   * @throws ErrRequestBodyConsumed when something started reading the body first.
   * @throws ErrHTTPContentTooLarge when the body declares more than the limit.
   */
  bodyStream(): ReadableStream<Uint8Array> {
    this.#assertReadable()
    const raw = this.raw.body
    const body = this.#platform.requestBodyLimited === true && raw !== null ? raw : limitStream(raw, this.#limit)
    const decoder = this[kDecodeBody]
    const stream = decoder === undefined ? body : limitStream(decoder.stream(body), this.#limit)

    return this.#platform.requestBodyLimited === true
      ? stream
      : refusableBody(
          stream,
          this.#name,
          () => this.#ctx.responded,
          () => this.#platform.refuseBody?.(this.#native),
        )
  }

  /** Sets what the request reads for `slot`, in place of what it carried. */
  setSlot(slot: ValidationSlot, value: unknown): void {
    switch (slot) {
      case 'params':
        this.#validatedParams = value as Record<string, string>
        return
      case 'querystring':
        this.#parsedQuery = value as Record<string, string | string[]>
        return
      case 'headers':
        // Merged over the request's own, so a schema that drops what it does not declare cannot drop `host`; with no
        // prototype, so a name only `Object.prototype` holds is no header.
        this.#validatedHeaders = Object.assign(
          Object.create(null) as Record<string, string>,
          this.allHeaders(),
          value as Record<string, string>,
        )
        return
      case 'body':
        this.#body = value
    }
  }

  /** @see {@link IRequest.id} */
  get id(): string {
    if (this.#requestID === undefined) {
      const name = this.#shared.requestIDHeader
      const given = name === undefined ? undefined : this.#platform.header(this.#native, name)

      this.#requestID = given === undefined || given === '' ? this.#shared.correlationID.get(this.#ctx) : given
    }

    return this.#requestID
  }

  get url(): string {
    return this.#url
  }

  get path(): string {
    return this.#path
  }

  get basePath(): string {
    return this.#basePath
  }

  get method(): string {
    return this.#method
  }

  /** @see {@link IRequest.host} */
  get host(): string {
    return (
      this.#forwarded('x-forwarded-host') ?? this.#platform.header(this.#native, 'host') ?? new URL(this.raw.url).host
    )
  }

  /** @see {@link IRequest.protocol} */
  get protocol(): string {
    return this.#forwarded('x-forwarded-proto')?.toLowerCase() ?? this.#platform.protocol(this.#native)
  }

  /** @see {@link IRequest.ip} */
  get ip(): string | undefined {
    return clientAddress(this.#ctx.remoteAddress, this.wireHeader('x-forwarded-for'), this.#shared.trustProxy)
  }

  /** @see {@link IRequest.ips} */
  get ips(): string[] | undefined {
    const trust = this.#shared.trustProxy

    return trust === undefined
      ? undefined
      : forwardedAddresses(this.#ctx.remoteAddress, this.wireHeader('x-forwarded-for'), trust)
  }

  /** @see {@link IRequest.body} */
  body(): InferBody<Record<never, never>> {
    return this.#body
  }

  query(): Record<string, string>
  query(key: string): string | undefined
  query(key?: string): Record<string, string> | string | undefined {
    const query = (this.#parsedQuery ??= parseQuery(this.#query))

    // A repeated key reads back as its list: the declared type is the single-value one. Own names only:
    // what validation produced has a prototype, whose members are no parameter.
    if (key === undefined) {
      return query as Record<string, string>
    }

    return Object.hasOwn(query, key) ? (query[key] as string | undefined) : undefined
  }

  queries(key: string): string[] | undefined {
    const query = (this.#parsedQuery ??= parseQuery(this.#query))
    const value = Object.hasOwn(query, key) ? query[key] : undefined

    if (Array.isArray(value)) {
      return value
    }

    return value === undefined ? undefined : [value]
  }

  /** The field as the client sent it: never what a route schema made of it, nor withheld. */
  wireHeader(key: string): string | undefined {
    return this.#platform.header(this.#native, key)
  }

  header(): Record<string, string>
  header(key: string): string | undefined
  header(key?: string): Record<string, string> | string | undefined {
    const withheld = this.#withheld

    if (key === undefined) {
      const all = this.allHeaders()
      if (withheld === undefined) {
        return all
      }

      const shown: Record<string, string> = Object.create(null)
      for (const name in all) {
        if (!withheld.has(name)) {
          shown[name] = all[name]
        }
      }
      return shown
    }

    if (withheld?.has(key.toLowerCase())) {
      return undefined
    }

    const validated = this.#validatedHeaders
    return validated === undefined ? this.#platform.header(this.#native, key) : validated[key.toLowerCase()]
  }

  /** Hides the validators from {@link header} and {@link hasHeader} until the returned function puts them back. */
  withholdValidators(): () => void {
    this.#withheld = VALIDATORS
    return () => {
      this.#withheld = undefined
    }
  }

  /** The request's headers, as validation left them once it ran, those withheld included. */
  allHeaders(): Record<string, string> {
    return this.#validatedHeaders ?? (this.#headers ??= this.#platform.headers(this.#native))
  }

  hasHeader(key: string): boolean {
    return this.header(key) !== undefined
  }

  param(): Record<string, string>
  param(key: string): string | undefined
  param(key?: string): Record<string, string> | string | undefined {
    const params = this.#validatedParams ?? this.#params
    if (key === undefined) {
      return params as Record<string, string>
    }

    // Own names only: what validation produced has a prototype, whose members are no parameter.
    return Object.hasOwn(params, key) ? params[key] : undefined
  }

  cookie(): Record<string, string>
  cookie(name: string): string | undefined
  cookie(name?: string): Record<string, string> | string | undefined {
    const cookies = this.#parsedCookies()

    return name === undefined ? cookies : cookies[name]
  }

  signedCookie(): Promise<Record<string, UnsignedCookie>>
  signedCookie(name: string, secret?: CookieSecret): Promise<UnsignedCookie>
  async signedCookie(name?: string, secret?: CookieSecret): Promise<Record<string, UnsignedCookie> | UnsignedCookie> {
    return requireCookies(this.#shared.cookies, 'read cookies').signed(this.#parsedCookies(), name, secret)
  }

  async unsignCookie(value: string, secret?: CookieSecret): Promise<CookieUnsignResult> {
    return requireCookies(this.#shared.cookies, 'unsign a cookie').unsign(value, secret)
  }

  #parsedCookies(): Record<string, string> {
    return (this.#cookies ??= requireCookies(this.#shared.cookies, 'read cookies').parse(this.header('cookie')))
  }

  // What a failure names the request by: its method and path.
  get #name(): string {
    return `${this.#method} ${this.#basePath}${this.#path}`
  }

  // Refused before a byte is read: a body something else started reading, or one declaring more than the limit. The
  // declared length, `undefined` for none.
  #assertReadable(): number | undefined {
    if (this.#platform.bodyConsumed(this.#native)) {
      throw new ErrRequestBodyConsumed(this.#route)
    }

    const header = this.#platform.header(this.#native, 'content-length')
    const declared = header === undefined ? undefined : Number(header)
    if (declared !== undefined && declared > this.#limit) {
      this.#platform.refuseBody?.(this.#native)
      throw contentTooLarge(this.#limit)
    }
    return declared
  }

  // The last entry of a forwarding header, read only when the peer is a proxy the server trusts.
  #forwarded(name: string): string | undefined {
    const trust = this.#shared.trustProxy
    if (trust === undefined) {
      return undefined
    }

    const value = this.#platform.header(this.#native, name)
    if (value === undefined) {
      return undefined
    }

    // Judged once per request: `host` and `protocol` ask about the same peer.
    if (!(this.#trusted ??= trust(this.#platform.remoteAddress(this.#native)))) {
      return undefined
    }

    const last = value.slice(value.lastIndexOf(',') + 1).trim()
    return last === '' ? undefined : last
  }
}
