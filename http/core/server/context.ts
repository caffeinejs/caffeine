import type { ConfigSnapshot, ConfigStore } from '@caffeinejs/application/config'
import type { Logger } from '@caffeinejs/application/logger'
import type { ContextKey, ContextStorage, ExecutionContext } from '@caffeinejs/di'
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
import {
  adopt,
  asError,
  isThenable,
  type RequestWrapper,
  type SendPayload,
  type ValueEntry,
} from '../lifecycle/lifecycle.js'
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
} from './answer.js'
import { contentTooLarge, ErrRequestBodyConsumed, limitStream, refusableBody } from './body.js'
import { configurationError, kindOf, sendProblem } from './error.js'
import type { BodyDone, ContextPlatform, ServerPlatform } from './platform.js'
import { Bare, parseQuery } from './query.js'
import type { RouteStore } from './server.js'
import { HEADER_NAME, type ResolvedServerSettings } from './settings.js'

/** The request's {@link BodyDecoder}, on `ContextRequest`: what `decompression()` sets to decode a coded body. */
export const kDecodeBody = Symbol('caffeine.http.decode-body')

/** The request's multipart body, on `ContextRequest`: what `multipartBody(ctx)` built, kept for the request. */
export const kMultipartBody = Symbol('caffeine.http.multipart-body')

/** How a request body sent with a `Content-Encoding` is decoded as the route reads it. */
export interface BodyDecoder {
  /** The decoded bytes of `encoded`, at most `limit` of them: past it, rejects with a 413. */
  bytes(encoded: Uint8Array, limit: ByteSize): Promise<Uint8Array>
  /** `encoded` decoded as it is read, only as far as the reader pulls. */
  stream(encoded: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>
}

/** The engine's `Set-Cookie` writer on a context: see {@link Context}. */
export const kAppendCookies = Symbol('caffeine.http.cookies.append')

/** What every context of one server shares. Built once per server by `HTTPServer`. */
export interface ServerShared extends Pick<
  ResolvedServerSettings,
  'application' | 'trustProxy' | 'requestIDHeader' | 'bodyLimit'
> {
  readonly correlationID: CorrelationIDProvider
  readonly store: ConfigStore<unknown>
  readonly logger: Logger
  /**
   * Observes the promise immediately, and returns what observes it: it settles once the promise has, and never
   * rejects. Only an open registration counts toward shutdown.
   */
  readonly trackWork: (
    work: Promise<unknown>,
    reqId: string,
    open: boolean,
    host?: ServerContext['waitUntil'],
  ) => Promise<void>
  readonly errors: ErrorHandlerProvider
  readonly options: Required<GlobalErrorHandlerOptions>
  readonly encodeProblem: ProblemEncoder
  /** `undefined` when the cookie feature is off. */
  readonly cookies: ServerCookies<Context> | undefined
  /** `undefined` when the container has none: a request then has no scope to keep. */
  readonly storage: ContextStorage | undefined
  /** The slot of a frame that holds the context of its request. */
  readonly contextKey: ContextKey<Context>
  readonly responderKit: ResponderKit
  /** What the routes declared so far: the `Vary` entry the server runs after every `onSend` hook. */
  readonly constraints: Pick<CompiledConstraints, 'vary'>
}

type Params = Readonly<Record<string, string | undefined>>

/** The request in flight: its frame, and what keeps it in there until a task `waitUntil` registered settles. */
export interface WorkKeeper {
  /** The frame its request scope opened in, `undefined` until then and with no context storage. */
  readonly frame: ExecutionContext | undefined
  keep(observed: Promise<unknown>): void
}

function serverView(
  ctx: Context,
  trackWork: ServerShared['trackWork'],
  lifetime: 'local' | ServerContext['waitUntil'],
  keeper: WorkKeeper,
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
      // A registration refused throws here, and is never kept. Kept through what observes the task: subscribing to the
      // task again would start a lazy one twice.
      keeper.keep(
        trackWork(
          // Started in the request: a task may start as it is subscribed to.
          ctx.run(() => adopt(work)),
          ctx.req.id,
          !ctx.responded && !ctx.expired,
          host,
        ),
      )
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
 * The {@link IContext} the engine builds for every request. Also what routes compile against, and what a group's
 * `onRequest` hook is handed as both its request and its reply.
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

  /** What answers the request: it hears of a wrapper that threw once it had called `next`. */
  pipeline: { wrapperFailed(err: unknown): void } | undefined

  /** What the request runs in, as one function: the first added is the outermost. `undefined` for none. */
  #wrapper: RequestWrapper | undefined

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
  /** Keeps the request in its frame until a `waitUntil` task settles. */
  readonly #keeper: WorkKeeper
  readonly #acceptsWork: boolean

  #req?: ContextRequest
  #server?: ServerContext
  #serverFailure?: { reason: unknown }
  #context?: ContextPlatform
  #vars?: ContextVars
  #config?: ConfigSnapshot<Record<never, never>>

  #status = 200
  readonly #headers: Record<string, string | string[]> = new Bare()
  #payload: SendPayload | HeldStream | undefined
  /** The Node stream the answer held before {@link payload} read it as web bytes. */
  #held: HeldStream | undefined
  #answered = false
  #responded = false
  #scopeEnded = false
  #expired = false
  /** What answers the timeout writes through, once it fired: see {@link openAnswer}. */
  #view: this | undefined
  /** Whether a call made on {@link #view} is running. */
  #answering = false
  #onAnswered: (() => void) | undefined
  #connectionFields = false
  #trailers: Map<string, TrailerValue> | undefined
  /** While `onBeforeSerialization` or `onSend` hooks run: the status and headers may still be written. */
  #sending = false
  /** The async `onBeforeSerialization` hooks over the answer, until they have settled. */
  #serializing: Promise<void> | undefined
  #returned = false
  /** Whether the `onSend` hook running now wrote `Content-Length`: it stands for the payload that hook answers with. */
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
    keeper: WorkKeeper,
    acceptsWork = true,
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
    this.#keeper = keeper
    this.#acceptsWork = acceptsWork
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

  /** The limit the request's body is held to: the route's, or the server's where no route says. */
  get bodyLimit(): ByteSize {
    return this.#store.input?.limit ?? this.#shared.bodyLimit
  }

  /** Where the request came from. See {@link IContext.platform}. */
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
        this.#server = serverView(this, this.#shared.trackWork, binding, this.#keeper)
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

  /** Whether a header that describes the connection was set, which the engine drops before sending. */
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
    return this.#status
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

  /** Settles once the async `onBeforeSerialization` hooks over the answer have, and fails as they do; `undefined` for none. */
  get serializing(): Promise<void> | undefined {
    return this.#serializing
  }

  /**
   * Whether the answer is a value the handler, or its `Responder`, returned: nothing of it still runs, unlike one that
   * answered through this context.
   */
  get returned(): boolean {
    return this.#returned
  }

  /**
   * Runs `fn` inside the request: in what its `wrap` hooks, and the `onRequest` hooks that wrap it, returned, whatever is
   * running now. The server goes on with a request through this alone. Inside them, `fn` runs in `frame` or, when the
   * code running now is in no frame of this request, in the request's own.
   */
  run<R>(fn: () => R, frame?: ExecutionContext): R {
    const wrapper = this.#wrapper
    return wrapper === undefined ? this.#inFrame(fn, frame) : wrapper(() => this.#inFrame(fn, frame))
  }

  // The frame carries the request scope alone: with no context storage there is none, and nothing else needs one.
  #inFrame<R>(fn: () => R, frame: ExecutionContext | undefined): R {
    const own = frame ?? (this.#isInFrame() ? undefined : this.#keeper.frame)
    return own === undefined ? fn() : this.#shared.storage!.run(own, fn)
  }

  #isInFrame(): boolean {
    return this.#shared.storage?.getStore()?.get(this.#shared.contextKey) === this
  }

  /**
   * Adds `wrap` inside the wrappers the request has: {@link run} calls it from now on. Returns it, as the request calls it.
   *
   * One that throws before it calls `next` is not called again: what was to run fails with what it threw. One that throws
   * after is not either, and what `next` gave stands: {@link pipeline} hears of it.
   */
  addWrapper(wrap: RequestWrapper): RequestWrapper {
    let off = false
    const layer: RequestWrapper = <R>(next: () => R): R => {
      if (off) {
        return next()
      }

      let outcome: { readonly value: R } | { readonly thrown: unknown } | undefined
      try {
        const result = wrap(() => {
          try {
            const value = next()
            outcome = { value }
            return value
          } catch (thrown) {
            outcome = { thrown }
            throw thrown
          }
        })
        // It never called `next`: whatever answers the request in place of what it kept from running runs without it.
        if (outcome === undefined) {
          off = true
        }
        return result
      } catch (err) {
        if (outcome === undefined) {
          off = true
          throw err
        }
        if ('thrown' in outcome) {
          throw outcome.thrown
        }
        // Once: the server calls it again from inside `next`, and that call has thrown already.
        if (!off) {
          off = true
          this.pipeline?.wrapperFailed(err)
        }
        return outcome.value
      }
    }

    const outer = this.#wrapper
    this.#wrapper = outer === undefined ? layer : next => outer(() => layer(next))
    return layer
  }

  /**
   * {@link run}, for what must run whatever a wrapper throws, as what tells or lets go of something when the request ends:
   * the failure of the wrapper is logged, and `fn` runs without it.
   */
  runAnyway<R>(fn: () => R, frame?: ExecutionContext): R {
    let called = false
    try {
      return this.run(() => {
        called = true
        return fn()
      }, frame)
    } catch (err) {
      if (called) {
        throw err
      }
      logWrapperFailure(this.#shared.logger, this.req.id, err)
      return this.runAnyway(fn, frame)
    }
  }

  /**
   * {@link run}, or {@link runAnyway} when `anyway`, in the frame running now when it is one of this request: for what runs
   * after the handler, such as a read.
   */
  requestFrame(): <R>(fn: () => R, anyway?: boolean) => R {
    const frame = this.#isInFrame() ? this.#shared.storage!.getStore() : undefined
    return (fn, anyway = false) => (anyway ? this.runAnyway(fn, frame) : this.run(fn, frame))
  }

  /** See {@link IContext.signal}. Aborts when the client leaves and when the request's timeout fires. */
  get signal(): AbortSignal {
    if (this.#signal === undefined) {
      const controller = new AbortController()
      this.#signal = controller

      if (this.#abortReason !== undefined) {
        controller.abort(this.#abortReason.reason)
      } else if (!this.#unlinked) {
        // From here on, the client leaving aborts it.
        const left = this[kClientLeft]()
        if (left !== undefined) {
          controller.abort(left.reason)
        }
      }
    }

    return this.#signal.signal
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
    // Listed before the platform is asked: a client already gone calls it at once, and the watch stays for it though
    // the request is over.
    this.#onLeave ??= []
    this.#onLeave.push(listener)
    this[kClientLeft]()
    return () => {
      const listeners = this.#onLeave
      const at = listeners?.indexOf(listener) ?? -1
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
    this.runAnyway(() => {
      if (!this.#unlinked) {
        this.#signal?.abort(left.reason)
      }
      this.#stopWatchingIfIdle()
      for (const listener of listeners ?? []) {
        listener(left.reason)
      }
    })
  }

  /**
   * Sets the status.
   *
   * @throws ErrConfiguration for anything but an integer from 200 to 599.
   */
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
    // In this request, wherever it was set, and wherever the answer is sent from.
    const enter = this.requestFrame()
    ;(this.#trailers ??= new Map<string, TrailerValue>()).set(lower, payload => enter(() => value(payload)))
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
   * Sets a cookie, written as the answer goes out, ahead of every `onSend` hook.
   *
   * @throws ErrCookiesDisabled when the server's cookies are off.
   * @throws ErrCookieTooLate once the answer was handed over, or the cookies of an error's answer failed to sign and no
   * error handler is left to ask, and from the handler once the error handlers answer its timeout.
   */
  cookie(name: string, value: string, opts?: CookieSerializeOptions): this {
    return this.#queueCookie('set', name, value, opts)
  }

  /** Deletes a cookie. Throws as {@link cookie} does. */
  deleteCookie(name: string, opts?: CookieSerializeOptions): this {
    return this.#queueCookie('delete', name, '', opts)
  }

  /**
   * The engine's cookie writer: appends each line to `Set-Cookie`, whatever the answer's state. Symbol-keyed, so no
   * handler reaches a way to write a cookie that skips its checks.
   */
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
    this.run(() => this.#markAnswered())
    return this
  }

  /** The server's logger, for what the engine reports about this request. */
  get logger(): Logger {
    return this.#shared.logger
  }

  /** What goes out as the body: `undefined` until the request is answered. A held Node stream is read as web bytes. */
  get payload(): SendPayload | undefined {
    const payload = this.#payload

    if (payload instanceof HeldStream) {
      this.#held = payload
      const bytes = payload.bytes(this)
      this.#payload = bytes
      return bytes
    }

    return payload
  }

  /**
   * The Node stream the answer holds, while nothing has read it: a hook handed it as {@link payload} that left the bytes
   * alone, and kept them as the payload, has not read it.
   */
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

  /** The platform refused the answer handed to it, and nothing has gone out: another may take its place. */
  takeBack(): void {
    this.#responded = false
  }

  /** Forgets every response header written so far. */
  dropHeaders(): void {
    for (const name of Object.keys(this.#headers)) {
      delete this.#headers[name]
    }
  }

  /** Whether this request's scope is over: a request scope opened later, from work it left running, serves another. */
  get scopeEnded(): boolean {
    return this.#scopeEnded
  }

  markScopeEnded(): void {
    this.#scopeEnded = true
  }

  /** Answers with `body` under `status`, which stands over a `Response`'s own: an error's body. */
  answerWithStatus(body: unknown, status: number): this {
    return this.#send('body', body, status)
  }

  /**
   * Whether the first pass is over: the timeout fired, a forced close cut the request, its answer was taken back, or what
   * wraps it failed.
   * What its hooks and handler settle with later is dropped, and `waitUntil` is closed.
   */
  get expired(): boolean {
    return this.#expired
  }

  /** Ends the first pass. */
  expire(): void {
    this.#expired = true
  }

  /**
   * This context, as another object, for what answers the request's timeout. The handler that timed out keeps the first
   * one, and a write to that is late from now on: the object written to is what tells the two apart. They share the
   * rest, `vars` and `req` among it.
   */
  openAnswer(): this {
    const view: this = new Proxy(this, {
      get: (ctx, key) => {
        // Read on the context itself: a getter reads its private fields.
        const value: unknown = Reflect.get(ctx, key, ctx)
        if (typeof value !== 'function' || key === 'constructor') {
          return value
        }
        // What runs inside the request is not a write.
        if (key === 'run') {
          return value.bind(ctx)
        }
        return (...args: unknown[]): unknown => {
          const before = ctx.#answering
          ctx.#answering = true
          try {
            const result: unknown = Reflect.apply(value, ctx, args)
            return result === ctx ? view : result
          } finally {
            ctx.#answering = before
          }
        }
      },
      set: (ctx, key, value) => Reflect.set(ctx, key, value, ctx),
    })
    this.#view = view
    return view
  }

  // What hooks and handlers are given: the object that may still write.
  get #self(): this {
    return this.#view ?? this
  }

  /**
   * Opens the window of the `onBeforeSerialization` and the `onSend` hooks: the status and headers may be written again, a
   * body still may not.
   */
  openSending(): void {
    this.#sending = true
    this.#lengthWritten = false
  }

  closeSending(): void {
    this.#sending = false
  }

  /** Called after each `onSend` hook. The length of a payload the hook replaced goes, unless it wrote one itself. */
  afterSendHook(replaced: boolean): void {
    if (replaced && !this.#lengthWritten) {
      delete this.#headers['content-length']
    }

    this.#lengthWritten = false
  }

  /** Puts what `onSend` returned in place of the payload. */
  replacePayload(payload: SendPayload): void {
    this.#payload = payload
  }

  /**
   * Starts the answer to `err`, in place of whatever came before it. An answer already made is forgotten. What described
   * it goes too: the headers of its body, and a status that would hide the error, one that sends no body or redirects.
   * The rest of the head, `Vary` and CORS among it, stays.
   */
  startError(err: Error): void {
    this.#payload = undefined
    this.#serializing = undefined
    this.#answered = false
    this.closeSending()
    for (const name of REPRESENTATION_HEADERS) {
      delete this.#headers[name]
    }

    const status = this.#status
    if (status === 204 || status === 205 || (status >= 300 && status < 400)) {
      this.#status = errorStatus(err)
    }
  }

  /** Calls `callback` once the request is answered, at once if it already is. */
  onAnswered(callback: () => void): void {
    if (this.#answered) {
      callback()
    } else {
      this.#onAnswered = callback
    }
  }

  /** Aborts {@link signal} with `reason`, now or when it is first read. The first reason stays, `null` included. */
  abort(reason: unknown): void {
    if (this.#signal === undefined) {
      this.#abortReason ??= { reason }
    } else if (!this.#signal.signal.aborted) {
      const signal = this.#signal
      this.runAnyway(() => signal.abort(reason))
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
    // handler's answer. Too late as well for a handler that timed out: the jar is the timeout's answer's.
    const late = this.#responded || this[kCookieFlush] === 'failed' || this.#overtaken()
    const secure = this.req.protocol === 'https'

    requireCookies(this.#shared.cookies, `${op} cookies`).queue(this, op, name, value, opts, { secure, late })
    return this
  }

  #markAnswered(): void {
    this.#answered = true
    const callback = this.#onAnswered
    this.#onAnswered = undefined
    callback?.()
  }

  // Whether the timeout is being answered, and this call is not one of what answers it.
  #overtaken(): boolean {
    return this.#view !== undefined && !this.#answering
  }

  // A write once the request is answered cannot reach the answer: it is final at `ctx.body`. Nor can one of a handler
  // that timed out, even while `onSend` runs over the timeout's answer.
  #late(method: string): boolean {
    if (!this.#overtaken() && (!this.#answered || this.#sending)) {
      return false
    }

    this.#shared.logger.warn({ reqId: this.req.id, method }, 'Cannot change the response once it is sent: ignoring')
    return true
  }

  #alreadyAnswered(): boolean {
    if (!this.#answered && !this.#overtaken()) {
      return false
    }

    this.#shared.logger.warn(
      { reqId: this.req.id },
      'Cannot answer a request already answered: dropping the late answer',
    )
    return true
  }

  /**
   * Sends an error status, defaulting the body to the same problem a thrown `ErrHTTP` renders to, under the same
   * media type. A body given is sent as it stands.
   */
  #fail(statusCode: number, code: string, method: string, body?: unknown): this {
    // `#send` refuses a late answer, with the one warning.
    if (body !== undefined || this.#answered || this.#overtaken()) {
      return this.#send(method, body, statusCode)
    }

    this.run(() => sendProblem(this.#shared, this.#self, newProblem({ status: statusCode, code })))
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

    // Refused out here when it is late: only the object it was made on tells. Any other goes on inside the request, wherever
    // the call came from, such as the listener of an event another request emits.
    return this.#answered || this.#overtaken()
      ? this.#answerWith(body, statusCode)
      : this.run(() => this.#answerWith(body, statusCode))
  }

  // `#send` past its refusals.
  #answerWith(body: unknown, statusCode?: number): this {
    if (this.#alreadyAnswered()) {
      // Not closed: it may be the stream being sent.
      onStreamError(body, noop)
      return this
    }

    const status = this.#status
    const hooked = this.beforeSerialization.length > 0
    if (hooked) {
      // Answered already for the `onBeforeSerialization` hooks, which write the status and headers and do not answer.
      this.#answered = true
      this.openSending()
    }

    // Shaped first, but for the status those hooks read: an answer that cannot be sent at all throws with nothing written,
    // and the context stays unanswered for a catch handler to answer instead.
    let payload: ReturnType<typeof shapeAnswer>
    try {
      if (hooked && statusCode !== undefined) {
        this.status(statusCode)
      }
      payload = shapeAnswer(this.#self, body, statusCode !== undefined, statusCode ?? this.#status)
      if (!hooked && statusCode !== undefined) {
        this.status(statusCode)
      }
    } catch (err) {
      if (hooked) {
        this.#status = status
        this.#answered = false
        this.closeSending()
      }
      throw err
    }

    if (isThenable(payload)) {
      this.#serialize(payload)
    } else {
      this.#payload = payload
      this.closeSending()
    }
    this.#markAnswered()
    return this
  }

  // Answers with what `writing` settles with, once it has: the engine waits for it.
  #serialize(writing: PromiseLike<SendPayload>): void {
    const serializing: Promise<void> = Promise.resolve(writing).then(payload => {
      // Another answer may have taken its place.
      if (this.#serializing === serializing) {
        this.#serializing = undefined
        this.#payload = payload
        this.closeSending()
      }
    })
    // Heard here: the engine may start to wait only after it has failed.
    serializing.catch(noop)
    this.#serializing = serializing
  }
}

/** Logs that a wrapper of the request `reqId` threw where nothing is left to answer it. */
export function logWrapperFailure(logger: Logger, reqId: string, err: unknown): void {
  try {
    logger.error({ reqId, err }, 'Cannot run a request inside its wrapper: going on without it')
  } catch {
    // A logger that throws loses the line, never the rest of the request.
  }
}

const VALIDATORS: ReadonlySet<string> = new Set(['if-none-match', 'if-modified-since'])

/**
 * Hides `If-None-Match` and `If-Modified-Since` from `ctx.req.header(...)` and `hasHeader(...)` until the returned
 * function puts them back: what a cache calls on a miss it will store, so the handler answers whole rather than `304`.
 * `ctx.req.raw` and Node's own request still carry them.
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
  /** The request's context, whose signal `raw` follows. */
  readonly #ctx: Context

  #parsedQuery?: Record<string, string | string[]>
  #headers?: Record<string, string>
  #cookies?: Record<string, string>
  #requestID?: string
  #trusted?: boolean
  #raw?: Request
  #body?: unknown
  #validatedParams?: Record<string, string>
  /** The headers validation produced, by lower-case name: read in place of the platform's once set. */
  #validatedHeaders?: Record<string, string>
  /** The header names `withholdValidators` hides, while it does. */
  #withheld?: ReadonlySet<string>;

  /**
   * Decodes the body as the route reads it, when set: the limit then holds the encoded bytes and the decoded ones.
   * `raw` stays the request as received.
   */
  [kDecodeBody]: BodyDecoder | undefined;

  /** The multipart Content-Type readBody classified, then the MultipartBody multipartBody(ctx) built for it. */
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

  /**
   * The request as a web `Request`, one per request: the runtime's own, the one `request()` handed on, or, for a
   * request a socket brought to `node()`, one built from Node's request. A body the engine read whole for the route,
   * parsed or as `'buffer'`, cannot be read from `raw` again: on a socket's request the first read rejects with
   * `ErrRequestBodyConsumed`, and `bodyUsed` turns `true` only with that attempt; otherwise a body the engine read
   * already reports `bodyUsed`. The one built from Node's request has a signal that follows `ctx.signal`: it aborts
   * when the client leaves, the route's timeout fires or a forced close cuts the request.
   */
  get raw(): Request {
    return (this.#raw ??= this.#platform.request(this.#native, this.#limit, this.#ctx))
  }

  /** Whether the request declares a body. */
  hasBody(): boolean {
    return this.#platform.hasBody(this.#native)
  }

  /**
   * Reads the body whole, held to the route's limit, and calls `done` as {@link ServerPlatform.readBody} does.
   *
   * @throws ErrRequestBodyConsumed when something started reading the body first.
   * @throws ErrHTTPContentTooLarge when the body declares more than the limit.
   */
  readBodyBytes(done: BodyDone): void {
    const declared = this.#assertReadable()
    const decoder = this[kDecodeBody]

    if (decoder === undefined) {
      this.#platform.readBody(this.#native, this.#limit, declared, done)
      return
    }

    this.#platform.readBody(this.#native, this.#limit, declared, (err, bytes) => {
      if (err !== undefined) {
        done(err, undefined)
        return
      }

      decoder.bytes(bytes, this.#limit).then(
        decoded => done(undefined, decoded),
        (failure: unknown) => done(asError(failure), undefined),
      )
    })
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

  /** What the body was read as, or what validation produced for `slot`: read in place of what the request carried. */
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

  /**
   * The value of the server's `requestIDHeader` when the request carries a non-empty one, else what the application's
   * correlation ID provider gives.
   */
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

  /** `X-Forwarded-Host` from a trusted proxy, else the `Host` header, else the host of the request's URL. */
  get host(): string {
    return (
      this.#forwarded('x-forwarded-host') ?? this.#platform.header(this.#native, 'host') ?? new URL(this.raw.url).host
    )
  }

  /** `X-Forwarded-Proto` from a trusted proxy, lower-cased, else the scheme of the connection. */
  get protocol(): string {
    return this.#forwarded('x-forwarded-proto')?.toLowerCase() ?? this.#platform.protocol(this.#native)
  }

  /**
   * The body as read, as an `onBeforeValidation` hook replaced it, or as validation left it; `undefined` until one of
   * them sets it.
   */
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

  /** The request's headers as they came, or as validation left them, whatever is withheld: what validation reads. */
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

  /** Parsed once per request, on first read. */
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
