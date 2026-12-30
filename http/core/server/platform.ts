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

/** The response of a hijacked request, as far as the engine reads it: other code answers on it. */
export type HijackedResponse = Pick<ServerResponse, 'statusCode' | 'headersSent'>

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
   * Call it once, when the answer is over. `whole` is `false` when not all of it left, and `failure` is what its source
   * failed with, unless {@link ServerPlatform.watch} tells it.
   */
  readonly sent: (whole: boolean, failure?: unknown) => void
  /** Registers how to cut a streamed answer still being sent, for a forced close. */
  cancelWith(cancel: (reason: Error) => void): void
  /** The caller holds the streamed answer: the server's close no longer waits for it. */
  handedOver?(): void
}

/**
 * How the engine reads one request of a runtime and answers it. `N` is what the runtime hands per request, `P` is
 * `ctx.platform`, `R` is what its entry returns.
 */
export interface ServerPlatform<N, P extends ContextPlatform, R> {
  readonly name: P['name']
  /**
   * What backs `ctx.server.waitUntil`: `'local'` for this server alone, or a function that returns the host's own.
   * Unset, there is none.
   */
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
   * What `ctx.req.raw` returns, asked for once per request. A `Request` the platform builds holds its body to `limit`,
   * refuses it once {@link readBody} has read it, and follows `ctx.signal`.
   */
  request(native: N, limit: ByteSize, ctx: { readonly signal: AbortSignal }): Request
  /**
   * Set where the body of {@link request} already fails with a 413 past the limit it is given: `ctx.req.bodyStream()`
   * then reads it as it is.
   */
  readonly requestBodyLimited?: true
  /** Whether the request says it carries a body. */
  hasBody(native: N): boolean
  /** Whether something other than the route started reading the body, or set it to be decoded as text. */
  bodyConsumed(native: N): boolean
  /**
   * Reads the whole body. Reject with `ErrHTTPContentTooLarge` past `limit` and `ErrHTTPBadRequest` for a body cut
   * short.
   *
   * @param declared - The `Content-Length` the request declares, `NaN` when it is not a number.
   */
  readBody(native: N, limit: ByteSize, declared: number | undefined): Promise<Uint8Array>
  /**
   * Holds what is left of the request's body to `limit` once the answer has gone. Leave it out on a platform that does
   * not read that rest.
   */
  holdBodyTo?(native: N, limit: ByteSize): void
  /**
   * Closes the connection once the answer has gone, because the request's body was refused. Leave it out on a platform
   * that keeps no connections.
   */
  refuseBody?(native: N): void
  /**
   * Asks for the connection to close once the answer has gone, because the server is closing. Leave it out on a
   * platform that keeps no connections.
   */
  closeConnection?(native: N): void
  /**
   * Calls `onLeave` once when the client leaves, at once if it already has, with the reason where there is one. Returns
   * what stops watching.
   */
  watch(native: N, onLeave: (reason?: unknown) => void): () => void
  remoteAddress(native: N): string | undefined
  /** `extra` is what the runtime handed its entry after the request. */
  context(native: N, extra: unknown): P
  /**
   * Sends the answer and calls `hooks.sent` once it is over; for a stream, register with `hooks.cancelWith` how to cut
   * it. When the runtime refuses the head, throw with nothing of it left on `native`.
   */
  respond(native: N, head: ResponseHead, payload: SendPayload | Blob, hooks: SendHooks): R
  /**
   * Sends the Node stream a handler returned, piped as it is, under the contract of {@link respond}. Leave it out on a
   * platform that cannot: `respond` is then handed web bytes.
   */
  respondStream?(native: N, head: ResponseHead, stream: object, hooks: SendHooks): R
  /**
   * Lets other code answer on the response of `native`, which is returned, and calls `hooks.sent` once that has closed.
   * Leave it out on a platform that has no such response.
   */
  hijack?(native: N, hooks: SendHooks): HijackedResponse
}
