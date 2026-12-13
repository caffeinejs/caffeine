import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2'

import type { ByteSize } from '@caffeinejs/std/bytes'

import type { ServerContext } from '../../context.js'
import type { SendPayload } from '../lifecycle/lifecycle.js'
import type { FetchContextPlatform } from './fetch.js'

/** What `ctx.platform` is for a request a socket brought to `node()`: Node's request and response. */
export interface NodeContextPlatform {
  readonly name: 'node'
  readonly incoming: IncomingMessage | Http2ServerRequest
  readonly outgoing: ServerResponse | Http2ServerResponse
}

/** What `ctx.platform` is: narrow on `name` to reach a runtime's own members. */
export type ContextPlatform = FetchContextPlatform | NodeContextPlatform

/** The trailer fields of an answer: their names, known before the body, and their values, computed after it. */
export interface ResponseTrailers {
  /** Lower-case, as the `Trailer` field announces them. */
  readonly names: readonly string[]
  /** Computes the values once the whole body has been written; never rejects. A name it leaves out is not sent. */
  values(): Promise<Readonly<Record<string, string>>>
}

/** The status and headers of an answer, lower-case names. */
export interface ResponseHead {
  readonly status: number
  readonly headers: Readonly<Record<string, string | readonly string[]>>
  /** The answer's trailers. A platform that cannot send them for this request leaves the head as it is and calls nothing. */
  readonly trailers?: ResponseTrailers
}

/** What the engine hands `respond`: how to say the answer has left, and how to cut it while it streams. */
export interface SendHooks {
  /**
   * The answer is over: called once, at once for a whole body, when a streamed one ends. `whole` is `false` when the
   * platform can tell it did not all leave: the client left, the server cut it, or its source failed. Safe to pass
   * detached.
   */
  readonly sent: (whole: boolean) => void
  /** Registers how to cut a streamed answer still being sent, for a forced close. */
  cancelWith(cancel: (reason: Error) => void): void
  /** The caller holds the streamed answer: the server's close no longer waits for it. */
  handedOver?(): void
}

/** What {@link ServerPlatform.readBody} calls once: with the whole body, or with why it could not be read. */
export type BodyDone = (...result: [err: Error, bytes: undefined] | [err: undefined, bytes: Uint8Array]) => void

/**
 * How the engine reads one request of a runtime and answers it. `N` is what the runtime hands per request, `P` is
 * `ctx.platform`, `R` is what its entry returns.
 */
export interface ServerPlatform<N, P extends ContextPlatform, R> {
  readonly name: P['name']
  /** Local work drains with this engine. A host resolver supplies the binding for this invocation. */
  readonly requestLifetime?: 'local' | ((extra: unknown) => ServerContext['waitUntil'])
  method(native: N): string
  /** Path and query as sent, before the base path is taken off. */
  target(native: N): string
  /** `http` or `https`. */
  protocol(native: N): string
  /** A request header by name, in any case. */
  header(native: N, name: string): string | undefined
  /** Every request header, by lower-case name. */
  headers(native: N): Record<string, string>
  /**
   * `ctx.req.raw`, built once per request. Where the platform builds it, its body is held to `limit`, reading it
   * fails once {@link readBody} has read the body, and its signal follows `ctx.signal`, read only then; the fetch
   * platform hands over the runtime's own, and `request()` the one its caller built, which only their runtime holds.
   */
  request(native: N, limit: ByteSize, ctx: { readonly signal: AbortSignal }): Request
  /**
   * Set where the body of {@link request} already fails with a 413 past the limit it is given: `ctx.req.bodyStream()`
   * then reads it as it is.
   */
  readonly requestBodyLimited?: true
  /**
   * Whether the request says it carries a body, as its runtime tells: one a request with no `Content-Type` and no
   * body to tell of is read as having none.
   */
  hasBody(native: N): boolean
  /** Whether something other than the route started reading the body, or set it to be decoded as text. */
  bodyConsumed(native: N): boolean
  /**
   * The whole body, counted to at most `limit` bytes. Called once the engine has checked {@link bodyConsumed} and the
   * declared `Content-Length`, which it passes as `declared`: `undefined` when the request declares none, `NaN` when
   * it is not a number. Fails with `ErrHTTPContentTooLarge` past the limit, `ErrHTTPBadRequest` for a body cut short
   * or other than its `Content-Length`.
   *
   * Calls `done` once, after `readBody` has returned and in the async context it was called in, such as an
   * `AsyncLocalStorage` store: the request goes on inside that call, so the platform is through with the body by then.
   * `done` never throws. A read that cannot start throws instead.
   */
  readBody(native: N, limit: ByteSize, declared: number | undefined, done: BodyDone): void
  /**
   * Holds what is left of the request's body to `limit` once the answer has gone: called as the answer is handed over,
   * on a platform that reads and drops that rest so its connection can serve the next request.
   */
  holdBodyTo?(native: N, limit: ByteSize): void
  /**
   * Closes the connection once the answer has gone, whatever its status: called when the engine refuses the body as
   * larger than its limit before reading a byte of it, and, on a platform that hands over the runtime's own body, when
   * the route's read of it is cancelled or refused, as past its limit or on a malformed coding. A platform that keeps no
   * connections leaves it out.
   */
  refuseBody?(native: N): void
  /**
   * Asks for the connection to close once the answer has gone, where the platform can close it then: called as a
   * request arrives, for every one that does once the server has begun closing. A platform that keeps no connections
   * leaves it out.
   */
  closeConnection?(native: N): void
  /**
   * Calls `onLeave` once when the client leaves, at once if it already has, with the runtime's reason where it gives
   * one. Returns what stops watching.
   */
  watch(native: N, onLeave: (reason?: unknown) => void): () => void
  remoteAddress(native: N): string | undefined
  /** `extra` is what the runtime handed its entry after the request. */
  context(native: N, extra: unknown): P
  /**
   * Sends the answer; a list-valued header goes out as one field line per value. Calls `hooks.sent` once it is over,
   * and, for a stream, registers with `hooks.cancelWith` how to cut it: a reader of its body then fails with the reason.
   * A `Blob` is the one a handler returned, which no `onSend` hook read.
   */
  respond(native: N, head: ResponseHead, payload: SendPayload | Blob, hooks: SendHooks): R
  /**
   * Sends an answer whose body is the Node stream a handler returned, piped as it is, as {@link respond} sends a web
   * stream. Absent on a platform that cannot: the engine then hands `respond` the stream as web bytes.
   */
  respondStream?(native: N, head: ResponseHead, stream: object, hooks: SendHooks): R
}

/**
 * A platform that sends its answers itself, as Node's does: serving a request returns nothing to it, and a failure that
 * comes once the request has to wait is told to {@link failed}.
 */
export interface ReportingPlatform<N, P extends ContextPlatform> extends ServerPlatform<N, P, void> {
  /**
   * The request failed and no answer of it went out whole: `err` is an `ErrHTTPServiceUnavailable` when a forced close
   * cut it. Called at most once per request, possibly before the engine returns from serving it, and never for a request
   * whose serving throws. Must not throw.
   */
  failed(native: N, err: unknown): void
}
