import { createServer, type IncomingHttpHeaders, type RequestListener } from 'node:http'
import {
  createServer as createHTTP2Server,
  type Http2ServerRequest,
  type Http2ServerResponse,
  type ServerHttp2Session,
} from 'node:http2'
import { createServer as createHTTPSServer } from 'node:https'
import { createServer as createTCPServer, type AddressInfo, type Server as TCPServer, type Socket } from 'node:net'
import type { Readable } from 'node:stream'

import type { ProxyRequest, ProxyResponse } from './transport.js'

const ENCODER = new TextEncoder()

/** A request an upstream received whole. */
export interface Received {
  readonly method: string
  /** The request target as it came: its path and query. */
  readonly target: string
  readonly headers: IncomingHttpHeaders
  readonly rawHeaders: string[]
  readonly body: Buffer
}

/** A server to forward to, on a port of its own. */
export interface Upstream {
  readonly origin: string
  /** Every request whose body has ended, in that order. */
  readonly requests: readonly Received[]
  /** Closes it, cutting the connections still open. */
  close(): Promise<void>
}

/** An HTTP/1.1 upstream, over TLS when given a certificate. */
export async function startUpstream(
  handler: RequestListener,
  tls?: { readonly cert: string; readonly key: string },
): Promise<Upstream> {
  const requests: Received[] = []
  const listener: RequestListener = (req, res) => {
    record(req, requests)
    handler(req, res)
  }
  const server = tls === undefined ? createServer(listener) : createHTTPSServer(tls, listener)
  const port = await listen(server)

  return {
    origin: `${tls === undefined ? 'http' : 'https'}://localhost:${port}`,
    requests,
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** An HTTP/2 upstream without TLS. `sessions()` counts the connections it took. */
export async function startHTTP2Upstream(
  handler: (req: Http2ServerRequest, res: Http2ServerResponse) => void,
): Promise<Upstream & { sessions(): number }> {
  const requests: Received[] = []
  const open = new Set<ServerHttp2Session>()
  let sessions = 0
  const server = createHTTP2Server((req, res) => {
    record(req, requests)
    req.on('error', () => undefined)
    res.stream.on('error', () => undefined)
    handler(req, res)
  })
  server.on('session', session => {
    sessions++
    open.add(session)
    session.on('error', () => undefined)
    session.once('close', () => open.delete(session))
  })
  const port = await listen(server)

  return {
    origin: `http://localhost:${port}`,
    requests,
    sessions: () => sessions,
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve())
        for (const session of open) {
          session.destroy()
        }
      }),
  }
}

/**
 * How {@link startRawHTTP2} ends each answer after its first bytes: `reset` sends `RST_STREAM` with `CANCEL`, `close`
 * closes the connection, and `short` ends the stream before the `content-length` it declared.
 */
export type RawEnding = 'reset' | 'close' | 'short'

/** How many bytes a client lets an upstream send before it says more: on one stream, and on the whole connection. */
export interface Windows {
  readonly stream: number
  readonly connection: number
}

// What both windows start at (RFC 9113 §6.9.2).
const INITIAL_WINDOW = 65_535
const INITIAL_WINDOW_SIZE = 4
const ACK = 1
const DATA = 0
const HEADERS = 1
const RST_STREAM = 3
const SETTINGS = 4
const WINDOW_UPDATE = 8
const END_STREAM = 1
const END_HEADERS = 4
const CANCEL = 8
const PREFACE_LENGTH = 24
const FRAME_HEADER_LENGTH = 9

/**
 * An HTTP/2 upstream that writes its frames by hand, to end an answer as Node's own server, which always ends the stream
 * first, never does. It records no request, and tells the windows the client opened, which Bun's own server does not.
 */
export async function startRawHTTP2(ending: RawEnding): Promise<Upstream & { readonly windows: Promise<Windows> }> {
  const open = new Set<Socket>()
  const opened = Promise.withResolvers<Windows>()
  const server = createTCPServer(socket => {
    open.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => open.delete(socket))
    socket.write(frame(SETTINGS, 0, 0))

    let pending = Buffer.alloc(0)
    let greeted = false
    let window = INITIAL_WINDOW
    let connection = INITIAL_WINDOW
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      if (!greeted) {
        if (pending.length < PREFACE_LENGTH) {
          return
        }
        pending = pending.subarray(PREFACE_LENGTH)
        greeted = true
      }

      while (pending.length >= FRAME_HEADER_LENGTH) {
        const length = pending.readUIntBE(0, 3)
        if (pending.length < FRAME_HEADER_LENGTH + length) {
          return
        }
        const type = pending[3]!
        const flags = pending[4]!
        const stream = pending.readUInt32BE(5) & 0x7fffffff
        const payload = pending.subarray(FRAME_HEADER_LENGTH, FRAME_HEADER_LENGTH + length)
        pending = pending.subarray(FRAME_HEADER_LENGTH + length)

        if (type === SETTINGS && (flags & ACK) === 0) {
          for (let at = 0; at < payload.length; at += 6) {
            if (payload.readUInt16BE(at) === INITIAL_WINDOW_SIZE) {
              window = payload.readUInt32BE(at + 2)
            }
          }
          socket.write(frame(SETTINGS, ACK, 0))
        } else if (type === SETTINGS) {
          // It comes after whatever the client opens its windows with, and whether or not it does.
          opened.resolve({ stream: window, connection })
        } else if (type === WINDOW_UPDATE && stream === 0) {
          connection += payload.readUInt32BE(0)
        } else if (type === HEADERS) {
          answerRaw(socket, stream, ending)
        }
      }
    })
  })
  const port = await listen(server)

  return {
    origin: `http://localhost:${port}`,
    requests: [],
    windows: opened.promise,
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve())
        for (const socket of open) {
          socket.destroy()
        }
      }),
  }
}

// HPACK: `:status: 200` is entry 8 of the static table, and `content-length` entry 28, here with the literal value 10.
const STATUS_200 = Buffer.from([0x88])
const CONTENT_LENGTH_10 = Buffer.from([0x0f, 28 - 15, 2, 0x31, 0x30])

function answerRaw(socket: Socket, stream: number, ending: RawEnding): void {
  const head = ending === 'short' ? Buffer.concat([STATUS_200, CONTENT_LENGTH_10]) : STATUS_200
  socket.write(frame(HEADERS, END_HEADERS, stream, head))
  // The end goes out once the first bytes have: read together, a client may drop them both.
  socket.write(frame(DATA, 0, stream, Buffer.from('abc')), () => {
    switch (ending) {
      case 'reset': {
        const code = Buffer.alloc(4)
        code.writeUInt32BE(CANCEL)
        socket.write(frame(RST_STREAM, 0, stream, code))
        break
      }
      case 'close':
        socket.end()
        break
      case 'short':
        socket.write(frame(DATA, END_STREAM, stream))
    }
  })
}

function frame(type: number, flags: number, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(FRAME_HEADER_LENGTH)
  header.writeUIntBE(payload.length, 0, 3)
  header[3] = type
  header[4] = flags
  header.writeUInt32BE(stream, 5)
  return Buffer.concat([header, payload])
}

function record(
  req: Readable & { method?: string; url?: string; headers: IncomingHttpHeaders; rawHeaders: string[] },
  requests: Received[],
): void {
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    requests.push({
      method: req.method!,
      target: req.url!,
      headers: req.headers,
      rawHeaders: req.rawHeaders,
      body: Buffer.concat(chunks),
    })
  })
}

// On the name `localhost`, so that an upstream's certificate can name it.
function listen(server: TCPServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, 'localhost', () => resolve((server.address() as AddressInfo).port))
  })
}

/** A request to `url` that sends no body, with the fields of `init` over it. */
export function requestTo(url: string, init: Partial<ProxyRequest> = {}): ProxyRequest {
  const target = new URL(url)
  return {
    method: 'GET',
    url: target,
    headers: { host: target.host },
    body: null,
    signal: new AbortController().signal,
    ...init,
  }
}

/** The body of `response` read to its end, as text. */
export async function collect(response: ProxyResponse): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of response.body as Readable) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString()
}

/** What `promise` rejects with, or `undefined` when it resolves. */
export function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  )
}

/** A body that gives each of `chunks` as text, then ends. */
export function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(ENCODER.encode(chunk))
      }
      controller.close()
    },
  })
}
