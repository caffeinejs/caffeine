import * as http2 from 'node:http2'
import type { Socket } from 'node:net'
import { pipeline, Transform, type Readable } from 'node:stream'

import { MiB, type ByteSize } from '@caffeinejs/std/bytes'
import { Minute, type Duration } from '@caffeinejs/std/duration'

import { ErrHTTPGatewayTimeout } from '../error/http.js'
import { whenAborted } from '../server/answer.js'
import { configurationError } from '../server/error.js'
import { isTimeout } from '../server/settings.js'
import {
  pipeUpload,
  withoutReceived,
  type ProxyHeaders,
  type ProxyRequest,
  type ProxyResponse,
  type ProxyTransport,
} from './transport.js'

const { NGHTTP2_CANCEL } = http2.constants

const STREAM_WINDOW: ByteSize = 1 * MiB
const CONNECTION_WINDOW: ByteSize = 16 * MiB
// In megabytes, as Node takes it.
const SESSION_MEMORY = 256
// RFC 9113 §6.9: a connection starts with the first, and no window is larger than the second.
const MIN_WINDOW = 65_535
const MAX_WINDOW = 2 ** 31 - 1

export interface HTTP2TransportOptions {
  /**
   * Node's options for the session, such as `ca` for an `https:` upstream. Unless set, `settings.initialWindowSize`, what
   * one answer may have on its way, is `1 * MiB`, and `maxSessionMemory` is `256`, in Node's megabytes.
   *
   * Answers whose clients read slowly count against `maxSessionMemory`, and a connection that has reached it takes no new
   * request: raise it with `initialWindowSize`.
   */
  session?: http2.SecureClientSessionOptions
  /**
   * How many bytes the answers on one connection may have on their way at once, all together. Default: `16 * MiB`. From
   * 65,535 bytes to 2,147,483,647. It is no limit on the memory unread answers take.
   */
  connectionWindow?: ByteSize
  /** How long a connection that carries nothing stays open. `1 * Minute` by default. */
  sessionIdleTimeout?: Duration
}

/**
 * Sends over HTTP/2 with `node:http2`: one connection per upstream, shared by its requests. An `http:` upstream must
 * take HTTP/2 without an upgrade, and an `https:` one must offer it.
 *
 * An answer cut part-way fails as it is read, with one exception: when the upstream ends the stream early with
 * `NO_ERROR` and declared no `content-length`, nothing tells the answer from a whole one.
 *
 * @throws ErrConfiguration for a `sessionIdleTimeout` no timer can wait out, or a `connectionWindow` out of its range.
 */
export function http2Transport(options: HTTP2TransportOptions = {}): ProxyTransport {
  const idle = options.sessionIdleTimeout ?? 1 * Minute
  if (!isTimeout(idle)) {
    throw configurationError(
      `Cannot create the HTTP/2 transport: a sessionIdleTimeout of "${String(idle)}" is not a duration above 0`,
      'Write a positive duration, such as 1 * Minute',
    )
  }

  const { session: given, connectionWindow = CONNECTION_WINDOW } = options
  if (!(Number.isInteger(connectionWindow) && connectionWindow >= MIN_WINDOW && connectionWindow <= MAX_WINDOW)) {
    throw configurationError(
      `Cannot create the HTTP/2 transport: a connectionWindow of "${String(connectionWindow)}" is not a whole number of bytes from ${MIN_WINDOW} to ${MAX_WINDOW}`,
      'Write a size, such as 16 * MiB',
    )
  }

  // The session new requests to an origin go out on.
  const current = new Map<string, http2.ClientHttp2Session>()
  // Every session still open, those that only finish what they carry included, with its socket once it has connected.
  const open = new Map<http2.ClientHttp2Session, Socket | undefined>()

  // Takes no new request, and closes once the ones it carries have ended.
  const retire = (origin: string, session: http2.ClientHttp2Session): void => {
    if (current.get(origin) === session) {
      current.delete(origin)
    }
    if (!session.closed) {
      session.close()
    }
  }

  const sessionTo = (origin: string): http2.ClientHttp2Session => {
    const existing = current.get(origin)
    if (existing !== undefined && !existing.closed && !existing.destroyed) {
      return existing
    }

    const session = http2.connect(origin, {
      ...given,
      maxSessionMemory: given?.maxSessionMemory ?? SESSION_MEMORY,
      settings: { ...given?.settings, initialWindowSize: given?.settings?.initialWindowSize ?? STREAM_WINDOW },
    })
    current.set(origin, session)
    open.set(session, undefined)
    // An idle connection never keeps the process alive: the server's requests do.
    session.unref()
    // Each request it carried fails on its own.
    session.on('error', () => retire(origin, session))
    session.on('goaway', () => retire(origin, session))
    session.setTimeout(idle, () => retire(origin, session))
    session.once('connect', (_session, socket) => {
      // Closing the transport may have destroyed it since it connected.
      if (!session.destroyed) {
        open.set(session, socket)
        session.setLocalWindowSize(connectionWindow)
      }
    })
    session.once('close', () => {
      open.delete(session)
      if (current.get(origin) === session) {
        current.delete(origin)
      }
    })
    return session
  }

  return {
    send: async request => {
      request.signal.throwIfAborted()
      const { origin } = request.url
      const session = sessionTo(origin)
      return exchange(session, request, () => retire(origin, session))
    },
    close: async () => {
      const closing = [...open]
      current.clear()
      await Promise.all(
        closing.map(
          ([session, socket]) =>
            new Promise<void>(resolve => {
              if (socket === undefined) {
                // Still connecting, which may take minutes to fail: it carries nothing to wait for.
                resolve()
              } else {
                session.once('close', resolve)
              }
              const retired = session.closed
              // With an error: without one, an answer it carries ends as if it were whole.
              session.destroy(new Error('The transport was closed'), NGHTTP2_CANCEL)
              if (retired) {
                // It would wait for its upstream to close too, which one that went silent never does.
                socket?.destroy()
              }
            }),
        ),
      )
    },
  }
}

async function exchange(
  session: http2.ClientHttp2Session,
  request: ProxyRequest,
  retire: () => void,
): Promise<ProxyResponse> {
  const { url, method, body, signal } = request
  const { host, ...fields } = request.headers

  const stream = session.request(
    {
      ...fields,
      ':method': method,
      ':scheme': url.protocol.slice(0, -1),
      ':authority': host as string,
      ':path': `${url.pathname}${url.search}`,
    },
    { endStream: body === null },
  )
  const { answer, fail } = answerOn(stream, signal, method === 'HEAD', retire)
  if (body instanceof ReadableStream) {
    pipeUpload(body, stream, fail)
  } else if (body !== null) {
    stream.end(body)
  }
  return answer
}

// The answer `stream` brings, to a `HEAD` when `head`, and what fails it before that. Apart from `exchange`: what listens
// for as long as the answer lasts would otherwise keep the request's body in memory.
function answerOn(
  stream: http2.ClientHttp2Stream,
  signal: AbortSignal,
  head: boolean,
  retire: () => void,
): { readonly answer: Promise<ProxyResponse>; readonly fail: (err: Error) => void } {
  const { promise, resolve, reject } = Promise.withResolvers<ProxyResponse>()

  const unlink = whenAborted(signal, reason => {
    // A connection that no longer answers looks healthy until TCP gives up: the next request dials anew.
    if (reason instanceof ErrHTTPGatewayTimeout) {
      retire()
    }
    stream.close(NGHTTP2_CANCEL)
    stream.destroy(reason as Error)
    reject(reason)
  })
  const fail = (err: Error): void => {
    unlink()
    reject(withoutReceived(err))
  }

  stream.on('error', fail)
  // A stream the upstream refused may close with no error at all.
  stream.once('close', () => fail(new Error(`The stream closed before its answer, with code ${stream.rstCode}`)))

  stream.once('response', received => {
    const headers: ProxyHeaders = Object.create(null)
    for (const name in received) {
      if (!name.startsWith(':')) {
        headers[name] = received[name] as string | string[]
      }
    }

    const status = Number(received[':status'])
    const bodiless = head || status === 204 || status === 304
    const body = wholeBody(stream, bodiless ? undefined : headers['content-length'])
    body.once('close', () => {
      unlink()
      // An answer that ended before the upload did, or that was dropped: nothing is left to carry.
      if (!stream.closed) {
        stream.close(NGHTTP2_CANCEL)
      }
    })
    resolve({ status, headers, body })
  })

  return { answer: promise, fail }
}

/**
 * The answer's bytes, failing where the stream was cut: a connection closed or a stream cancelled part-way ends like a
 * whole answer, and only the code it closed with, or the length it promised, says otherwise.
 */
function wholeBody(stream: http2.ClientHttp2Stream, declared: string | string[] | undefined): Readable {
  let received = 0
  const whole = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength
      callback(null, chunk)
    },
    flush(callback) {
      const cut = stream.aborted || stream.rstCode !== 0 || (declared !== undefined && Number(declared) !== received)
      callback(cut ? new Error(`The answer was cut after ${received} bytes`) : null)
    },
  })
  whole.on('error', () => undefined)
  return pipeline(stream, whole, () => undefined)
}
