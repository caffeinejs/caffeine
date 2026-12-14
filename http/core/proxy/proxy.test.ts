import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'

import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { afterEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Catch } from '../../decorators/index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { Responder } from '../../response.js'
import { decompression } from '../compress/decompression.js'
import { httpDate } from '../conditional/conditional.js'
import { cors } from '../cors/cors.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandler } from '../error/handler.js'
import {
  ErrHTTP,
  ErrHTTPBadGateway,
  ErrHTTPContentTooLarge,
  ErrHTTPGatewayTimeout,
  ErrHTTPNotFound,
  ErrHTTPUnsupportedMediaType,
} from '../error/http.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { ErrRequestBodyConsumed } from '../server/body.js'
import type { ForwardOptions, ProxyOptions } from './options.js'
import { createProxy, type ReverseProxy } from './proxy.js'
import { startUpstream, type Upstream } from './proxy.testkit.js'
import {
  httpTransport,
  type HTTPTransportOptions,
  type ProxyHeaders,
  type ProxyRequest,
  type ProxyResponse,
  type ProxyTransport,
} from './transport.js'

type App = WebApplication<any, any, any, any>

// The proxies and applications these tests build run in process: only the upstreams listen. Each is closed by the test
// that opened it, the application first.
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

/** An upstream that nothing listens on: its port was free a moment ago. */
async function refusedUpstream(): Promise<Upstream> {
  const started = await startUpstream((_req, res) => res.end())
  await started.close()
  return started
}

function proxyOf(options: ProxyOptions): ReverseProxy {
  const created = createProxy(options)
  onTestFinished(() => created.close())
  return created
}

function httpTransportOf(options: HTTPTransportOptions): ProxyTransport {
  const transport = httpTransport(options)
  onTestFinished(() => transport.close?.())
  return transport
}

async function serve(router: Router<any, any, any, any, any>, configure: (app: App) => App = app => app) {
  const built: App = configure(createWebApplication({ adapter: adapter() }).mount(router))
  await built.bootstrap()
  onTestFinished(() => built.close())
  return built
}

/** What an error handler saw, and the handler that records it as the answer's status. */
function catching() {
  const caught: Error[] = []

  @Catch(Error)
  class Recorder implements ErrorHandler<Error> {
    handle(ctx: IContext, err: Error): object {
      caught.push(err)
      ctx.status(err instanceof ErrHTTP ? err.statusCode : 500)
      return { code: (err as { code?: string }).code }
    }
  }

  return { caught, configure: (app: App): App => app.errorHandling(e => e.globalHandlers(Recorder)) }
}

function capturing(): Logger & { readonly error: Mock; readonly warn: Mock } {
  return Object.assign({ ...newNoopLogger() }, { error: vi.fn(), warn: vi.fn() })
}

const answerOk: RequestListener = (req, res) => {
  req.resume()
  req.on('end', () => res.end('ok'))
}

const answerWith =
  (text: string): RequestListener =>
  (req, res) => {
    req.resume()
    req.on('end', () => res.end(text))
  }

/** A transport written in the test: what it is given, and what `script` answers with. */
interface Scripted extends ProxyTransport {
  readonly requests: ProxyRequest[]
  /** Settles when the first request has been given. */
  readonly sent: Promise<void>
}

function scripted(
  script: (request: ProxyRequest, attempt: number) => ProxyResponse | Promise<ProxyResponse>,
): Scripted {
  const requests: ProxyRequest[] = []
  const sent = Promise.withResolvers<void>()
  return {
    requests,
    sent: sent.promise,
    send: async request => {
      requests.push(request)
      sent.resolve()
      return script(request, requests.length)
    },
  }
}

function reply(status: number, body: string | null = '', headers: ProxyHeaders = {}): ProxyResponse {
  return { status, headers, body: body === null ? null : Readable.from([Buffer.from(body)]) }
}

/** A transport's answer that never comes: it fails once the attempt is aborted. */
function silence(request: ProxyRequest): Promise<never> {
  return new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
  })
}

const A = 'http://a.internal'
const B = 'http://b.internal'
const C = 'http://c.internal'

async function bytesOf(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer())
}

describe('forward()', () => {
  describe('what the client gets back', () => {
    it('sends a gzip answer on untouched, with its coding and its length', async () => {
      const gz = gzipSync('hello '.repeat(500))
      const up = await upstreamOf((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': gz.length })
        res.end(gz)
      })
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(new Router('/').get('/gz', () => proxy.forward()))

      const res = await app.request('/gz', { headers: { 'accept-encoding': 'gzip' } })

      expect(res.status).toBe(200)
      expect(res.headers.get('content-encoding')).toBe('gzip')
      expect(res.headers.get('content-length')).toBe(String(gz.length))
      expect((await bytesOf(res)).equals(gz)).toBe(true)
    })

    it('keeps the upstream content-length of a HEAD on a GET route', async () => {
      const up = await upstreamOf((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 11 })
        res.end()
      })
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(new Router('/').get('/h', () => proxy.forward()))

      const res = await app.request('/h', { method: 'HEAD' })

      expect(res.status).toBe(200)
      expect(res.headers.get('content-length')).toBe('11')
      expect(await res.text()).toBe('')
      expect(up.requests.map(received => received.method)).toEqual(['HEAD'])
    })

    it('keeps the upstream content-length of a HEAD on an explicit HEAD route', async () => {
      const up = await upstreamOf((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 11 })
        res.end()
      })
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(new Router('/').head('/h', () => proxy.forward()))

      const res = await app.request('/h', { method: 'HEAD' })

      expect(res.status).toBe(200)
      expect(res.headers.get('content-length')).toBe('11')
      expect(await res.text()).toBe('')
    })

    it('keeps the content-length of a 304 that names no content type, as sent', async () => {
      const transport = scripted(() => reply(304, null, { 'content-length': '99', etag: '"a"' }))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').get('/n', () => proxy.forward()))

      const res = await app.request('/n')

      expect(res.status).toBe(304)
      expect(res.headers.get('content-length')).toBe('99')
      expect(res.headers.get('content-type')).toBe(null)
      expect(res.headers.get('etag')).toBe('"a"')
    })

    it('lets go of the body of an upstream GET that answers a HEAD, and keeps its headers', async () => {
      const endless = new Readable({ read() {} })
      const closed = once(endless, 'close')
      const transport = scripted(() => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream', etag: '"a"' },
        body: endless,
      }))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').head('/h', () => proxy.forward({ method: 'GET' })))

      const res = await app.request('/h', { method: 'HEAD' })
      await closed

      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/event-stream')
      expect(res.headers.get('etag')).toBe('"a"')
      expect(await res.text()).toBe('')
    })

    it.each([204, 205, 304])('waits a second at most for the end of the body of a %d', async status => {
      const endless = new Readable({ read() {} })
      const transport = scripted(() => ({ status, headers: {}, body: endless }))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').get('/n', () => proxy.forward()))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const res = await app.request('/n')
      expect(res.status).toBe(status)
      await vi.advanceTimersByTimeAsync(1 * Second - 1)
      expect(endless.destroyed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)

      expect(endless.destroyed).toBe(true)
    })

    it.each([
      ['HEAD', 200],
      ['GET', 204],
      ['GET', 304],
    ])('keeps the connection of a %s answered with a %d for the next request', async (method, status) => {
      const ports: (number | undefined)[] = []
      const up = await upstreamOf((req, res) => {
        ports.push(req.socket.remotePort)
        // Node keeps no connection whose HEAD was answered with no length.
        res.writeHead(status, status === 200 ? { 'content-length': 5 } : {})
        res.end()
      })
      const proxy = proxyOf({ upstream: up.origin, transport: httpTransportOf({ agent: { maxSockets: 1 } }) })
      const app = await serve(new Router('/').get('/k', () => proxy.forward()))

      const first = await app.request('/k', { method })
      const second = await app.request('/k', { method })

      expect([first.status, second.status]).toEqual([status, status])
      expect(ports).toHaveLength(2)
      expect(ports[0]).toBeTypeOf('number')
      expect(ports[1]).toBe(ports[0])
    })

    it('passes a redirect on without following it', async () => {
      const up = await upstreamOf((_req, res) => {
        res.writeHead(302, { location: '/v2/elsewhere' })
        res.end()
      })
      const proxy = proxyOf({ upstream: `${up.origin}/v2` })
      const app = await serve(new Router('/').get('/r', () => proxy.forward()))

      const res = await app.request('/r')

      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/v2/elsewhere')
      expect(up.requests).toHaveLength(1)
    })

    it('answers a GET with its own empty body, not the length the HEAD declared, when the call forwards it as a HEAD', async () => {
      const up = await upstreamOf((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 7 })
        res.end(req.method === 'HEAD' ? undefined : 'content')
      })
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(new Router('/').get('/g', () => proxy.forward({ method: 'HEAD' })))

      const res = await app.request('/g')

      expect(up.requests.map(received => received.method)).toEqual(['HEAD'])
      expect(res.status).toBe(200)
      expect(res.headers.get('content-length')).toBe('0')
      expect(await res.text()).toBe('')
    })

    it('keeps the content-length of a HEAD whose answer a transport hands over with no body', async () => {
      const transport = scripted(() => reply(200, null, { 'content-type': 'text/plain', 'content-length': '12' }))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').get('/h', () => proxy.forward()))

      const res = await app.request('/h', { method: 'HEAD' })

      expect(res.status).toBe(200)
      expect(res.headers.get('content-length')).toBe('12')
    })

    it.each([99, 600, 1000, 200.5])('answers 502 for a transport that answers with the status %d', async status => {
      const answer = reply(status, 'odd')
      const transport = scripted(() => answer)
      const proxy = proxyOf({ upstream: A, transport })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/s', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/s')

      expect(res.status).toBe(502)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrHTTPBadGateway)
      expect((answer.body as Readable).destroyed).toBe(true)
    })

    it('answers an upstream error status as the answer, not as a failure', async () => {
      const up = await upstreamOf((_req, res) => {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('upstream broke')
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/e', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/e')

      expect(res.status).toBe(500)
      expect(await res.text()).toBe('upstream broke')
      expect(caught).toEqual([])
    })
  })

  describe('the body it sends', () => {
    it("sends the client's body as it arrives from a route that reads it as a stream", async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .post('/s')
          .body('stream')
          .handler(() => proxy.forward()),
      )

      const res = await app.request('/s', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
      })

      expect(await res.text()).toBe('ok')
      expect(up.requests).toHaveLength(1)
      expect(up.requests[0]!.body.toString()).toBe('hello')
      expect(up.requests[0]!.headers['content-type']).toBe('text/plain')
    })

    it('sends the bytes of a route that buffers its body, with their length', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .post('/b')
          .body('buffer')
          .handler(() => proxy.forward()),
      )

      const res = await app.request('/b', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
      })

      expect(await res.text()).toBe('ok')
      expect(up.requests[0]!.body.toString()).toBe('hello')
      expect(up.requests[0]!.headers['content-length']).toBe('5')
      expect(up.requests[0]!.headers['transfer-encoding']).toBe(undefined)
    })

    it('refuses a body the route parsed, and reaches no upstream', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').post('/p').handler(() => proxy.forward()),
        configure,
      )

      const res = await app.request('/p', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      })

      expect(res.status).toBe(500)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrConfiguration)
      expect(up.requests).toEqual([])
    })

    it('refuses a body a parse-mode validator turned into bytes, and reaches no upstream', async () => {
      const bytes: StandardSchemaV1<unknown, Uint8Array> = {
        '~standard': { version: 1, vendor: 'test', validate: () => ({ value: new Uint8Array([1, 2, 3]) }) },
      }
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/')
          .post('/v')
          .schema({ body: bytes })
          .handler(() => proxy.forward()),
        configure,
      )

      const res = await app.request('/v', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      })

      expect(res.status).toBe(500)
      expect(caught[0]).toBeInstanceOf(ErrConfiguration)
      expect(up.requests).toEqual([])
    })

    it('sends no body and no framing for a DELETE of a stream route that names a type and carries none', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .delete('/d')
          .body('stream')
          .handler(() => proxy.forward()),
      )

      const res = await app.request('/d', { method: 'DELETE', headers: { 'content-type': 'application/json' } })

      expect(await res.text()).toBe('ok')
      expect(up.requests).toHaveLength(1)
      expect(up.requests[0]!.body.length).toBe(0)
      expect(up.requests[0]!.headers['content-length']).toBe(undefined)
      expect(up.requests[0]!.headers['transfer-encoding']).toBe(undefined)
    })

    it('declares a length of 0 for a POST of a stream route that carries no body', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .post('/p')
          .body('stream')
          .handler(() => proxy.forward()),
      )

      const res = await app.request('/p', { method: 'POST' })

      expect(await res.text()).toBe('ok')
      expect(up.requests[0]!.headers['content-length']).toBe('0')
      expect(up.requests[0]!.body.length).toBe(0)
    })

    it('refuses a stream the handler read from and released, and reaches no upstream', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/')
          .post('/r')
          .body('stream')
          .handler(async ctx => {
            const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
            await reader.read()
            reader.releaseLock()
            return proxy.forward()
          }),
        configure,
      )

      const res = await app.request('/r', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'abcdef',
      })

      expect(res.status).toBe(500)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrRequestBodyConsumed)
      expect(up.requests).toEqual([])
    })

    it('sends the body of a call in place of the request, with its length', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .post('/c')
          .handler(() =>
            proxy.forward({ body: JSON.stringify({ a: 1 }), headers: { 'content-type': 'application/json' } }),
          ),
      )

      const res = await app.request('/c', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'ignored',
      })

      expect(await res.text()).toBe('ok')
      expect(up.requests[0]!.body.toString()).toBe('{"a":1}')
      expect(up.requests[0]!.headers['content-type']).toBe('application/json')
      expect(up.requests[0]!.headers['content-length']).toBe('7')
    })

    it.each<[string, () => ForwardOptions['body'], string, string | undefined]>([
      ['bytes', () => new TextEncoder().encode('own'), 'own', '3'],
      ['a web stream', () => new Blob(['own']).stream(), 'own', undefined],
      ['null', () => null, '', '0'],
    ])('sends %s given to a call in place of the request', async (_name, body, received, length) => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .post('/c')
          .body('stream')
          .handler(() => proxy.forward({ body: body() })),
      )

      const res = await app.request('/c', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'ignored',
      })

      expect(await res.text()).toBe('ok')
      expect(up.requests[0]!.body.toString()).toBe(received)
      expect(up.requests[0]!.headers['content-length']).toBe(length)
      expect(up.requests[0]!.headers['content-type']).toBe(undefined)
    })

    it('refuses a body whose content-length is not a number, and reaches no upstream', async () => {
      const transport = scripted(() => reply(200))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(
        new Router('/')
          .post('/c')
          .body('stream')
          .handler(() => proxy.forward()),
      )

      const res = await app.request('/c', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-length': 'seven' },
        body: 'payload',
      })

      expect(res.status).toBe(400)
      expect(transport.requests).toEqual([])
    })

    it.each([
      ['an object', { a: 1 }, {}],
      ['a body on a GET', 'text', { method: 'GET' }],
    ])('refuses %s given to a call as a mistake of the application, not of the upstream', async (_name, body, rest) => {
      const transport = scripted(() => reply(200))
      const proxy = proxyOf({ upstream: A, transport })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').delete('/c', () => proxy.forward({ ...rest, body: body as string })),
        configure,
      )

      const res = await app.request('/c', { method: 'DELETE' })

      expect(res.status).toBe(500)
      expect(caught[0]).toBeInstanceOf(ErrConfiguration)
      expect(transport.requests).toEqual([])
    })

    it('answers with why the upload was refused when the transport fails with an error of its own', async () => {
      // As `fetch` does: it reads the body, and rejects with a TypeError whatever the body failed with.
      const transport = scripted(async request => {
        await new Response(request.body as ReadableStream<Uint8Array>).arrayBuffer().catch(() => undefined)
        throw new TypeError('fetch failed')
      })
      const proxy = proxyOf({ upstream: A, transport })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/')
          .post('/u')
          .bodyLimit(4)
          .body('stream')
          .handler(() => proxy.forward()),
        configure,
      )

      const res = await app.request('/u', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('five!'))
            controller.close()
          },
        }),
        duplex: 'half',
      } as RequestInit)

      expect(res.status).toBe(413)
      expect(caught[0]).toBeInstanceOf(ErrHTTPContentTooLarge)
    })

    it('sends a body decompression() decoded without its content-encoding', async () => {
      const up = await upstreamOf(answerOk)
      const proxy = proxyOf({ upstream: up.origin })
      const app = await serve(
        new Router('/')
          .post('/d')
          .body('stream')
          .handler(() => proxy.forward()),
        built => built.use(decompression()),
      )

      const res = await app.request('/d', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: gzipSync('{"a":1}'),
      })

      expect(await res.text()).toBe('ok')
      expect(up.requests[0]!.body.toString()).toBe('{"a":1}')
      expect(up.requests[0]!.headers['content-encoding']).toBe(undefined)
    })

    it('forwards a request no route matched from a handler of the not-found error', async () => {
      const up = await upstreamOf(answerWith('from the upstream'))
      const proxy = proxyOf({ upstream: up.origin })

      @Catch(ErrHTTPNotFound)
      class Fallback implements ErrorHandler<ErrHTTPNotFound> {
        handle(): Responder {
          return proxy.forward()
        }
      }

      const app = await serve(
        new Router('/known').get('/x', () => 'known'),
        built => built.errorHandling(e => e.globalHandlers(Fallback)),
      )

      const got = await app.request('/anywhere?a=1')
      const posted = await app.request('/elsewhere', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'payload',
      })

      expect(await got.text()).toBe('from the upstream')
      expect(await posted.text()).toBe('from the upstream')
      expect(up.requests.map(received => [received.method, received.target, received.body.toString()])).toEqual([
        ['GET', '/anywhere?a=1', ''],
        ['POST', '/elsewhere', 'payload'],
      ])
    })

    it('does not forward a request whose route timed out: its handler of the timeout fails, and reaches no upstream', async () => {
      const transport = scripted(() => reply(200, 'from the upstream'))
      const proxy = proxyOf({ upstream: A, transport })
      const reached = Promise.withResolvers<void>()

      @Catch(ErrHTTP)
      class Fallback implements ErrorHandler<ErrHTTP> {
        handle(): Responder {
          return proxy.forward()
        }
      }

      const app = await serve(
        new Router('/')
          .get('/slow')
          .timeout(5 * Second)
          .handler(() => {
            reached.resolve()
            return new Promise<string>(() => undefined)
          }),
        built => built.errorHandling(e => e.globalHandlers(Fallback)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = app.request('/slow')
      await reached.promise
      await vi.advanceTimersByTimeAsync(5 * Second)
      const res = await pending

      expect(res.status).toBe(503)
      expect(transport.requests).toEqual([])
    })

    it('forwards a request from a handler of what an onSend hook threw over the first answer', async () => {
      const transport = scripted(() => reply(200, 'from the upstream'))
      const proxy = proxyOf({ upstream: A, transport })
      let sends = 0

      @Catch(ErrHTTPNotFound)
      class Fallback implements ErrorHandler<ErrHTTPNotFound> {
        handle(): Responder {
          return proxy.forward()
        }
      }

      const app = await serve(
        new Router('/')
          .onSend((_ctx, payload) => {
            if (++sends === 1) {
              throw new ErrHTTPNotFound()
            }
            return payload
          })
          .get('/x', () => 'taken back'),
        built => built.errorHandling(e => e.globalHandlers(Fallback)),
      )

      const res = await app.request('/x')

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('from the upstream')
      expect(transport.requests).toHaveLength(1)
    })

    it.each(['stream', 'buffer'] as const)(
      "forwards the body of a '%s' route from a handler of what a hook threw before the route read it",
      async mode => {
        const up = await upstreamOf(answerWith('from the upstream'))
        const proxy = proxyOf({ upstream: up.origin })

        @Catch(ErrHTTPNotFound)
        class Fallback implements ErrorHandler<ErrHTTPNotFound> {
          handle(): Responder {
            return proxy.forward()
          }
        }

        const app = await serve(
          new Router('/')
            .onRequest(() => {
              throw new ErrHTTPNotFound()
            })
            .post('/p')
            .body(mode)
            .handler(() => 'unreached'),
          built => built.errorHandling(e => e.globalHandlers(Fallback)),
        )

        const res = await app.request('/p', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'payload',
        })

        expect(res.status).toBe(200)
        expect(await res.text()).toBe('from the upstream')
        expect(up.requests.map(received => received.body.toString())).toEqual(['payload'])
      },
    )

    it('refuses to forward without it a body with no type, from a handler of the refusal of the route', async () => {
      const transport = scripted(() => reply(200))
      const proxy = proxyOf({ upstream: A, transport })

      @Catch(ErrHTTPUnsupportedMediaType)
      class Fallback implements ErrorHandler<ErrHTTPUnsupportedMediaType> {
        handle(): Responder {
          return proxy.forward()
        }
      }

      const app = await serve(
        new Router('/').post('/p', () => 'unreached'),
        built => built.errorHandling(e => e.globalHandlers(Fallback)),
      )

      const res = await app.request('/p', {
        method: 'POST',
        headers: { 'content-length': '7' },
        body: new TextEncoder().encode('payload'),
      })

      expect(res.status).toBe(500)
      expect(transport.requests).toEqual([])
    })
  })

  it("drops the upstream's CORS headers for a request no route matched, which a server-wide cors() covers", async () => {
    const transport = scripted(() =>
      reply(200, 'body', { 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }),
    )
    const proxy = proxyOf({ upstream: A, transport })

    @Catch(ErrHTTPNotFound)
    class Fallback implements ErrorHandler<ErrHTTPNotFound> {
      handle(): Responder {
        return proxy.forward()
      }
    }

    const app = await serve(
      new Router('/known').get('/x', () => 'known'),
      built => built.use(cors(c => c.origins('https://app.example'))).errorHandling(e => e.globalHandlers(Fallback)),
    )

    const res = await app.request('/anywhere', { headers: { origin: 'https://evil.example' } })

    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe(null)
    expect(res.headers.get('access-control-allow-credentials')).toBe(null)
  })

  describe('Max-Forwards', () => {
    it('answers an OPTIONS with no hops left itself, and sends one that has some on with one less', async () => {
      const transport = scripted(() => reply(200, null))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').options('/o', () => proxy.forward()).get('/o', () => proxy.forward()))

      const spent = await app.request('/o', { method: 'OPTIONS', headers: { 'max-forwards': '0' } })
      expect(spent.status).toBe(204)
      expect(transport.requests).toEqual([])

      await app.request('/o', { method: 'OPTIONS', headers: { 'max-forwards': '3' } })
      await app.request('/o', { headers: { 'max-forwards': '3' } })
      expect(transport.requests.map(request => request.headers['max-forwards'])).toEqual(['2', '3'])
    })

    it.each([
      ['10000000000000000', '9999999999999999'],
      ['1000000000000000000000000', '999999999999999999999999'],
    ])('takes exactly one off %s', async (limit, left) => {
      const transport = scripted(() => reply(200, null))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').options('/o', () => proxy.forward()))

      await app.request('/o', { method: 'OPTIONS', headers: { 'max-forwards': limit } })

      expect(transport.requests.map(request => request.headers['max-forwards'])).toEqual([left])
    })
  })

  describe('where it sends the request', () => {
    it.each<[string, ForwardOptions, string]>([
      ['the path and the query of the request', {}, '/from?a=1&a=2'],
      ['a path written as text', { path: '/v2/x' }, '/v2/x?a=1&a=2'],
      ['a path written as segments', { path: ['v2', 'a/b'] }, '/v2/a%2Fb?a=1&a=2'],
      ['a query written as text', { query: 'b=2' }, '/from?b=2'],
      ['a query written as an object', { query: { b: 'x y' } }, '/from?b=x+y'],
      ['a query written as URLSearchParams', { query: new URLSearchParams([['b', '2']]) }, '/from?b=2'],
      ['no query', { query: '' }, '/from'],
    ])('sends %s', async (_name, options, target) => {
      const transport = scripted(() => reply(200))
      const proxy = proxyOf({ upstream: `${A}/base`, transport })
      const app = await serve(new Router('/').get('/from', () => proxy.forward(options)))

      await app.request('/from?a=1&a=2')

      expect(transport.requests.map(request => request.url.href)).toEqual([`${A}/base${target}`])
    })
  })

  describe('an answer a transport hands over as a web stream', () => {
    /** A web stream of `chunks` that stays open after them, and whether it was cancelled. */
    function openStream(...chunks: string[]) {
      const cancelled = Promise.withResolvers<void>()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(new TextEncoder().encode(chunk))
          }
        },
        cancel: () => cancelled.resolve(),
      })
      return { body, cancelled: cancelled.promise }
    }

    it.each([undefined, false] as const)('sends it whole, with an idleTimeout of %s', async idleTimeout => {
      const transport = scripted(() => ({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: new Blob(['web']).stream(),
      }))
      const proxy = proxyOf({ upstream: A, transport, ...(idleTimeout !== undefined && { idleTimeout }) })
      const app = await serve(new Router('/').get('/w', () => proxy.forward()))

      const res = await app.request('/w')

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('web')
    })

    it('cancels one a retry leaves behind', async () => {
      const refused = openStream('busy')
      const transport = scripted((_request, attempt) =>
        attempt === 1 ? { status: 503, headers: {}, body: refused.body } : reply(200, 'fine'),
      )
      const proxy = proxyOf({ upstream: A, transport, retry: { backoff: 0 } })
      const app = await serve(new Router('/').get('/w', () => proxy.forward()))

      const res = await app.request('/w')
      await refused.cancelled

      expect(await res.text()).toBe('fine')
    })

    it('cancels one under a status that has no body', async () => {
      const unwanted = openStream('extra')
      const transport = scripted(() => ({ status: 204, headers: {}, body: unwanted.body }))
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').get('/w', () => proxy.forward()))

      const res = await app.request('/w')
      await unwanted.cancelled

      expect(res.status).toBe(204)
    })
  })

  it('sends a live event stream on with idleTimeout: false', async () => {
    const transport = scripted(() => reply(200, 'data: 1\n\n', { 'content-type': 'text/event-stream' }))
    const proxy = proxyOf({ upstream: A, transport, idleTimeout: false })
    const app = await serve(new Router('/').get('/events', () => proxy.forward()))

    const res = await app.request('/events')

    expect(await res.text()).toBe('data: 1\n\n')
  })

  describe('rewriteResponse', () => {
    it.each<[string, ProxyResponse['body'], string]>([
      ['a web stream', new Blob(['web']).stream(), 'web'],
      ['no body', null, ''],
    ])('sends %s a hook returns, and lets go of the upstream body', async (_name, body, received) => {
      const original = new Readable({ read() {} })
      const closed = once(original, 'close')
      const transport = scripted(() => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: original }))
      const proxy = proxyOf({ upstream: A, transport, rewriteResponse: response => ({ ...response, body }) })
      const app = await serve(new Router('/').get('/r', () => proxy.forward()))

      const res = await app.request('/r')

      expect(await res.text()).toBe(received)
      await closed
    })

    it('lets go of the answer when the route timed out while the hook ran', async () => {
      const original = new Readable({ read() {} })
      const closed = once(original, 'close')
      const running = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const transport = scripted(() => ({ status: 200, headers: {}, body: original }))
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: async response => {
          running.resolve()
          await held.promise
          return response
        },
      })
      const app = await serve(
        new Router('/')
          .get('/r')
          .timeout(5 * Second)
          .handler(() => proxy.forward()),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = app.request('/r')
      await running.promise
      await vi.advanceTimersByTimeAsync(5 * Second)
      const res = await pending
      held.resolve()
      await closed

      expect(res.status).toBe(503)
    })

    it('sends the body of the answer a hook returns, without the length of the upstream, and lets go of the upstream body', async () => {
      const original = Readable.from([Buffer.from('original-body')])
      const transport = scripted(() => ({
        status: 200,
        headers: { 'content-type': 'text/plain', 'content-length': '13' },
        body: original,
      }))
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: response => ({ ...response, body: Readable.from([Buffer.from('new')]) }),
      })
      const app = await serve(new Router('/').get('/r', () => proxy.forward()))

      const res = await app.request('/r')

      expect(await res.text()).toBe('new')
      expect(res.headers.get('content-length')).not.toBe('13')
      expect(original.destroyed).toBe(true)
    })

    it('drops the length a hook gives with a new body, in any case of its name', async () => {
      const transport = scripted(() =>
        reply(200, 'original-body', { 'content-type': 'text/plain', 'content-length': '13' }),
      )
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: response => ({
          ...response,
          headers: { 'content-type': 'text/plain', 'Content-Length': '13' },
          body: Readable.from([Buffer.from('new')]),
        }),
      })
      const app = await serve(new Router('/').get('/r', () => proxy.forward()))

      const res = await app.request('/r')

      expect(await res.text()).toBe('new')
      expect(res.headers.get('content-length')).not.toBe('13')
    })

    it('drops the length of a stream of events, in any case of its names', async () => {
      const transport = scripted(() =>
        reply(200, 'data: 1\n\n', { 'Content-Type': 'text/event-stream', 'Content-Length': '99' }),
      )
      const proxy = proxyOf({ upstream: A, transport })
      const app = await serve(new Router('/').get('/events', () => proxy.forward()))

      const res = await app.request('/events')

      expect(await res.text()).toBe('data: 1\n\n')
      expect(res.headers.get('content-length')).toBe(null)
    })

    it('sends a call hook in place of the one of the proxy', async () => {
      const transport = scripted(() => reply(200, 'body'))
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: response => ({ ...response, status: 201 }),
      })
      const options: ForwardOptions = { rewriteResponse: response => ({ ...response, status: 202 }) }
      const app = await serve(new Router('/').get('/r', () => proxy.forward(options)))

      expect((await app.request('/r')).status).toBe(202)
    })

    it('hands the error a hook throws to the error handlers as it is, and destroys the upstream body', async () => {
      class ErrHook extends Error {}
      const thrown = new ErrHook('hook')
      const answer = reply(200, 'body')
      const transport = scripted(() => answer)
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: () => {
          throw thrown
        },
      })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/r', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/r')

      expect(res.status).toBe(500)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBe(thrown)
      expect((answer.body as Readable).destroyed).toBe(true)
    })

    it('answers 502 for a hook that returns a status that cannot be sent, and destroys the body', async () => {
      const answer = reply(200, 'body')
      const transport = scripted(() => answer)
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: response => ({ ...response, status: 700 }),
      })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/r', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/r')

      expect(res.status).toBe(502)
      expect(caught[0]).toBeInstanceOf(ErrHTTPBadGateway)
      expect((answer.body as Readable).destroyed).toBe(true)
    })

    it('raises nothing unhandled when the upstream resets while an asynchronous hook still runs', async () => {
      const unhandled: unknown[] = []
      const record = (err: unknown): void => void unhandled.push(err)
      process.on('uncaughtException', record)
      process.on('unhandledRejection', record)
      onTestFinished(() => {
        process.off('uncaughtException', record)
        process.off('unhandledRejection', record)
      })

      const answer = new Readable({ read: () => undefined })
      answer.push(Buffer.from('first'))
      const hooked = Promise.withResolvers<void>()
      const resumed = Promise.withResolvers<void>()
      const transport = scripted(() => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: answer }))
      const proxy = proxyOf({
        upstream: A,
        transport,
        rewriteResponse: async response => {
          hooked.resolve()
          await resumed.promise
          return response
        },
      })
      const app = await serve(new Router('/').get('/r', () => proxy.forward()))

      const pending = app.request('/r')
      await hooked.promise
      answer.destroy(new Error('reset'))
      // Everything an unhandled `error` event sets off is a tick of the event loop away.
      await new Promise(resolve => setImmediate(resolve))
      resumed.resolve()

      const res = await pending
      await res.text().catch(() => undefined)
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).toEqual([])
    })
  })

  describe('what fails', () => {
    it('answers 502 for an upstream that refuses the connection, and names it nowhere', async () => {
      const up = await refusedUpstream()
      const proxy = proxyOf({ upstream: up.origin })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/x', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/x')
      const host = new URL(up.origin).host

      expect(res.status).toBe(502)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrHTTPBadGateway)
      expect(caught[0]!.message).not.toContain(host)
      expect(await res.text()).not.toContain(host)
    })

    it('answers 502 for an upstream that resets the connection, and names it nowhere', async () => {
      const up = await upstreamOf((req, res) => {
        res.socket?.destroy()
        req.resume()
      })
      const proxy = proxyOf({ upstream: up.origin })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/x', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/x')
      const host = new URL(up.origin).host

      expect(res.status).toBe(502)
      expect(caught[0]).toBeInstanceOf(ErrHTTPBadGateway)
      expect(caught[0]!.message).not.toContain(host)
      expect(await res.text()).not.toContain(host)
    })

    it('answers 504 for an upstream that is silent for the timeout, and names it nowhere', async () => {
      const transport = scripted(silence)
      const proxy = proxyOf({ upstream: A, transport, timeout: 5 * Second })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/x', () => proxy.forward()),
        configure,
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = app.request('/x')
      await transport.sent
      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(caught).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      const res = await pending

      expect(res.status).toBe(504)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrHTTPGatewayTimeout)
      expect(caught[0]!.message).not.toContain('a.internal')
      expect(await res.text()).not.toContain('a.internal')
    })

    it('logs a failed forward once at error level, with the origin of the upstream and no path or query', async () => {
      const up = await refusedUpstream()
      const proxy = proxyOf({ upstream: `${up.origin}/v2` })
      const logger = capturing()
      const app = await serve(
        new Router('/').get('/*', () => proxy.forward()),
        built => built.logger(b => b.use(logger)),
      )

      const res = await app.request('/secret/path?token=abc')

      expect(res.status).toBe(502)
      expect(logger.error).toHaveBeenCalledTimes(1)
      const [fields] = logger.error.mock.calls[0] as [{ upstream: string; attempt: number; err: unknown }]
      expect(fields.upstream).toBe(up.origin)
      expect(fields.attempt).toBe(1)
      expect(fields.err).toBeInstanceOf(ErrHTTPBadGateway)
      expect(JSON.stringify({ ...fields, err: undefined })).not.toMatch(/secret|token|v2/)
    })

    it('does not log an upload the client failed as a failure of the proxy', async () => {
      const transport = scripted(async request => {
        // Reading the upload is what fails once it goes over the limit.
        for await (const _chunk of request.body as ReadableStream<Uint8Array>) {
          // read to the end, or to its failure
        }
        return reply(200)
      })
      const proxy = proxyOf({ upstream: A, transport })
      const logger = capturing()
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/')
          .post('/up')
          .bodyLimit(10)
          .body('stream')
          .handler(() => proxy.forward()),
        built => configure(built).logger(b => b.use(logger)),
      )
      const upload = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(8))
          controller.enqueue(new Uint8Array(8))
          controller.close()
        },
      })

      const res = await app.request('/up', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: upload,
        duplex: 'half',
      })

      expect(res.status).toBe(413)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrHTTPContentTooLarge)
      expect(logger.error).not.toHaveBeenCalled()
    })

    it('answers 500, not 502, for a pick that returns an upstream it was not given, and sends nothing', async () => {
      const transport = scripted(() => reply(200))
      const proxy = proxyOf({ upstream: [A, B], transport, pick: () => 'http://evil.internal' })
      const { caught, configure } = catching()
      const app = await serve(
        new Router('/').get('/x', () => proxy.forward()),
        configure,
      )

      const res = await app.request('/x')

      expect(res.status).toBe(500)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBeInstanceOf(ErrConfiguration)
      expect(transport.requests).toEqual([])
    })
  })

  describe('several upstreams', () => {
    it('alternates between two upstreams', async () => {
      const a = await upstreamOf(answerWith('a'))
      const b = await upstreamOf(answerWith('b'))
      const proxy = proxyOf({ upstream: [a.origin, b.origin] })
      const app = await serve(new Router('/').get('/x', () => proxy.forward()))

      const answers: string[] = []
      for (let call = 0; call < 5; call++) {
        answers.push(await (await app.request('/x')).text())
      }

      expect(answers).toEqual(['a', 'b', 'a', 'b', 'a'])
      expect([a.requests.length, b.requests.length]).toEqual([3, 2])
    })

    it('gives pick the upstreams as written, and on a retry only those not tried yet', async () => {
      const transport = scripted(() => reply(503))
      const written = [`${A}/v2/`, B, C]
      const given: (readonly string[])[] = []
      const proxy = proxyOf({
        upstream: written,
        transport,
        retry: { maxAttempts: 3, backoff: 0 },
        pick: (_ctx, upstreams) => {
          given.push([...upstreams])
          return upstreams[0]!
        },
      })
      const app = await serve(new Router('/').get('/x', () => proxy.forward()))

      const res = await app.request('/x')

      expect(res.status).toBe(503)
      expect(given).toEqual([written, [B, C], [C]])
      expect(transport.requests.map(request => request.url.host)).toEqual(['a.internal', 'b.internal', 'c.internal'])
    })

    it('skips the upstream already tried when another request has moved the turn back to it', async () => {
      const first = Promise.withResolvers<ProxyResponse>()
      const transport = scripted((_request, attempt) => (attempt === 1 ? first.promise : reply(200, 'fine')))
      const proxy = proxyOf({ upstream: [A, B], transport, retry: { backoff: 0 } })
      const app = await serve(new Router('/').get('/x', () => proxy.forward()))

      const retried = app.request('/x')
      await transport.sent
      await app.request('/x')
      first.reject(new Error('refused'))
      const res = await retried

      expect(res.status).toBe(200)
      expect(transport.requests.map(request => request.url.origin)).toEqual([A, B, B])
    })

    it('sends to the upstream a pick chose', async () => {
      const transport = scripted(() => reply(200))
      const proxy = proxyOf({ upstream: [A, B], transport, pick: async (_ctx, upstreams) => upstreams[1]! })
      const app = await serve(new Router('/').get('/x', () => proxy.forward()))

      await app.request('/x')
      await app.request('/x')

      expect(transport.requests.map(request => request.url.host)).toEqual(['b.internal', 'b.internal'])
    })
  })

  describe('close()', () => {
    it('leaves a transport it was given open', async () => {
      const close = vi.fn(async () => undefined)
      const transport: ProxyTransport = { send: async () => reply(200), close }
      const proxy = createProxy({ upstream: A, transport })

      await proxy.close()

      expect(close).not.toHaveBeenCalled()
    })

    it('closes the connections of the transport it created', async () => {
      const connections: { closed: boolean }[] = []
      const closed = Promise.withResolvers<void>()
      const server = createServer(answerOk)
      server.on('connection', socket => {
        const connection = { closed: false }
        connections.push(connection)
        socket.once('close', () => {
          connection.closed = true
          closed.resolve()
        })
      })
      await new Promise<void>(resolve => server.listen(0, 'localhost', resolve))
      onTestFinished(() => {
        server.closeAllConnections()
        server.close()
      })
      const proxy = createProxy({ upstream: `http://localhost:${(server.address() as AddressInfo).port}` })
      const app = await serve(new Router('/').get('/x', () => proxy.forward()))

      expect(await (await app.request('/x')).text()).toBe('ok')
      expect(connections).toEqual([{ closed: false }])

      await proxy.close()
      await closed.promise

      expect(connections).toEqual([{ closed: true }])
    })
  })
})

describe('timeout', () => {
  /** A request body the test feeds chunk by chunk, and a transport that settles once it has taken the whole upload. */
  function upload() {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: c => {
        controller = c
      },
    })
    const taken: PromiseWithResolvers<void>[] = Array.from({ length: 5 }, () => Promise.withResolvers<void>())
    const transport = scripted(async request => {
      const reader = (request.body as ReadableStream<Uint8Array>).getReader()
      const aborted = silence(request)
      for (let index = 0; ; index++) {
        // A transport gives up on a request once its signal aborts.
        const { done } = await Promise.race([reader.read(), aborted])
        if (done) {
          return reply(200, 'stored')
        }
        taken[index]!.resolve()
      }
    })
    return {
      body,
      taken,
      transport,
      enqueue: (chunk: string) => controller.enqueue(new TextEncoder().encode(chunk)),
      end: () => controller.close(),
    }
  }

  it('does not cut an upload that lasts longer than the timeout while each chunk comes within it', async () => {
    const { body, taken, transport, enqueue, end } = upload()
    const proxy = proxyOf({ upstream: A, transport, timeout: 5 * Second })
    const app = await serve(
      new Router('/')
        .post('/up')
        .body('stream')
        .handler(() => proxy.forward()),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.request('/up', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
      duplex: 'half',
    })
    for (let index = 0; index < 4; index++) {
      enqueue('chunk')
      await taken[index]!.promise
      await vi.advanceTimersByTimeAsync(4 * Second)
    }
    end()
    const res = await pending

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('stored')
    expect(transport.requests[0]!.signal.aborted).toBe(false)
  })

  it('puts no limit on an upload that goes on after its answer has come', async () => {
    const answered = Promise.withResolvers<void>()
    const transport = scripted(async request => {
      const reader = (request.body as ReadableStream<Uint8Array>).getReader()
      void answered.promise.then(() => reader.read())
      return { status: 200, headers: {}, body: new Readable({ read() {} }) }
    })
    const proxy = proxyOf({ upstream: A, transport, timeout: 5 * Second, idleTimeout: false })
    const app = await serve(
      new Router('/')
        .post('/up')
        .body('stream')
        .handler(() => proxy.forward()),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const res = await app.request('/up', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: 'late',
    })
    answered.resolve()
    await vi.advanceTimersByTimeAsync(60 * Second)

    expect(res.status).toBe(200)
    expect(transport.requests[0]!.signal.aborted).toBe(false)
    await res.body?.cancel()
  })

  it('answers 504 for an upload that stops for the timeout', async () => {
    const { body, taken, transport, enqueue } = upload()
    const proxy = proxyOf({ upstream: A, transport, timeout: 5 * Second })
    const { caught, configure } = catching()
    const app = await serve(
      new Router('/')
        .post('/up')
        .body('stream')
        .handler(() => proxy.forward()),
      configure,
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.request('/up', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
      duplex: 'half',
    })
    enqueue('chunk')
    await taken[0]!.promise
    await vi.advanceTimersByTimeAsync(5 * Second - 1)
    expect(transport.requests[0]!.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const res = await pending

    expect(res.status).toBe(504)
    expect(caught[0]).toBeInstanceOf(ErrHTTPGatewayTimeout)
    expect(transport.requests[0]!.signal.aborted).toBe(true)
  })
})

describe('retry', () => {
  const retrying = { maxAttempts: 3, backoff: 0 }

  /** Moves the fake clock, and lets what that sets off run. */
  const advance = async (ms: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms)
  }

  it('answers one 200 for a 503 and then a 200, and lets go of the refused answer', async () => {
    const refused = reply(503, 'busy')
    const transport = scripted((_request, attempt) => (attempt === 1 ? refused : reply(200, 'fine')))
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))

    const res = await app.request('/x')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('fine')
    expect(transport.requests).toHaveLength(2)
    expect((refused.body as Readable).destroyed).toBe(true)
  })

  it('answers one 200 for a request that timed out and then a 200', async () => {
    const transport = scripted((request, attempt) => (attempt === 1 ? silence(request) : reply(200, 'fine')))
    const proxy = proxyOf({ upstream: A, transport, timeout: 5 * Second, retry: { maxAttempts: 2, backoff: 0 } })
    const { caught, configure } = catching()
    const app = await serve(
      new Router('/').get('/x', () => proxy.forward()),
      configure,
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.request('/x')
    await transport.sent
    await advance(5 * Second)
    // The wait before the second attempt is a timer of its own, set once the first has failed.
    await advance(1)
    const res = await pending

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('fine')
    expect(transport.requests).toHaveLength(2)
    expect(transport.requests[0]!.signal.aborted).toBe(true)
    expect(transport.requests[0]!.signal.reason).toBeInstanceOf(ErrHTTPGatewayTimeout)
    expect(caught).toEqual([])
  })

  it('gives the last answer to the client once the attempts are spent', async () => {
    const transport = scripted(() => reply(503, 'busy'))
    const proxy = proxyOf({ upstream: A, transport, retry: { maxAttempts: 2, backoff: 0 } })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))

    const res = await app.request('/x')

    expect(res.status).toBe(503)
    expect(await res.text()).toBe('busy')
    expect(transport.requests).toHaveLength(2)
  })

  it('throws the last failure once the attempts are spent', async () => {
    const transport = scripted(async () => {
      throw new Error('refused')
    })
    const proxy = proxyOf({ upstream: A, transport, retry: { maxAttempts: 2, backoff: 0 } })
    const { caught, configure } = catching()
    const app = await serve(
      new Router('/').get('/x', () => proxy.forward()),
      configure,
    )

    const res = await app.request('/x')

    expect(res.status).toBe(502)
    expect(caught).toHaveLength(1)
    expect(caught[0]).toBeInstanceOf(ErrHTTPBadGateway)
    expect(transport.requests).toHaveLength(2)
  })

  it('sends a POST once, whatever its answer', async () => {
    const transport = scripted(() => reply(503, 'busy'))
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const app = await serve(
      new Router('/')
        .post('/p')
        .body('buffer')
        .handler(() => proxy.forward()),
    )

    const res = await app.request('/p', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })

    expect(res.status).toBe(503)
    expect(transport.requests).toHaveLength(1)
  })

  it('sends the bytes of a buffered PUT again once the method is listed', async () => {
    const transport = scripted((_request, attempt) => (attempt === 1 ? reply(503) : reply(200, 'fine')))
    const proxy = proxyOf({ upstream: A, transport, retry: { ...retrying, methods: ['PUT'] } })
    const app = await serve(
      new Router('/')
        .put('/p')
        .body('buffer')
        .handler(() => proxy.forward()),
    )

    const res = await app.request('/p', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })

    expect(res.status).toBe(200)
    expect(transport.requests.map(request => request.body)).toEqual([
      new TextEncoder().encode('x'),
      new TextEncoder().encode('x'),
    ])
  })

  it('sends a streamed body once, even for a method that is listed', async () => {
    const transport = scripted(() => reply(503, 'busy'))
    const proxy = proxyOf({ upstream: A, transport, retry: { ...retrying, methods: ['PUT'] } })
    const app = await serve(
      new Router('/')
        .put('/p')
        .body('stream')
        .handler(() => proxy.forward()),
    )

    const res = await app.request('/p', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })

    expect(res.status).toBe(503)
    expect(transport.requests).toHaveLength(1)
  })

  it.each([
    [429, 2],
    [503, 1],
  ])('retries only the statuses it is given: after a %d it makes %d attempts', async (status, attempts) => {
    const transport = scripted(() => reply(status, 'no'))
    const proxy = proxyOf({ upstream: A, transport, retry: { maxAttempts: 2, backoff: 0, statuses: [429] } })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))

    const res = await app.request('/x')

    expect(res.status).toBe(status)
    expect(transport.requests).toHaveLength(attempts)
  })

  it('waits from half the backoff to all of it, doubles it per attempt, and stops at maxDelay', async () => {
    const transport = scripted(() => reply(503, 'busy'))
    const proxy = proxyOf({
      upstream: A,
      transport,
      retry: { maxAttempts: 4, backoff: 1 * Second, maxDelay: 3 * Second },
    })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.request('/x')
    await transport.sent
    for (const [attempt, longest] of [1 * Second, 2 * Second, 3 * Second].entries()) {
      // Up to just before the earliest moment, then one step at a time to the one the next attempt goes out at.
      await advance(longest / 2 - 1)
      expect(transport.requests).toHaveLength(attempt + 1)
      let waited = longest / 2 - 1
      while (transport.requests.length === attempt + 1 && waited < longest + 1) {
        await advance(1)
        waited++
      }
      expect(transport.requests).toHaveLength(attempt + 2)
    }
    const res = await pending

    expect(res.status).toBe(503)
    expect(transport.requests).toHaveLength(4)
  })

  it('does not retry a call that turns retries off', async () => {
    const transport = scripted(() => reply(503))
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const app = await serve(new Router('/').get('/x', () => proxy.forward({ retry: false })))

    const res = await app.request('/x')

    expect(res.status).toBe(503)
    expect(transport.requests).toHaveLength(1)
  })

  it('waits out the seconds of a Retry-After', async () => {
    const transport = scripted((_request, attempt) =>
      attempt === 1 ? reply(503, 'busy', { 'retry-after': '2' }) : reply(200, 'fine'),
    )
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.request('/x')
    await advance(2 * Second - 1)
    expect(transport.requests).toHaveLength(1)
    await advance(1)
    const res = await pending

    expect(transport.requests).toHaveLength(2)
    expect(await res.text()).toBe('fine')
  })

  it('waits out its own backoff for a Retry-After that says neither seconds nor a date', async () => {
    const transport = scripted((_request, attempt) =>
      attempt === 1 ? reply(503, 'busy', { 'retry-after': 'soon' }) : reply(200, 'fine'),
    )
    const proxy = proxyOf({ upstream: A, transport, retry: { backoff: 2 * Second } })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.request('/x')
    await transport.sent
    await advance(1 * Second - 1)
    expect(transport.requests).toHaveLength(1)
    await advance(1 * Second + 1)

    expect((await pending).status).toBe(200)
    expect(transport.requests).toHaveLength(2)
  })

  it('waits out a Retry-After written as a date', async () => {
    const transport = scripted((_request, attempt) =>
      attempt === 1
        ? reply(503, 'busy', { 'retry-after': new Date(Date.UTC(2026, 0, 1, 0, 0, 3)).toUTCString() })
        : reply(200, 'fine'),
    )
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.UTC(2026, 0, 1) })
    expect(httpDate(new Date(Date.UTC(2026, 0, 1, 0, 0, 3)).toUTCString())).toBe(Date.UTC(2026, 0, 1, 0, 0, 3))

    const pending = app.request('/x')
    await advance(3 * Second - 1)
    expect(transport.requests).toHaveLength(1)
    await advance(1)
    const res = await pending

    expect(transport.requests).toHaveLength(2)
    expect(res.status).toBe(200)
  })

  it('passes a 503 whose Retry-After is above maxDelay on with its own bytes, after one call', async () => {
    const transport = scripted(() =>
      reply(503, 'come back later', { 'retry-after': '60', 'content-type': 'text/plain' }),
    )
    const proxy = proxyOf({ upstream: A, transport, retry: { ...retrying, maxDelay: 5 * Second } })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))

    const res = await app.request('/x')

    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(await res.text()).toBe('come back later')
    expect(transport.requests).toHaveLength(1)
  })

  it('ends the wait when the client leaves, and sends nothing more', async () => {
    const refused = reply(503, 'busy', { 'retry-after': '4' })
    const transport = scripted((_request, attempt) => (attempt === 1 ? refused : reply(200, 'fine')))
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const client = new AbortController()

    const pending = app.request('/x', { signal: client.signal })
    const settled = pending.then(
      () => 'answered',
      () => 'rejected',
    )
    await advance(Second)
    expect(transport.requests).toHaveLength(1)
    client.abort()
    await advance(0)
    await advance(10 * Second)

    expect(transport.requests).toHaveLength(1)
    expect((refused.body as Readable).destroyed).toBe(true)
    await settled
  })

  it('moves to the second upstream when the first fails', async () => {
    const transport = scripted(request => {
      if (request.url.origin === A) {
        throw new Error('refused')
      }
      return reply(200, 'second')
    })
    const proxy = proxyOf({ upstream: [A, B], transport, retry: retrying })
    const app = await serve(new Router('/').get('/x', () => proxy.forward()))

    const res = await app.request('/x')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('second')
    expect(transport.requests.map(request => request.url.origin)).toEqual([A, B])
  })

  it('logs a refused answer at warn level, and no failure at error level, for a request that then succeeds', async () => {
    const transport = scripted((_request, attempt) => (attempt === 1 ? reply(503) : reply(200)))
    const proxy = proxyOf({ upstream: A, transport, retry: retrying })
    const logger = capturing()
    const app = await serve(
      new Router('/').get('/x', () => proxy.forward()),
      built => built.logger(b => b.use(logger)),
    )

    const res = await app.request('/x')

    expect(res.status).toBe(200)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })
})
