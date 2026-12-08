import {
  connect,
  constants,
  type ClientHttp2Session,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type Settings,
} from 'node:http2'
import type { Writable } from 'node:stream'

import type { Served } from './serve.js'

export interface Exchange {
  status: number
  /** The response HEADERS, pseudo-headers included. */
  headers: IncomingHttpHeaders
  /** Every 1xx HEADERS, in order. */
  informational: IncomingHttpHeaders[]
  body: Buffer
  trailers: IncomingHttpHeaders | undefined
  /** How the stream ended: END_STREAM from the server, or the RST_STREAM code. */
  end: { kind: 'end' } | { kind: 'reset'; code: number }
}

const sessions = new Set<ClientHttp2Session>()

/** Connects to `served`. The session is destroyed by `closeAll()`. */
export function open(served: Served, settings?: Settings): ClientHttp2Session {
  const session = connect(served.origin, { ...served.connectOptions, ...(settings === undefined ? {} : { settings }) })
  // A test that provokes a session error observes it through the stream or `goaway`; an unhandled one would crash the run.
  session.on('error', () => undefined)
  sessions.add(session)
  session.once('close', () => sessions.delete(session))
  return session
}

/** Destroys every session `open` returned. Call it in `afterEach`. */
export function closeAll(): void {
  for (const session of sessions) {
    session.destroy()
  }
  sessions.clear()
}

/**
 * Sends one request and records the whole answer, and how the stream ended.
 *
 * A `body` that is not an array or an async iterable is written once. `endStream: true` sends no body and ends the
 * request with its HEADERS. `trailers` are sent after the body.
 */
export function exchange(
  session: ClientHttp2Session,
  headers: OutgoingHttpHeaders,
  body?: Uint8Array | string | Uint8Array[] | AsyncIterable<Uint8Array>,
  options?: { trailers?: OutgoingHttpHeaders; endStream?: boolean },
): Promise<Exchange> {
  return new Promise<Exchange>((resolve, reject) => {
    const stream = session.request(headers, {
      endStream: options?.endStream === true,
      waitForTrailers: options?.trailers !== undefined,
    })

    let status = 0
    let responseHeaders: IncomingHttpHeaders = {}
    const informational: IncomingHttpHeaders[] = []
    const chunks: Buffer[] = []
    let trailers: IncomingHttpHeaders | undefined
    let ended = false

    stream.on('headers', received => informational.push(received))
    stream.on('response', received => {
      responseHeaders = received
      status = Number(received[':status'])
    })
    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.on('trailers', received => {
      trailers = received
    })
    stream.on('end', () => {
      ended = true
    })
    // The RST_STREAM code is read from `close`, so a reset is an outcome, not a failure.
    stream.on('error', () => undefined)
    stream.on('close', () => {
      const code = stream.rstCode
      resolve({
        status,
        headers: responseHeaders,
        informational,
        body: Buffer.concat(chunks),
        trailers,
        end: ended && code === constants.NGHTTP2_NO_ERROR ? { kind: 'end' } : { kind: 'reset', code },
      })
    })

    if (options?.trailers !== undefined) {
      stream.on('wantTrailers', () => stream.sendTrailers(options.trailers!))
    }
    if (options?.endStream === true) {
      return
    }

    void writeBody(stream, body).catch(reject)
  })
}

async function writeBody(
  stream: ReturnType<ClientHttp2Session['request']>,
  body: Uint8Array | string | Uint8Array[] | AsyncIterable<Uint8Array> | undefined,
): Promise<void> {
  if (body === undefined) {
    stream.end()
  } else if (typeof body === 'string' || body instanceof Uint8Array) {
    stream.end(body)
  } else {
    for await (const chunk of body) {
      if (stream.destroyed) {
        return
      }
      if (!stream.write(chunk) && (stream.destroyed || (await writable(stream)) !== 'drain')) {
        return
      }
    }
    stream.end()
  }
}

/** Resolves with the event that ended the wait for `stream` to take more; leaves no listener behind. */
function writable(stream: Writable): Promise<'drain' | 'error' | 'close'> {
  return new Promise(resolve => {
    const settle = (event: 'drain' | 'error' | 'close') => () => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
      resolve(event)
    }
    const onDrain = settle('drain')
    const onError = settle('error')
    const onClose = settle('close')
    stream.on('drain', onDrain)
    stream.on('error', onError)
    stream.on('close', onClose)
  })
}

/** Resolves with the first GOAWAY the server sends on `session`. */
export function goaway(session: ClientHttp2Session): Promise<{ code: number; lastStreamID: number }> {
  return new Promise(resolve => {
    session.once('goaway', (code: number, lastStreamID: number) => resolve({ code, lastStreamID }))
  })
}
