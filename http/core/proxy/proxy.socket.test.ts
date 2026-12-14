import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { request, type IncomingMessage, type OutgoingHttpHeaders, type RequestListener } from 'node:http'
import { connect as connectHTTP2, type ClientHttp2Session } from 'node:http2'
import { connect, type Socket } from 'node:net'

import { MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it, onTestFinished, vi, afterEach } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { Catch } from '../../decorators/index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { on } from '../../platform/runtime.testkit.js'
import type { Responder } from '../../response.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrHTTP, ErrHTTPNotFound, ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { Router } from '../routing/programmatic/programmatic.js'
import type { ProxyOptions } from './options.js'
import { createProxy, type ReverseProxy } from './proxy.js'
import { startUpstream, type Upstream } from './proxy.testkit.js'

/**
 * What a client sees on the socket of an application that forwards: framing, cut answers, a client that leaves, and
 * a shutdown. The application listens through `adapter()`; the upstreams are servers of their own.
 */

type App = WebApplication<any, any, any, any>

afterEach(async () => {
  // A close that a failed test left waiting on a fake timer is let go first, then the clock is restored before anything
  // closes, since a fake clock never fires the close's own timers.
  if (vi.isFakeTimers()) {
    await vi.runOnlyPendingTimersAsync()
  }
  vi.useRealTimers()
})

async function upstreamOf(handler: RequestListener): Promise<Upstream> {
  const started = await startUpstream(handler)
  onTestFinished(() => started.close())
  return started
}

function proxyOf(options: ProxyOptions): ReverseProxy {
  const created = createProxy(options)
  onTestFinished(() => created.close())
  return created
}

async function listen(router: Router<any, any, any, any, any>, configure: (app: App) => App = app => app) {
  const app: App = configure(
    createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(5 * Second))
      .mount(router),
  )
  await app.run()
  onTestFinished(() => app.close().catch(() => undefined))
  return { app, port: app.address!.port, origin: app.address!.origin }
}

/** What a client has read of a response: its text so far, and how its body ended. */
interface Reading {
  readonly res: IncomingMessage
  /** Every way the body ended, in order: `end`, `error` or `aborted`. */
  readonly outcomes: string[]
  /** Settles once the body ended or was cut. */
  readonly settled: Promise<void>
  text(): string
  /** Settles once the text read holds `expected`. */
  includes(expected: string): Promise<void>
}

function reading(res: IncomingMessage): Reading {
  const chunks: Buffer[] = []
  const outcomes: string[] = []
  const settled = Promise.withResolvers<void>()
  const waiting: { expected: string; resolve: () => void }[] = []
  const text = (): string => Buffer.concat(chunks).toString()

  res.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
    for (const wait of waiting.splice(0)) {
      if (text().includes(wait.expected)) {
        wait.resolve()
      } else {
        waiting.push(wait)
      }
    }
  })
  const finish = (outcome: string): void => {
    outcomes.push(outcome)
    settled.resolve()
  }
  res.on('end', () => finish('end'))
  res.on('error', () => finish('error'))
  res.on('aborted', () => finish('aborted'))

  return {
    res,
    outcomes,
    settled: settled.promise,
    text,
    includes: expected =>
      text().includes(expected)
        ? Promise.resolve()
        : new Promise(resolve => {
            waiting.push({ expected, resolve })
          }),
  }
}

/** Sends one request on a connection of its own, and resolves once the head of the answer is in. */
function send(
  origin: string,
  path: string,
  options: { method?: string; headers?: OutgoingHttpHeaders; body?: string | Buffer | readonly Buffer[] } = {},
): Promise<Reading & { readonly req: ReturnType<typeof request> }> {
  return new Promise((resolve, reject) => {
    const req = request(`${origin}${path}`, { method: options.method ?? 'GET', headers: options.headers, agent: false })
    onTestFinished(() => void req.destroy())
    req.on('response', res => resolve({ ...reading(res), req }))
    req.on('error', reject)
    for (const chunk of Array.isArray(options.body) ? options.body : [options.body]) {
      if (chunk !== undefined) {
        req.write(chunk)
      }
    }
    req.end()
  })
}

/** A socket to the application, for a request line written by hand. */
async function connected(port: number, encoding: BufferEncoding | null = 'utf8'): Promise<Socket> {
  const socket = connect(port, '127.0.0.1')
  onTestFinished(() => void socket.destroy())
  await once(socket, 'connect')
  if (encoding !== null) {
    socket.setEncoding(encoding)
  }
  socket.on('error', () => undefined)
  return socket
}

/** Settles once the socket closed, however it did: a reset is not a failure of the test. */
function closing(socket: Socket): Promise<void> {
  return new Promise(resolve => socket.once('close', () => resolve()))
}

/** An upstream that keeps the request it was sent, unanswered, until the test ends. */
function holding() {
  const reached = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const listener: RequestListener = (req, res) => {
    // A response that was never ended is closed with its connection.
    res.once('close', () => closed.resolve())
    reached.resolve()
    req.resume()
  }
  return { listener, reached: reached.promise, closed: closed.promise }
}

/** Serves HTTP/2 without TLS, in place of HTTP/1.1. */
const overHTTP2 = (app: App): App =>
  app.server(() => ({
    ...(on('bun') ? { http2: true, http1: false } : { http2: true }),
    listen: { host: '127.0.0.1', port: 0 },
  }))

function sessionTo(origin: string, socket?: Socket): ClientHttp2Session {
  const session = connectHTTP2(origin, socket === undefined ? {} : { createConnection: () => socket })
  onTestFinished(() => void session.destroy())
  session.on('error', () => undefined)
  return session
}

/** Sends one request whose HEADERS leave the stream open, then `body`, or an empty frame, as its end. */
function exchange(
  session: ClientHttp2Session,
  method: string,
  body?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': method, ':path': '/f' }, { endStream: false })
    let status = 0
    let text = ''
    stream.setEncoding('utf8')
    stream.on('response', head => (status = Number(head[':status'])))
    stream.on('data', (chunk: string) => (text += chunk))
    stream.on('error', reject)
    stream.on('close', () => resolve({ status, text }))
    stream.end(body)
  })
}

describe('proxy over a socket', () => {
  describe('uploads', () => {
    it('forwards an upload of 5 MiB intact once the route raises its body limit', async () => {
      const up = await upstreamOf((req, res) => {
        req.resume()
        req.on('end', () => res.end('stored'))
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { origin } = await listen(
        new Router('/')
          .post('/up')
          .bodyLimit(8 * MiB)
          .body('stream')
          .handler(() => proxy.forward()),
      )
      const payload = randomBytes(5 * MiB)

      const { res, ...body } = await send(origin, '/up', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': payload.length },
        body: payload,
      })
      await body.settled

      expect(res.statusCode).toBe(200)
      expect(body.text()).toBe('stored')
      expect(up.requests).toHaveLength(1)
      expect(up.requests[0]!.body.equals(payload)).toBe(true)
      expect(up.requests[0]!.headers['content-length']).toBe(String(payload.length))
    })

    it('answers 413 to an upload over the default body limit, and reaches no complete request upstream', async () => {
      const up = await upstreamOf((req, res) => {
        req.resume()
        req.on('end', () => res.end('stored'))
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { port } = await listen(
        new Router('/')
          .post('/up')
          .body('stream')
          .handler(() => proxy.forward()),
      )
      const socket = await connected(port)
      const closed = closing(socket)
      let answer = ''
      socket.on('data', (chunk: string) => (answer += chunk))

      socket.write(
        `POST /up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n`,
      )
      // Just over the limit, and then nothing: Bun resets the connection of a client that goes on sending, which can lose
      // the answer, proxied or not.
      const chunk = randomBytes(64 * 1024)
      for (let sent = 0; sent <= 1 * MiB; sent += chunk.length) {
        socket.write(`${chunk.length.toString(16)}\r\n`)
        socket.write(chunk)
        socket.write('\r\n')
      }
      await closed

      expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
      expect(up.requests).toEqual([])
    })
  })

  describe('framing', () => {
    const smuggled = 'GET /smuggled HTTP/1.1\r\nhost: x\r\n\r\n'

    it.each(['DELETE', 'OPTIONS'])(
      'sends a chunked %s whose body is the text of a request as one request with that body',
      async method => {
        const up = await upstreamOf((req, res) => {
          req.resume()
          req.on('end', () => res.end('ok'))
        })
        const proxy = proxyOf({ upstream: up.origin })
        const { origin } = await listen(
          new Router('/')
            .route([method, 'GET'], '/f')
            .body('stream')
            .handler(() => proxy.forward()),
        )

        const first = await send(origin, '/f', {
          method,
          headers: { 'transfer-encoding': 'chunked', 'content-type': 'text/plain' },
          body: smuggled,
        })
        await first.settled
        // What followed it on the connection would be read before this request: it is the next one the upstream parses.
        const next = await send(origin, '/f')
        await next.settled

        expect(first.res.statusCode).toBe(200)
        expect(next.res.statusCode).toBe(200)
        expect(up.requests.map(received => [received.method, received.target, received.body.toString()])).toEqual([
          [method, '/f', smuggled],
          ['GET', '/f', ''],
        ])
        expect(up.requests[0]!.headers['transfer-encoding']).toBe('chunked')
        expect(up.requests[0]!.headers['content-length']).toBe(undefined)
      },
    )

    // Bun resolves a plain ".." before the application sees the path, so there the first matches no route.
    it.each([
      ['/billing/../x', on('bun') ? 404 : 400],
      ['/billing/..%2fx', 400],
      ['/billing/%2e%2e%2fx', 400],
    ])('refuses the path %s with a %d, and reaches no upstream', async (path, status) => {
      const up = await upstreamOf((req, res) => {
        req.resume()
        res.end('reached')
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { port } = await listen(new Router('/').get('/billing/*', () => proxy.forward()))
      const socket = await connected(port)
      const closed = closing(socket)
      let answer = ''
      socket.on('data', (chunk: string) => (answer += chunk))

      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
      await closed

      expect(answer.startsWith(`HTTP/1.1 ${status} `)).toBe(true)
      expect(up.requests).toEqual([])
    })
  })

  describe('answers', () => {
    it('fails the client read of an answer the upstream cut short', async () => {
      // The upstream cuts the connection once the client has read what came before the cut.
      const cut = Promise.withResolvers<void>()
      const up = await upstreamOf((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 100 })
        res.write('only ten b')
        void cut.promise.then(() => res.socket?.destroy())
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { origin } = await listen(new Router('/').get('/cut', () => proxy.forward()))

      const body = await send(origin, '/cut')
      await body.includes('only ten b')
      cut.resolve()
      await body.settled

      expect(body.res.statusCode).toBe(200)
      expect(body.text()).toBe('only ten b')
      expect(body.res.complete).toBe(false)
      expect(body.outcomes).not.toContain('end')
      expect(body.outcomes.length).toBeGreaterThan(0)
    })

    it('lets an ordinary download finish whole when the application closes', async () => {
      const last = Promise.withResolvers<void>()
      const up = await upstreamOf((req, res) => {
        req.resume()
        if (req.url === '/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: 1\n\n')
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 10 })
        res.write('first')
        void last.promise.then(() => res.end('-last'))
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { app, origin } = await listen(new Router('/').get('/*', () => proxy.forward()))

      const events = await send(origin, '/events')
      await events.includes('data: 1\n\n')
      const file = await send(origin, '/file')
      await file.includes('first')
      const closed = app.close()
      // The events end as the close begins: the download is still going.
      await events.settled
      last.resolve()
      await file.settled
      await closed

      expect(file.text()).toBe('first-last')
      expect(file.outcomes).toEqual(['end'])
      expect(file.res.complete).toBe(true)
    })

    it('ends a live event stream that declared a content-length when the application closes', async () => {
      const streaming = Promise.withResolvers<void>()
      const closed = Promise.withResolvers<void>()
      const up = await upstreamOf((req, res) => {
        req.resume()
        res.once('close', () => closed.resolve())
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'content-length': 1_000_000 })
        res.write('data: 1\n\n', () => streaming.resolve())
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { app, origin } = await listen(new Router('/').get('/events', () => proxy.forward()))

      const body = await send(origin, '/events')
      await streaming.promise
      await body.includes('data: 1\n\n')
      expect(body.res.headers['content-length']).toBe(undefined)

      await app.close()
      await body.settled

      expect(body.text()).toBe('data: 1\n\n')
      expect(body.outcomes).toEqual(['end'])
      expect(body.res.complete).toBe(true)
      await closed.promise
    })
  })

  describe('a body on a method that takes none', () => {
    it.each([
      ['Content-Length: 7', 'payload'],
      ['Transfer-Encoding: chunked', '7\r\npayload\r\n0\r\n\r\n'],
    ])('refuses a GET sent with %s, and reaches no upstream', async (framing, body) => {
      const up = await upstreamOf((req, res) => {
        req.resume()
        res.end('reached')
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { port } = await listen(new Router('/').get('/f', () => proxy.forward()))
      const socket = await connected(port)
      const closed = closing(socket)
      let answer = ''
      socket.on('data', (chunk: string) => (answer += chunk))

      socket.write(`GET /f HTTP/1.1\r\nHost: x\r\n${framing}\r\nConnection: close\r\n\r\n${body}`)
      await closed

      expect(answer.startsWith('HTTP/1.1 400 ')).toBe(true)
      expect(up.requests).toEqual([])
    })

    /** An application over HTTP/2 that forwards every request, and the client session to it. */
    async function forwarding() {
      const up = await upstreamOf((req, res) => {
        req.resume()
        req.on('end', () => res.end('reached'))
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { origin } = await listen(
        new Router('/').get('/f', () => proxy.forward()),
        overHTTP2,
      )
      return { up, session: sessionTo(origin) }
    }

    it.each(['GET', 'HEAD'])('sends a %s on without the bytes it declares nowhere', async method => {
      const { up, session } = await forwarding()

      const answer = await exchange(session, method, 'payload')

      expect(answer.status).toBe(200)
      expect(up.requests.map(received => [received.method, received.body.length])).toEqual([[method, 0]])
    })

    it('sends a GET on while its stream is still open', async () => {
      const { up, session } = await forwarding()
      const stream = session.request({ ':method': 'GET', ':path': '/f' }, { endStream: false })
      onTestFinished(() => void stream.destroy())
      stream.on('error', () => undefined)

      // Its end is never sent.
      stream.write('p')
      const [head] = (await once(stream, 'response')) as [{ ':status'?: number }]

      expect(head[':status']).toBe(200)
      expect(up.requests.map(received => [received.method, received.body.length])).toEqual([['GET', 0]])
    })

    it('forwards a GET ended by an empty frame, which carries nothing', async () => {
      const { up, session } = await forwarding()

      const answer = await exchange(session, 'GET')

      expect(answer.status).toBe(200)
      expect(answer.text).toBe('reached')
      expect(up.requests.map(received => [received.method, received.body.length])).toEqual([['GET', 0]])
    })
  })

  describe('a POST over HTTP/2 that declares neither a type nor a length, on a route that parses its body', () => {
    /** An application whose error handler forwards what the route refused, or what a hook threw before it. */
    async function recovering(hook: () => void) {
      const up = await upstreamOf((req, res) => {
        req.resume()
        req.on('end', () => res.end('reached'))
      })
      const proxy = proxyOf({ upstream: up.origin })
      const refused: ErrHTTP[] = []

      @Catch(ErrHTTP)
      class Fallback implements ErrorHandler<ErrHTTP> {
        handle(_ctx: unknown, err: ErrHTTP): Responder {
          refused.push(err)
          return proxy.forward()
        }
      }

      const { origin } = await listen(
        new Router('/').onRequest(hook).post('/f', () => proxy.forward()),
        app => overHTTP2(app).errorHandling(e => e.globalHandlers(Fallback)),
      )
      return { up, session: sessionTo(origin), refused }
    }

    const passes = (): void => undefined
    const throws = (): void => {
      throw new ErrHTTPNotFound()
    }

    it('goes on without the bytes it carried, from a handler of the refusal of the route', async () => {
      const { up, session, refused } = await recovering(passes)

      const answer = await exchange(session, 'POST', 'payload')

      expect(answer.status).toBe(200)
      expect(refused).toEqual([expect.any(ErrHTTPUnsupportedMediaType)])
      expect(up.requests.map(received => [received.method, received.body.length])).toEqual([['POST', 0]])
    })

    it.each([
      ['from the route', passes],
      ['when a hook threw before the route read it', throws],
    ])('goes on with no body when it carried none, %s', async (_when, hook) => {
      const { up, session } = await recovering(hook)

      const answer = await exchange(session, 'POST')

      expect(answer.status).toBe(200)
      expect(up.requests.map(received => [received.method, received.headers['content-length']])).toEqual([
        ['POST', '0'],
      ])
    })
  })

  it.each(['OPTIONS', 'TRACE'])('answers a %s with no hops left itself, and takes one off any other', async method => {
    const up = await upstreamOf((req, res) => {
      req.resume()
      res.end('reached')
    })
    const proxy = proxyOf({ upstream: up.origin })
    const { origin } = await listen(new Router('/').route([method], '/hops').handler(() => proxy.forward()))

    const spent = await send(origin, '/hops', { method, headers: { 'max-forwards': '0' } })
    await spent.settled
    expect(spent.res.statusCode).toBe(204)
    expect(up.requests).toEqual([])

    const left = await send(origin, '/hops', { method, headers: { 'max-forwards': '1' } })
    await left.settled
    expect(left.res.statusCode).toBe(200)
    expect(up.requests.map(received => [received.method, received.headers['max-forwards']])).toEqual([[method, '0']])
  })

  describe('a request that goes away', () => {
    it('closes the upstream request when the client leaves before the head of the answer', async () => {
      const upstream = holding()
      const up = await upstreamOf(upstream.listener)
      const proxy = proxyOf({ upstream: up.origin })
      const { port } = await listen(new Router('/').get('/slow', () => proxy.forward()))
      const socket = await connected(port)

      socket.write('GET /slow HTTP/1.1\r\nHost: x\r\n\r\n')
      await upstream.reached
      socket.destroy()

      await upstream.closed
    })

    it('never sends an HTTP/2 upload on as whole when the connection of the client closes part-way', async () => {
      const arrived = Promise.withResolvers<void>()
      const closed = Promise.withResolvers<void>()
      const up = await upstreamOf((req, res) => {
        req.once('data', () => arrived.resolve())
        res.once('close', () => closed.resolve())
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { origin } = await listen(
        new Router('/')
          .post('/up')
          .body('stream')
          .handler(() => proxy.forward()),
        overHTTP2,
      )

      const socket = await connected(Number(new URL(origin).port), null)
      const session = sessionTo(origin, socket)
      const stream = session.request({ ':method': 'POST', ':path': '/up', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      stream.write('part')
      await arrived.promise
      // Cut under the session, which would otherwise end the stream in good order first.
      socket.destroy()
      await closed.promise

      expect(up.requests).toEqual([])
    })

    it('closes the upstream request when the client leaves in the middle of the answer', async () => {
      const midway = Promise.withResolvers<void>()
      const closed = Promise.withResolvers<void>()
      const up = await upstreamOf((req, res) => {
        req.resume()
        res.once('close', () => closed.resolve())
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('first', () => midway.resolve())
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { origin } = await listen(new Router('/').get('/part', () => proxy.forward()))

      const body = await send(origin, '/part')
      await midway.promise
      await body.includes('first')
      body.req.destroy()

      await closed.promise
    })

    it('closes the upstream request when the route times out', async () => {
      const upstream = holding()
      const up = await upstreamOf(upstream.listener)
      const proxy = proxyOf({ upstream: up.origin })
      const { origin } = await listen(
        new Router('/')
          .get('/slow')
          .timeout(5 * Second)
          .handler(() => proxy.forward()),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const answered = send(origin, '/slow')
      await upstream.reached
      await vi.advanceTimersByTimeAsync(5 * Second)
      const body = await answered
      await body.settled

      expect(body.res.statusCode).toBe(503)
      await upstream.closed
    })
  })
})
