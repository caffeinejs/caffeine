import type { EventEmitter } from 'node:events'
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import {
  constants as http2Constants,
  Http2ServerResponse,
  type Http2ServerRequest,
  type ServerHttp2Stream,
} from 'node:http2'
import { Socket } from 'node:net'
import { finished, pipeline, Readable, Writable } from 'node:stream'
import { pipeline as pipelineTo } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { TLSSocket } from 'node:tls'

import type { Logger } from '@caffeinejs/application/logger'
import {
  ErrHTTPBadRequest,
  ErrHTTPServiceUnavailable,
  ErrRequestBodyConsumed,
  ErrRequestBodyDiscarded,
  type NodeContextPlatform,
} from '@caffeinejs/http'
import {
  contentTooLarge,
  declaredOver,
  type HTTPServer,
  isThenable,
  type ResponseHead,
  type ResponseTrailers,
  type SendHooks,
  type ServerPlatform,
} from '@caffeinejs/http/platform'
import { KiB, MiB, type ByteSize } from '@caffeinejs/std/bytes'
import { Second, type Duration } from '@caffeinejs/std/duration'

/** The response of one request a Node server received, over HTTP/1.1 or HTTP/2. */
export type NodeResponse = NodeContextPlatform['outgoing']

/** The Node adapter's platform: what serves each request a Node server received. */
export interface NodePlatform extends ServerPlatform<NodeExchange, NodeContextPlatform, void> {
  /** The sockets of this server's connections closing after a refused body ({@link linger}): they serve no request after it. */
  readonly lingering: WeakSet<Socket>
  /** The responses of requests that expect a 100 Continue: their 100 goes out when the body is first read. */
  readonly continuing: WeakSet<NodeResponse>
}

/** What the platform keeps for a request that declares a body: the keep-alive it closed, and how far the body was read. */
interface BodyState {
  /** Set where the platform closed the connection until the body is read: what to restore. */
  readonly keepAlive?: boolean
  /** The server's {@link NodePlatform.lingering}, set with {@link keepAlive}. */
  readonly lingering?: WeakSet<Socket>
  /** The limit the body is held to, told as the answer goes out: what is left of it is dropped up to it. */
  limit?: ByteSize
  /** The body was read whole, by the engine or through `ctx.req.raw`: nothing of it is left to hold or drop. */
  read?: true
  /** Why the route's read failed part-way: what `ctx.req.raw` refuses its body with, rather than serve what is left. */
  failure?: Error
  /** Whether that read stopped short of the end: refused, over its limit, or cancelled. */
  stopped?: boolean
  /**
   * Starts the route's read if the route took `ctx.req.raw`'s body and the read has not started, so Node leaves the
   * body to it; whether the route now holds the body. An answer calls it before Node would drop a body it sees unread.
   */
  hold?: () => boolean
  /**
   * Fails the route's read and drops what is left of the body, held to its limit: called once the answer has gone.
   * Whether the route's read had started: one that had not is left alone.
   */
  discard?: () => boolean
  /**
   * Reads and drops what is left of a body whose read was cancelled, telling `dropped` the size of each chunk: how a
   * connection closed after its answer reads on ({@link linger}). Unset, the request itself is resumed.
   */
  drain?: (dropped: (bytes: number) => void) => void
  /** An HTTP/2 stream read on after its answer ({@link stop}): a later stop leaves it to that read. */
  readingOn?: boolean
  /**
   * Set while the client holds its body back for a 100 Continue, which the first read of the body sends: sends it now,
   * or drops it with `false`, once.
   */
  awaitsContinue?: (send: boolean) => void
}

/** One request a Node server received: its response, and what the platform keeps while its body is read. */
interface NodeExchange {
  readonly res: NodeResponse
  /** Set for a request that declares a body, or an HTTP/2 stream whose HEADERS frame did not end it. */
  body: BodyState | undefined
}

/** How long a connection closed under a client still sending is read on for before it is closed ({@link linger}). */
const LINGER_TIME: Duration = 5 * Second
/**
 * How much it reads on, and drops, before it is closed, however small the route's limit: what a client can still have
 * in flight does not shrink with it.
 */
const LINGER_BYTES: ByteSize = 64 * MiB
/** The largest write a streamed answer makes: a larger chunk goes out in pieces of this size. */
const WRITE_SIZE: ByteSize = 64 * KiB

/**
 * The Node platform of one server: `logger` hears of a streamed answer whose source failed, and a write of a streamed
 * answer that has not gone `sendTimeout` after it started cuts the answer.
 */
export function createNodePlatform(logger: Logger, sendTimeout: Duration): NodePlatform {
  const platform: NodePlatform = {
    name: 'node',
    lingering: new WeakSet(),
    continuing: new WeakSet(),
    requestLifetime: 'local',
    method: x => x.res.req.method!,
    target: x => x.res.req.url!,
    protocol: x => (socketField(x.res, 'encrypted') === true ? 'https' : 'http'),
    header: (x, name) => headerOf(x.res, name),
    headers: x =>
      x.res instanceof Http2ServerResponse
        ? http2Headers(x.res.req.headers)
        : (x.res.req.headers as Record<string, string>),
    request: (x, limit, ctx) => requestOf(x, platform.protocol(x), ctx.signal, limit),
    requestBodyLimited: true,
    hasBody: x => declaresBody(x.res.req),
    bodyConsumed: x => consumed(x.res.req) || decoded(x.res.req),
    readBody,
    refuseBody: stop,
    holdBodyTo: (x, limit) => {
      if (x.body !== undefined) {
        x.body.limit = limit
      }
    },
    watch: (x, onLeave) => watchClient(x.res, onLeave),
    remoteAddress: x => socketField(x.res, 'remoteAddress'),
    context: x => ({ name: 'node', incoming: x.res.req, outgoing: x.res }),
    respond: (x, head, payload, hooks) => {
      const res = x.res
      // Read before the head is written: `end()` is taken from a response whose client has left, too.
      const gone = clientGone(res)
      keepWhileRead(x)
      const trailers = trailersOf(res, head)
      if (trailers !== undefined) {
        writeHead(res, head.status, trailerHead(res, head, trailers))
        sendTrailing(
          res,
          payload instanceof ReadableStream
            ? Readable.fromWeb(payload as WebReadableStream<Uint8Array>)
            : Readable.from(payload === null || payload === undefined ? [] : [payload]),
          trailers,
          hooks,
          logger,
          sendTimeout,
        )
        return
      }
      writeHead(res, head.status, head.headers as OutgoingHttpHeaders)

      if (payload instanceof ReadableStream) {
        // Through a Node stream, not the web stream itself: `pipeline` reads what a `drain` event carries as a
        // failure when it pumps a web stream, and an in-process response hands `drain` the size it wants.
        pipeTo(res, Readable.fromWeb(payload as WebReadableStream<Uint8Array>), hooks, logger, sendTimeout)
      } else {
        end(res, payload ?? undefined)
        // A body already whole needs nothing of its request once Node holds it, as on the fetch platform: released at
        // once, so a slow reader keeps none of its request alive.
        hooks.sent(!gone)
      }
    },
    respondStream: (x, head, stream, hooks) => {
      keepWhileRead(x)
      const trailers = trailersOf(x.res, head)
      if (trailers !== undefined) {
        writeHead(x.res, head.status, trailerHead(x.res, head, trailers))
        sendTrailing(x.res, stream as NodeJS.ReadableStream, trailers, hooks, logger, sendTimeout)
        return
      }
      writeHead(x.res, head.status, head.headers as OutgoingHttpHeaders)
      pipeTo(x.res, stream as NodeJS.ReadableStream, hooks, logger, sendTimeout)
    },
  }

  return platform
}

/** Logs a send that failed for another reason than the client leaving. */
function reportFailure(res: NodeResponse, logger: Logger): (err: Error | null | undefined) => void {
  return err => {
    // A response closed early is the client leaving, a reset HTTP/2 stream included: nothing failed here.
    if (err !== null && err !== undefined && (err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      // The platform never sees the request ID, so the method and URL stand in for it.
      logger.error({ err, method: res.req.method, url: res.req.url }, 'Cannot send the streamed answer')
    }
  }
}

/**
 * Pipes a streamed answer to `res`, logging a failure that is not the client leaving. A write the client takes none of
 * for `sendTimeout` cuts it ({@link writeClock}).
 */
function pipeTo(
  res: NodeResponse,
  source: NodeJS.ReadableStream,
  hooks: SendHooks,
  logger: Logger,
  sendTimeout: Duration,
): void {
  const failed = reportFailure(res, logger)

  // `pipeline` throws on a response already destroyed: the source is dropped and the answer ends cut.
  if (destroyed(res)) {
    source.once('error', failed)
    ;(source as { destroy?: () => void }).destroy?.()
    hooks.sent(false)
    return
  }

  hooks.cancelWith(() => destroy(res))

  pipeline(source, whileConnected(res, writeClock(res, sendTimeout), true), err => {
    failed(err)
    if (err !== null && err !== undefined) {
      failWith(res, err)
    }
  })

  // A stream may still read from the scope until it ends.
  onceClose(res, () => hooks.sent(!cutShort(res)))
}

/**
 * The trailers `head` asks for, when the answer can carry them: over HTTP/1.1, whose chunks carry them, or HTTP/2,
 * whose stream Node ends with the HEADERS frame of a 205.
 */
function trailersOf(res: NodeResponse, head: ResponseHead): ResponseTrailers | undefined {
  if (head.trailers === undefined) {
    return undefined
  }
  const { httpVersionMajor: major, httpVersionMinor: minor } = res.req
  const carried = major > 1 ? head.status !== 205 : minor >= 1
  return carried ? head.trailers : undefined
}

/** `head`'s headers with the `Trailer` field, and no length, the response's own included. */
function trailerHead(res: NodeResponse, head: ResponseHead, trailers: ResponseTrailers): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...(head.headers as OutgoingHttpHeaders), trailer: trailers.names.join(', ') }
  delete headers['content-length']
  res.removeHeader('content-length')
  return headers
}

/**
 * Writes the body, then the trailers, then ends the response: the trailers are computed once the last chunk has been
 * written to it. The answer has left when the response finishes; one that closes first was cut. A write the client
 * takes none of for `sendTimeout`, the end included, cuts it ({@link writeClock}).
 */
function sendTrailing(
  res: NodeResponse,
  source: NodeJS.ReadableStream,
  trailers: ResponseTrailers,
  hooks: SendHooks,
  logger: Logger,
  sendTimeout: Duration,
): void {
  const failed = reportFailure(res, logger)
  if (destroyed(res)) {
    source.once('error', failed)
    ;(source as { destroy?: () => void }).destroy?.()
    hooks.sent(false)
    return
  }
  hooks.cancelWith(() => destroy(res))

  let settled = false
  let ended = false
  const sent = (whole: boolean): void => {
    if (!settled) {
      settled = true
      hooks.sent(whole)
    }
  }
  // Node reports an HTTP/2 stream the client cancelled as finished: the answer left only once it was ended here.
  answerOf(res).once('finish', () => sent(ended))
  onceClose(res, () => sent(!cutShort(res)))

  const clock = writeClock(res, sendTimeout)
  pipelineTo(source, whileConnected(res, clock, false))
    .catch((err: Error) => {
      failWith(res, err)
      throw err
    })
    .then(() => trailers.values())
    .then(values => {
      // A response the client left takes nothing more.
      if (!destroyed(res)) {
        res.addTrailers(values)
        ended = true
        endTimed(res, clock, () => undefined)
      }
    })
    .catch((err: Error) => {
      failed(err)
      destroy(res)
    })
}

/** Times the writes to one response that have not gone yet. */
interface WriteClock {
  /** A write was handed to the response. */
  begin(): void
  /** The oldest write not gone yet has gone. */
  done(): void
}

/**
 * Times the writes to `res` that have not gone yet, oldest first: the oldest, once it has waited `sendTimeout` from the
 * moment it became the oldest, cuts `res`, as a client that left cuts it. An HTTP/1 response queued behind another on
 * its connection waits for its turn: its writes are timed from the moment it owns the socket.
 */
function writeClock(res: NodeResponse, sendTimeout: Duration): WriteClock {
  const limit = Math.ceil(sendTimeout)
  let pending = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const queued = (): boolean => !(res instanceof Http2ServerResponse) && res.socket === null
  const arm = (): void => {
    if (!queued()) {
      timer = setTimeout(() => cut(res), limit)
    }
  }
  if (queued()) {
    ;(res as EventEmitter).once('socket', () => {
      if (pending > 0) {
        arm()
      }
    })
  }
  onceClose(res, () => clearTimeout(timer))
  return {
    begin: () => {
      pending++
      if (pending === 1) {
        arm()
      }
    },
    done: () => {
      pending--
      clearTimeout(timer)
      if (pending > 0) {
        arm()
      }
    },
  }
}

/**
 * Passes a streamed answer on to `res` while its connection stands. Node's response takes writes after its socket is
 * gone, until the socket's close event runs: a source that always has a chunk ready would be read and dropped without
 * end, and that event, the whole event loop with it, would never run. The pipe fails as a client that left fails it,
 * and the source is cancelled; it fails the same way once `res` closes before it has finished.
 *
 * A chunk over {@link WRITE_SIZE} is written in pieces of that size, each timed by `clock`. A piece that would leave
 * more than {@link WRITE_SIZE} waiting in `res` is written once what waits has gone. Ends `res` once the pipe ends if
 * `ends` is set.
 */
function whileConnected(res: NodeResponse, clock: WriteClock, ends: boolean): Writable {
  let outstanding = 0
  let whenIdle: (() => void) | undefined
  const gone = (): void => {
    outstanding--
    clock.done()
    if (outstanding === 0 && whenIdle !== undefined) {
      const resume = whenIdle
      whenIdle = undefined
      resume()
    }
  }
  // An HTTP/2 stream is destroyed with its session: only an HTTP/1 socket goes before its response knows.
  const http1 = res instanceof Http2ServerResponse ? undefined : res
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (http1?.socket?.destroyed === true) {
        callback(leftEarly())
        return
      }
      let at = 0
      const more = (): void => {
        while (at < chunk.length) {
          const size = Math.min(WRITE_SIZE, chunk.length - at)
          if (outstanding > 0 && res.writableLength + size > WRITE_SIZE) {
            whenIdle = more
            return
          }
          const piece = size === chunk.length ? chunk : chunk.subarray(at, at + size)
          at += size
          outstanding++
          clock.begin()
          write(res, piece, gone)
        }
        callback()
      }
      more()
    },
    final(callback) {
      if (ends) {
        endTimed(res, clock, () => callback())
      } else {
        callback()
      }
    },
  })
  onceClose(res, () => {
    if (!sink.writableFinished) {
      sink.destroy(leftEarly())
    }
  })
  return sink
}

/** Ends `res`, timing its end by `clock`, and calls `gone` once the answer has left. */
function endTimed(res: NodeResponse, clock: WriteClock, gone: () => void): void {
  clock.begin()
  answerOf(res).once('finish', () => {
    clock.done()
    gone()
  })
  end(res)
}

/** Destroys `res` with the failure of the pipe that fed it, as the pipe destroys its own end. */
function failWith(res: NodeResponse, err: Error): void {
  if (res instanceof Http2ServerResponse) {
    res.destroy(err)
  } else {
    res.destroy(err)
  }
}

/** The failure of a pipe whose client left. */
function leftEarly(): Error {
  return Object.assign(new Error('The client left before the answer was sent'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
}

// Cuts a streamed answer whose client takes none of it. An HTTP/2 stream is destroyed with a failure, so `cutShort`
// sees it cut though its end was written: its socket reports the stream's failure.
function cut(res: NodeResponse): void {
  if (res instanceof Http2ServerResponse) {
    res.stream.destroy(leftEarly())
  } else {
    res.destroy()
  }
}

/**
 * Serves one Node request on `engine`. A failure that escapes the engine, which logged it, is answered 500 while the
 * head has not gone out; otherwise, and for a request a forced close cut, the response is destroyed.
 */
export function serveNode(engine: HTTPServer, platform: NodePlatform, res: NodeResponse): void {
  let answer: void | Promise<void>
  const h2 = res instanceof Http2ServerResponse

  // A connection closing after a refused body processes no request that follows on it (RFC 9112 §9.6). While the answer
  // in flight is still going out, it is left to close as it already does once that answer has gone ({@link linger},
  // {@link stop}): destroyed now, it would cut the answer. Once the answer has gone whole, it is closed now, rather than
  // read on for a request it will not answer.
  if (!h2 && res.req.socket instanceof Socket && platform.lingering.has(res.req.socket)) {
    if (res.req.socket.writableFinished) {
      res.req.socket.destroy()
    }
    return
  }

  // A body nobody reads to its end would stay on a kept-alive connection: closed until the body has been read whole, or
  // until an answer the engine sends drops what is left ({@link keepWhileRead}). A failure no answer follows leaves it
  // closed.
  // HTTP/2 sends a body without declaring a length: a stream its HEADERS frame did not end carries one.
  const exchange: NodeExchange = { res, body: undefined }
  if (h2) {
    if (!res.stream.endAfterHeaders) {
      exchange.body = {}
    }
  } else if (declaresBody(res.req)) {
    exchange.body = { keepAlive: res.shouldKeepAlive, lingering: platform.lingering }
    res.shouldKeepAlive = false
  }

  // A client that expects 100 Continue holds its body back until the server asks for it (RFC 9110 §10.1.1). One with
  // no body to send is never asked.
  if (platform.continuing.delete(res) && exchange.body !== undefined) {
    armContinue(res, exchange.body)
  }

  try {
    answer = engine.serve(platform, exchange, undefined)
  } catch {
    fail(res)
    return
  }

  if (isThenable(answer)) {
    // A forced close fails what it cuts with a 503 error: the response is destroyed, as its socket is, not answered.
    answer.then(undefined, (err: unknown) => {
      if (err instanceof ErrHTTPServiceUnavailable) {
        destroy(res)
      } else {
        fail(res)
      }
    })
  }
}

// Sending failed before the head went out, such as `writeHead` refusing a header value with a CR or LF: answered 500.
// Once the head is out, the response can only be cut.
function fail(res: NodeResponse): void {
  if (res.headersSent) {
    destroy(res)
    return
  }

  try {
    writeHead(res, 500, { 'content-length': '0' })
    end(res)
  } catch {
    destroy(res)
  }
}

function headerOf(res: NodeResponse, name: string): string | undefined {
  const headers = res.req.headers as Record<string, string | string[] | undefined>
  const lower = name.toLowerCase()

  // HTTP/2's pseudo-headers are no header of the request (RFC 9113 §8.3).
  if (lower.startsWith(':')) {
    return undefined
  }

  // An HTTP/2 request names its authority in `:authority`, which wins over a `host` field (RFC 9113 §8.3.1).
  const value = lower === 'host' ? (headers[':authority'] ?? headers.host) : headers[lower]

  return Array.isArray(value) ? value.join(', ') : value
}

/** An HTTP/2 request's fields: no pseudo-header, and `host` from `:authority`, as {@link headerOf} reads them. */
function http2Headers(incoming: Record<string, string | string[] | undefined>): Record<string, string> {
  const all: Record<string, string> = Object.create(null)
  for (const name in incoming) {
    if (!name.startsWith(':')) {
      all[name] = incoming[name] as string
    }
  }

  const authority = incoming[':authority']
  if (authority !== undefined) {
    all.host = authority as string
  }

  return all
}

/**
 * The request as a web `Request`. Its URL names the host the request did, on the connection's scheme, and keeps the
 * target as a path whatever it holds. Its body reads nothing until it is read.
 */
function requestOf(x: NodeExchange, protocol: string, signal: AbortSignal, limit: ByteSize): Request {
  const res = x.res
  const incoming = res.req
  const target = incoming.url ?? '/'

  // Concatenated, not resolved: a target such as "//evil.example/x" stays a path.
  const url = new URL(`${protocol}://localhost/${target.startsWith('/') ? target.slice(1) : target}`)
  const authority = headerOf(res, 'host')
  if (authority !== undefined) {
    // A value that is not a host leaves `localhost`.
    url.host = authority
  }

  const method = incoming.method!
  const init: RequestInit & { duplex?: 'half' } = { method, signal }

  if (method !== 'GET' && method !== 'HEAD') {
    init.body = lazyBody(x, limit)
    init.duplex = 'half'
  }

  // The fields go straight into the request's own headers: built apart, they would be copied into them.
  const request = new Request(url, init)
  const headers = request.headers
  // `:authority` names the host, over any `host` field, as the URL does.
  const named = (incoming.headers as Record<string, unknown>)[':authority'] !== undefined
  if (named && authority !== undefined) {
    try {
      headers.append('host', authority)
    } catch {
      // A value `Headers` refuses is left out, as any other field's is.
    }
  }

  const raw = incoming.rawHeaders
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!

    // HTTP/2's pseudo-headers are no header of the request.
    if (name.startsWith(':') || (named && name.toLowerCase() === 'host')) {
      continue
    }

    try {
      headers.append(name, raw[i + 1]!)
    } catch {
      // A value `Headers` refuses is left out rather than failing every read of `raw`.
    }
  }

  return request
}

/**
 * The request body as a web stream that reads from `incoming` only once it is read, so building the `Request` takes no
 * byte from it. Once {@link readBody} has read the body, reading it fails with `ErrRequestBodyConsumed`. It fails with
 * a 413 when the body declares or brings more than `limit` bytes; what is left of `incoming` is read and dropped as its
 * connection closes after the answer ({@link stop}, {@link linger}).
 */
function lazyBody(x: NodeExchange, limit: ByteSize): ReadableStream<Uint8Array> {
  const res = x.res
  const incoming = res.req
  let reader: BodyReader | undefined
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let received = 0
  // Whether the stream still takes chunks: not once it is closed, failed, cancelled or its rest discarded.
  let taking = true
  let cancelled = false
  let inFlight: void | Promise<void>
  // The body is over: read whole, refused, or its read cancelled.
  let over = false
  // What reports the answer gone, after which a held body's rest is discarded ({@link keepWhileRead}).
  const answer = answerOf(res)
  const take = (): BodyReader => readerOf(incoming as Readable)

  // A read stopped short holds the request through its reader: what is left is read through it and dropped as the
  // HTTP/1.1 connection closes ({@link linger}) or the HTTP/2 stream reads on ({@link stop}). Whether it is.
  const drainLater = (): boolean => {
    const state = x.body
    const held = reader
    if (held === undefined || state === undefined || !(lingers(res) || res instanceof Http2ServerResponse)) {
      return false
    }
    state.drain = dropped => {
      void (async () => {
        try {
          for (let next = await held.read(); next.done !== true; next = await held.read()) {
            dropped(chunkBytes(next.value, incoming).byteLength)
          }
        } catch {
          // The connection went: there is nothing left to read.
        }
      })()
    }
    return true
  }

  // Moves one chunk from `incoming` into the stream, or drops it once the stream takes none: at once when a chunk
  // waits, once it comes otherwise. Once the answer has gone, a chunk waiting lands after the discard that follows,
  // as one still to come does: a read started then fails rather than serve the rest.
  const step = (): void | Promise<void> => {
    const next = reader!.read()
    return isThenable(next) || answer.writableFinished ? Promise.resolve(next).then(settle) : settle(next)
  }

  const settle = ({ done, value }: ChunkResult): void => {
    if (cancelled) {
      over = true
      return
    }

    if (done) {
      // Read whole: nothing is left to hold or drop as the answer goes.
      if (x.body !== undefined) {
        x.body.read = true
      }
      restoreKeepAlive(x)
      if (taking) {
        taking = false
        controller.close()
      }
      over = true
      return
    }

    const bytes = chunkBytes(value, incoming)
    received += bytes.byteLength
    if (received > limit) {
      drainLater()
      stop(x)
      if (taking) {
        taking = false
        controller.error(contentTooLarge(limit))
      }
      over = true
      return
    }

    if (taking) {
      controller.enqueue(bytes)
    }
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      start: c => {
        controller = c
      },
      pull() {
        if (reader === undefined) {
          const state = x.body
          // A body the route failed to read, or something else read: what is left is not the body.
          if (state?.failure !== undefined) {
            taking = false
            controller.error(state.failure)
            return
          }
          if (consumed(incoming) || decoded(incoming)) {
            taking = false
            controller.error(new ErrRequestBodyConsumed(requestName(incoming)))
            return
          }

          if (declaredOver(headerOf(res, 'content-length'), limit)) {
            taking = false
            stop(x)
            controller.error(contentTooLarge(limit))
            return
          }
          reader = take()
        }

        // A chunk already waiting is enqueued here; a read still to come is handed back, not awaited.
        inFlight = step()
        return inFlight
      },
      cancel: reason => {
        taking = false
        cancelled = true
        const draining = drainLater()
        stop(x)
        // Cancelling the reader would destroy the request, and the connection would stop reading what the client still
        // sends.
        return draining ? undefined : reader?.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )

  const state = x.body
  if (state !== undefined) {
    state.hold = () => {
      // A read already started holds the body, whether or not its reader's lock is still taken.
      if (reader !== undefined) {
        return taking
      }
      if (!stream.locked) {
        return false
      }
      if (!consumed(incoming) && !decoded(incoming) && !declaredOver(headerOf(res, 'content-length'), limit)) {
        reader = take()
        // A request Node sees being read is left to its reader: unread, Node would discard it as the answer finishes.
        ;(incoming as Readable).read(0)
      }
      return reader !== undefined && taking
    }
    state.discard = () => {
      if (reader === undefined || !taking) {
        return false
      }

      taking = false
      controller.error(new ErrRequestBodyDiscarded(requestName(incoming)))
      // An HTTP/2 stream reads on through the reader, as a stopped read does: one reader, bounded in bytes and time.
      if (res instanceof Http2ServerResponse) {
        drainLater()
        stop(x)
        return true
      }
      void (async () => {
        try {
          // A read the route started lands first, and is dropped with the rest.
          await inFlight
          while (!over) {
            await step()
          }
        } catch {
          // The client left: its connection goes with it.
        }
      })()
      return true
    }
  }
  return stream
}

type ChunkResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array | string>['read']>>

/**
 * What {@link lazyBody} reads a request through: one chunk at a time, at once when one waits; `cancel` destroys the
 * request.
 */
interface BodyReader {
  read(): ChunkResult | Promise<ChunkResult>
  cancel(reason?: unknown): Promise<void>
}

const BODY_DONE: ChunkResult = { done: true, value: undefined }

/** Text waiting in {@link readerOf}, with the size of the bytes it was decoded from. */
interface QueuedText {
  readonly text: string
  readonly size: number
}

/**
 * Reads `incoming` one chunk at a time, as a reader of `Readable.toWeb(incoming)` does, handing over a chunk or the end
 * already waiting at once rather than in a promise, and without the copy it makes of each chunk that is its buffer
 * whole: such a chunk is handed on as a `Uint8Array` over the bytes Node read. A chunk that is part of a larger buffer,
 * as an HTTP/2 stream's are, is copied: that buffer can hold another request's bytes.
 * Text, once something set an encoding, is handed on as it is. The request is paused from here on, as Node sees a body
 * being read, and flows while fewer than its high-water mark of bytes wait to be read. A request that fails or closes
 * before its end fails the reads, dropping what was waiting; one closed without an error fails them with an
 * `AbortError`, as `Readable.toWeb` does.
 */
function readerOf(incoming: Readable): BodyReader {
  // The chunks waiting, as they came: bytes carry their size, text the size of the bytes it was decoded from.
  const queue: Array<Uint8Array | QueuedText> = []
  const highWaterMark = incoming.readableHighWaterMark
  let queued = 0
  let waiting: PromiseWithResolvers<ChunkResult> | undefined
  let ended = false
  let failure: unknown
  let cancelled = false

  // Every failure reaches the reads through `finished`: one the stream emits again after it would otherwise throw.
  incoming.on('error', () => undefined)
  const cleanup = finished(incoming, err => {
    cleanup()
    if (cancelled) {
      return
    }
    const pending = waiting
    waiting = undefined
    if (err === undefined || err === null) {
      ended = true
      pending?.resolve(BODY_DONE)
      return
    }
    failure = (err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE' ? aborted(err) : err
    queue.length = 0
    pending?.reject(failure)
  })

  const onData = (chunk: Buffer | string): void => {
    // As `Uint8Array`, so that `slice()` copies.
    const value =
      typeof chunk === 'string'
        ? chunk
        : chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
          ? new Uint8Array(chunk.buffer, 0, chunk.byteLength)
          : new Uint8Array(chunk)
    const pending = waiting
    if (pending !== undefined) {
      waiting = undefined
      pending.resolve({ done: false, value })
      return
    }
    if (typeof value === 'string') {
      const size = chunkBytes(value, incoming).byteLength
      queue.push({ text: value, size })
      queued += size
    } else {
      queue.push(value)
      queued += value.byteLength
    }
    if (queued >= highWaterMark) {
      incoming.pause()
    }
  }
  incoming.pause()
  incoming.on('data', onData)

  return {
    read: () => {
      if (failure !== undefined) {
        return Promise.reject(failure)
      }
      const next = queue.shift()
      if (next !== undefined) {
        const bytes = next instanceof Uint8Array
        queued -= bytes ? next.byteLength : next.size
        if (queued < highWaterMark && !ended && incoming.isPaused()) {
          incoming.resume()
        }
        return { done: false, value: bytes ? next : next.text }
      }
      if (ended || cancelled) {
        return BODY_DONE
      }
      waiting = Promise.withResolvers<ChunkResult>()
      if (incoming.isPaused()) {
        incoming.resume()
      }
      return waiting.promise
    },
    cancel: reason => {
      cancelled = true
      queue.length = 0
      waiting?.resolve(BODY_DONE)
      waiting = undefined
      // Node still hands over what it buffered once the stream is destroyed: nothing of it is taken.
      incoming.off('data', onData)
      // As `Readable.toWeb` does: the reason goes to `destroy` as it is.
      incoming.destroy(reason as Error | undefined)
      return Promise.resolve()
    },
  }
}

/** What `Readable.toWeb` fails a read with when its stream closed before its end without an error. */
function aborted(cause: Error): Error {
  return Object.assign(new Error('The operation was aborted', { cause }), { name: 'AbortError', code: 'ABORT_ERR' })
}

/** Reads the body whole: counted as it arrives, and held to the `Content-Length` the engine read, `declared`. */
function readBody(x: NodeExchange, limit: ByteSize, declared: number | undefined): Promise<Uint8Array> {
  const res = x.res
  const incoming = res.req

  // The client left before its body arrived: no event will come.
  if (incoming.destroyed) {
    return Promise.reject(new ErrHTTPBadRequest('The request body was cut short'))
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let received = 0
    const answer = answerOf(res)

    // Kept for `ctx.req.raw`, which must not serve the rest of a body as if it were whole.
    const fail = (err: Error): void => {
      ;(x.body ??= {}).failure = err
      reject(err)
    }

    const settle = (): void => {
      incoming.off('data', onData)
      incoming.off('end', onEnd)
      incoming.off('error', onCut)
      incoming.off('close', onCut)
      answer.off('finish', onAnswered)
    }

    const onData = (chunk: Buffer | string): void => {
      const bytes = chunkBytes(chunk, incoming)
      received += bytes.byteLength

      if (received > limit) {
        settle()
        incoming.pause()
        stop(x)
        fail(contentTooLarge(limit))
        return
      }

      chunks.push(bytes)
    }

    const onEnd = (): void => {
      settle()

      if (declared !== undefined && !Number.isNaN(declared) && declared !== received) {
        fail(new ErrHTTPBadRequest('The request body does not match its Content-Length'))
        return
      }

      // Nothing keeps the bytes: a later read of `ctx.req.raw` finds the request read, and is refused.
      if (x.body !== undefined) {
        x.body.read = true
        restoreKeepAlive(x)
      }
      // Joined in a buffer of its own: `Buffer.concat` takes a short body from Node's shared pool, whose buffer holds
      // other bytes of the process. Every byte of it is written: `received` counts the chunks' bytes.
      const body = Buffer.allocUnsafeSlow(received)
      let offset = 0
      for (const chunk of chunks) {
        body.set(chunk, offset)
        offset += chunk.byteLength
      }
      resolve(body)
    }

    const onCut = (): void => {
      settle()
      fail(new ErrHTTPBadRequest('The request body was cut short'))
    }

    // Answered before the body was whole, as a timeout answers: what is left goes with the connection, not into memory.
    // An HTTP/2 stream reads on what the client still sends, and is reset with NO_ERROR only past its limits
    // ({@link stop}).
    const onAnswered = (): void => {
      settle()
      if (res instanceof Http2ServerResponse) {
        stop(x)
      }
      fail(new ErrRequestBodyDiscarded(requestName(incoming)))
    }

    incoming.on('data', onData)
    incoming.on('end', onEnd)
    incoming.on('error', onCut)
    incoming.on('close', onCut)
    answer.once('finish', onAnswered)
  })
}

// What an error names a request by: its method and path, the query left out.
function requestName(incoming: IncomingMessage | Http2ServerRequest): string {
  const path = incoming.url ?? '/'
  const query = path.indexOf('?')
  return `${incoming.method ?? 'GET'} ${query === -1 ? path : path.slice(0, query)}`
}

/** Whether a request declares a body: a `Transfer-Encoding`, or a `Content-Length` other than `0`. */
function declaresBody(incoming: IncomingMessage | Http2ServerRequest): boolean {
  const { 'transfer-encoding': encoding, 'content-length': length } = incoming.headers
  return encoding !== undefined || (length !== undefined && length !== '0')
}

/** Whether something read, or started reading, the body: even one chunk, then `pause()`. A client gone is not one. */
function consumed(incoming: IncomingMessage | Http2ServerRequest): boolean {
  return incoming.readableDidRead || incoming.readableFlowing !== null || incoming.readableEnded
}

/** Whether something set an encoding on the request: its reads then hand over text, not the bytes the client sent. */
function decoded(incoming: IncomingMessage | Http2ServerRequest): boolean {
  return incoming.readableEncoding !== null
}

/**
 * Keeps the connection of an answer that goes out while the route holds the body, as a route refusing a token before
 * the upload has arrived does: closing under a client still sending would reset the connection before it read the
 * answer. Once the answer has gone, the route's read fails with {@link ErrRequestBodyDiscarded} and what is left of the
 * body is read and dropped, held to the route's limit, as Node drops a body nobody read; {@link stop} closes the
 * connection if the body goes over that limit or the route cancels its read. A body nothing touched is dropped the
 * same way, held to the request's limit. A body the server refused, as declaring or bringing more than its limit or
 * as a read the route cancelled, closes the connection after the answer without a reset ({@link linger}), whether
 * the refusal came before the answer or after its head went out; so does one anything else is reading. The stream of
 * an HTTP/2 answer is kept the same way, and reads on where the connection would close ({@link stop}).
 */
function keepWhileRead(x: NodeExchange): void {
  const res = x.res
  const state = x.body
  // A body the client still holds back was never asked for, unless the route takes it for its answer now: refused.
  // Taken, its 100 goes out before the answer's head: an HTTP/2 stream starts the answer's read only on a later tick.
  if (state?.awaitsContinue !== undefined) {
    const settle = state.awaitsContinue
    if (state.hold?.() === true) {
      settle(true)
    } else {
      stop(x)
    }
  }
  // A refused body closes the connection after the answer, without a reset under a client still sending.
  if (state?.stopped === true) {
    linger(x)
    return
  }
  if (state === undefined || state.read === true || state.failure !== undefined) {
    return
  }

  // A route that took the body reads it from here on: Node, seeing it read, leaves it to the route.
  if (state.hold?.() === true) {
    restoreKeepAlive(x)
    answerOf(res).once('finish', () => state.discard?.())
    return
  }

  // A body something else is reading, as the engine is when a timeout answers, closes the connection after the
  // answer, without a reset under a client still sending.
  if (consumed(res.req)) {
    linger(x)
    return
  }

  // A body nothing touched is dropped once the answer has gone, as Node drops it, held to the request's limit.
  const limit = state.limit
  if (limit === undefined) {
    return
  }

  // Seen being read, Node leaves the body to the platform: one Node drops itself is dropped whole, past any limit.
  ;(res.req as Readable).read(0)
  restoreKeepAlive(x)
  answerOf(res).once('finish', () => {
    // A read the route started while the answer streamed is failed as one that took the body is; a read of
    // `ctx.req.raw` that starts later fails the same way.
    if (state.discard?.() !== true) {
      state.failure ??= new ErrRequestBodyDiscarded(requestName(res.req))
      // An HTTP/2 stream has no connection timeout to end a client that never ends: it reads on, bounded ({@link stop}).
      if (res instanceof Http2ServerResponse) {
        stop(x)
      } else {
        dropUnread(x, limit)
      }
    }
  })
}

/** Reads what is left of a body nothing read and drops it: past `limit`, the connection closes ({@link stop}). */
function dropUnread(x: NodeExchange, limit: ByteSize): void {
  const incoming = x.res.req as Readable
  let received = 0
  const onData = (chunk: Uint8Array | string): void => {
    received += chunkBytes(chunk, incoming).byteLength
    if (received > limit) {
      incoming.off('data', onData)
      stop(x)
    }
  }
  incoming.on('data', onData)
  incoming.resume()
}

/**
 * The route's read stopped short of the end. Before the answer, the answer closes the connection, lingering over
 * HTTP/1.1 ({@link linger}), as it does after the head of an answer that closes it. After the head of an answer that
 * kept the connection, the connection closes once the answer has left, reading on what the client still sends
 * ({@link readOn}). An HTTP/2 stream reads on what the client still sends once the answer has left, as
 * {@link dropRest} does, and is reset with `NO_ERROR` after END_STREAM (RFC 9113 §8.1) only past its limits.
 */
function stop(x: NodeExchange): void {
  const res = x.res
  const state = x.body
  // What the platform reads from here on is the client's to send unasked: never a reason for a 100.
  state?.awaitsContinue?.(false)
  if (state !== undefined) {
    state.stopped = true
  }

  if (res instanceof Http2ServerResponse) {
    // Read on once: a later stop leaves it to the first. A stream with no body state ended with its headers.
    if (state === undefined || state.readingOn === true) {
      return
    }
    state.readingOn = true
    if (state.drain === undefined) {
      // Seen being read, Node leaves the stream to the platform: one it saw unread it would reset after the answer.
      ;(res.req as Readable).read(0)
    }
    const readOnStream = (): void => {
      if (!res.req.complete) {
        dropRest(x, () => resetStream(res), res.stream)
      }
    }
    // The stream's own `finish`, once the answer has left: the response's fires only as the stream closes.
    if (res.stream.writableFinished) {
      readOnStream()
    } else {
      res.stream.once('finish', readOnStream)
    }
    return
  }

  if (!res.headersSent) {
    return
  }
  // A head that closes the connection: Node closes it as the answer finishes, and it lingers then.
  if (!res.shouldKeepAlive) {
    linger(x)
    return
  }

  // The request's socket, taken while the request still holds it: Node detaches it once the answer finishes. A request
  // served in process has no connection to close.
  const socket = res.req.socket
  if (!(socket instanceof Socket)) {
    return
  }

  // A head that kept the connection: it closes once the answer has gone, read on while the client still sends. A body
  // already whole leaves nothing unread, so closing it at once resets nothing. One already closing that way is left to it.
  const lingering = state?.lingering
  if (lingering?.has(socket) === true) {
    return
  }
  lingering?.add(socket)
  const close = (): void => {
    if (res.req.complete) {
      socket.destroy()
    } else {
      readOn(x, socket)
    }
  }
  if (res.writableFinished) {
    close()
  } else {
    res.once('finish', close)
  }
}

/**
 * Sends the 100 Continue of `res` on the first read of its body, by any reader: the engine, `ctx.req.raw`, or Node's
 * own request. On HTTP/2 the request reads by resuming its stream, so the stream is where every reader pulls.
 */
function armContinue(res: NodeResponse, state: BodyState): void {
  const source = (res instanceof Http2ServerResponse ? res.stream : res.req) as Readable
  // The source's own `read`, as a custom request class may set one, is put back as it was, as `linger` restores
  // `destroySoon`; without one, `Readable.prototype.read` is read again.
  const own = Object.getOwnPropertyDescriptor(source, 'read')
  const settle = (send: boolean): void => {
    if (state.awaitsContinue !== settle) {
      return
    }
    state.awaitsContinue = undefined
    if (own === undefined) {
      Reflect.deleteProperty(source, 'read')
    } else {
      Object.defineProperty(source, 'read', own)
    }
    if (send && !res.headersSent) {
      res.writeContinue()
    }
  }
  state.awaitsContinue = settle
  // Defined, not assigned: an own `read` may be read-only.
  Object.defineProperty(source, 'read', {
    configurable: true,
    writable: true,
    value: (size?: number) => {
      settle(true)
      return source.read(size)
    },
  })
}

/**
 * Resets `res`'s stream with `NO_ERROR`, past the limits of reading on: its answer, END_STREAM included, has long gone
 * (RFC 9113 §8.1).
 */
function resetStream(res: Http2ServerResponse): void {
  res.stream.close(http2Constants.NGHTTP2_NO_ERROR)
  // What the client sent and nobody reads would keep the stream, and its session, open.
  res.stream.destroy()
}

/** Whether the connection of `res` lingers as it closes: HTTP/1.1 on a socket of its own, not served in process. */
function lingers(res: NodeResponse): boolean {
  return !(res instanceof Http2ServerResponse) && res.req.socket instanceof Socket
}

/**
 * Closes the connection of an answer that refused its body without resetting it under a client still sending
 * (RFC 9112 §9.6): closed at once, the client's next bytes reset it, and the client can lose the answer it has not read
 * yet. Once the answer has gone, the connection is half-closed and read on ({@link readOn}).
 *
 * Node's server closes such a connection with `destroySoon()` once the answer is out: that call, on this socket, is
 * what lingers.
 */
function linger(x: NodeExchange): void {
  const res = x.res
  if (!lingers(res) || res.req.complete) {
    return
  }

  const incoming = res.req
  const socket = incoming.socket as Socket
  x.body?.lingering?.add(socket)

  if (x.body?.drain === undefined) {
    // Seen being read, Node leaves the body to the platform: one it dropped itself would never be counted.
    ;(incoming as Readable).read(0)
  }
  // Once: a later call is Node's own again.
  socket.destroySoon = () => {
    Reflect.deleteProperty(socket, 'destroySoon')
    readOn(x, socket)
  }
}

/**
 * Half-closes `socket` once the answer has gone, and reads and drops what the client still sends until it closes its
 * end, {@link LINGER_BYTES} have come, or {@link LINGER_TIME} has passed (RFC 9112 §9.6). A body already whole is
 * closed at once.
 */
function readOn(x: NodeExchange, socket: Socket): void {
  // A body whole by now leaves nothing to read on: closed as Node closes it.
  if (x.res.req.complete) {
    socket.destroySoon()
    return
  }

  socket.end()
  dropRest(x, () => socket.destroy(), socket)
}

/**
 * Reads and drops what the client still sends until it ends, {@link LINGER_BYTES} have come, or {@link LINGER_TIME}
 * has passed, and then `close`s. `closing` emits `close` once the client has ended.
 */
function dropRest(x: NodeExchange, close: () => void, closing: EventEmitter): void {
  const timer = setTimeout(close, LINGER_TIME)
  timer.unref()
  closing.once('close', () => clearTimeout(timer))

  const incoming = x.res.req
  // Looked up now: a read that stops after `linger` ran sets it later.
  const drain =
    x.body?.drain ??
    ((dropped: (bytes: number) => void) => {
      incoming.on('data', (chunk: Uint8Array | string) => dropped(chunkBytes(chunk, incoming).byteLength))
      incoming.resume()
    })
  let received = 0
  drain(bytes => {
    received += bytes
    if (received > LINGER_BYTES) {
      close()
    }
  })
}

/**
 * The bytes of a chunk `incoming` handed over: text, once something set an encoding on it, as the bytes it decodes, in
 * a buffer of their own.
 */
function chunkBytes(chunk: Uint8Array | string, incoming: Readable | IncomingMessage | Http2ServerRequest): Uint8Array {
  // A chunk is text only once an encoding is set.
  if (typeof chunk !== 'string') {
    return chunk
  }
  const bytes = Buffer.from(chunk, incoming.readableEncoding as BufferEncoding)
  // A short text is encoded into Node's shared pool, whose buffer holds other bytes of the process: copied out of it.
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? new Uint8Array(bytes.buffer, 0, bytes.byteLength)
    : new Uint8Array(bytes)
}

// The body has been read whole: the connection may be kept as Node would have kept it.
function restoreKeepAlive(x: NodeExchange): void {
  const res = x.res
  const state = x.body
  if (state?.keepAlive !== undefined && !(res instanceof Http2ServerResponse)) {
    res.shouldKeepAlive = state.keepAlive
  }
}

// Closed before it was sent whole, or its connection failed. On its own socket, an HTTP/1 response is sent once it has
// finished: its end may be written while the bytes before it still wait in Node's buffer. Elsewhere, once its end is
// written: Node reports an HTTP/2 stream the client cancelled as finished, and an in-process response closes before it
// reports itself finished.
function cutShort(res: NodeResponse): boolean {
  const sent = lingers(res) ? res.writableFinished : res.writableEnded
  return !sent || (socketField(res, 'errored') ?? null) !== null
}

/**
 * Calls `onLeave` once the client has left: the response closed before it was sent whole, or its connection failed.
 * Returns what stops watching.
 */
function watchClient(res: NodeResponse, onLeave: () => void): () => void {
  const onClose = (): void => {
    if (cutShort(res)) {
      onLeave()
    }
  }

  if (clientGone(res)) {
    onClose()
    return () => undefined
  }

  onceClose(res, onClose)
  return () => (res as EventEmitter).off('close', onClose)
}

function writeHead(
  res: { writeHead(status: number, headers: OutgoingHttpHeaders): void },
  status: number,
  headers: OutgoingHttpHeaders,
): void {
  res.writeHead(status, headers)
}

// The two response classes have different write() overloads, so the call branches by response type.
function write(res: NodeResponse, chunk: Uint8Array, gone: () => void): void {
  if (res instanceof Http2ServerResponse) {
    res.write(chunk, gone)
  } else {
    res.write(chunk, gone)
  }
}

// The two response classes have different end() overloads, so the call branches by response type.
function end(res: NodeResponse, chunk?: string | Uint8Array): void {
  if (res instanceof Http2ServerResponse) {
    if (chunk === undefined) {
      res.end()
    } else {
      res.end(chunk)
    }
  } else if (chunk === undefined) {
    res.end()
  } else {
    res.end(chunk)
  }
}

// What reports the answer leaving with `finish`: over HTTP/2 the stream, as the response reports it only as the stream
// closes, which a client still sending holds open.
function answerOf(res: NodeResponse): ServerResponse | ServerHttp2Stream {
  return res instanceof Http2ServerResponse ? res.stream : res
}

// Both are event emitters: `once` has one signature here.
function onceClose(res: NodeResponse, fn: () => void): void {
  ;(res as EventEmitter).once('close', fn)
}

// An HTTP/2 response has no `destroyed`: its stream does.
function destroyed(res: NodeResponse): boolean {
  return res instanceof Http2ServerResponse ? res.stream.destroyed : res.destroyed
}

// Whether the client is gone: the response destroyed, or an HTTP/1 socket destroyed before the response closed.
function clientGone(res: NodeResponse): boolean {
  return res instanceof Http2ServerResponse ? res.stream.destroyed : res.destroyed || res.socket?.destroyed === true
}

function destroy(res: NodeResponse): void {
  if (res instanceof Http2ServerResponse) {
    res.stream.destroy()
  } else {
    res.destroy()
  }
}

// HTTP/2's socket is a proxy that may throw once its session is gone, on the socket or on a field.
function socketField<K extends 'encrypted' | 'remoteAddress' | 'errored'>(
  res: NodeResponse,
  key: K,
): TLSSocket[K] | undefined {
  try {
    return (res.req.socket as TLSSocket)[key]
  } catch {
    return undefined
  }
}
