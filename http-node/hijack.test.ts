import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { Agent, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as http2Connect, constants as http2Constants } from 'node:http2'
import { connect as netConnect, type Server as NetServer, type Socket } from 'node:net'
import { pipeline } from 'node:stream'

import { newNoopLogger } from '@caffeinejs/application/logger'
import {
  type ActionResult,
  type AnyRouter,
  Catch,
  createWebApplication,
  ErrConfiguration,
  ErrHTTPContentTooLarge,
  ErrHTTPServiceUnavailable,
  type ErrorHandler,
  type IContext,
  type NodeContextPlatform,
  Router,
  type WebApplication,
} from '@caffeinejs/http'
import { KiB, MiB } from '@caffeinejs/std/bytes'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrHijackTooLate, hijack, node, type NodeAdapter } from './index.js'
import { reading } from './socket.testkit.js'

type App = WebApplication<never, never, unknown, NodeAdapter>

const apps: App[] = []

afterEach(async () => {
  // A close a failed test left waiting on a fake timer is let go first; then the clock is restored before anything
  // closes, since a fake clock never fires the close's own timers.
  if (vi.isFakeTimers()) {
    await vi.runOnlyPendingTimersAsync()
  }
  vi.useRealTimers()
  await Promise.all(apps.splice(0).map(app => app.close()))
})

async function serve(
  routes: AnyRouter,
  options: {
    settings?: object
    logger?: { error?: (...args: unknown[]) => void }
    configure?: (app: App) => App
  } = {},
): Promise<{ app: App; origin: string; port: number }> {
  const { settings = {}, logger, configure = a => a } = options
  const app = configure(
    createWebApplication({ adapter: node() })
      .logger(b => b.use({ ...newNoopLogger(), ...logger }))
      .server(() => settings as never)
      .mount(routes),
  )
  apps.push(app)

  const { address } = await app.run({ host: '127.0.0.1', port: 0 })
  return { app, origin: address.origin, port: address.port }
}

/** The names of the hooks that ran once a request had its answer, in order; `ended` resolves once the last one has. */
function traced() {
  const trace: string[] = []
  const ended = Promise.withResolvers<void>()
  const configure = (app: App): App =>
    app
      .onResponse(() => void trace.push('onResponse'))
      .onRequestAborted(() => void trace.push('onRequestAborted'))
      .onRequestEnd(() => {
        trace.push('onRequestEnd')
        ended.resolve()
      })
  return { trace, ended: ended.promise, configure }
}

/** Node's response of `ctx`, taken from Caffeine, as the HTTP/1.1 one most libraries are written for. */
function taken(ctx: IContext<object, object, object, object, object, unknown>): ServerResponse {
  return hijack(ctx).outgoing as ServerResponse
}

/** Sends the chunks of a chunked body on `socket` until `answered` settles, 32 MiB at most. */
async function upload(socket: Socket, answered: Promise<unknown>): Promise<void> {
  const size = 64 * KiB
  const chunk = `${size.toString(16)}\r\n${'x'.repeat(size)}\r\n`
  let settled = false
  void answered.then(() => (settled = true))
  for (let sent = 0; !settled && sent < 32 * MiB; sent += size) {
    if (socket.write(chunk)) {
      await new Promise(resolve => setImmediate(resolve))
    } else {
      await Promise.race([new Promise(resolve => socket.once('drain', resolve)), answered])
    }
  }
}

class ErrBoom extends Error {}

@Catch(ErrBoom)
class Conflicting implements ErrorHandler<ErrBoom> {
  handle(ctx: IContext): ActionResult {
    ctx.status(409)
    const outgoing = taken(ctx)
    outgoing.writeHead(outgoing.statusCode)
    outgoing.end('conflict')
    return undefined
  }
}

@Catch(ErrHTTPContentTooLarge)
class Refusing implements ErrorHandler<ErrHTTPContentTooLarge> {
  handle(ctx: IContext): ActionResult {
    const outgoing = taken(ctx)
    outgoing.writeHead(413, { 'content-length': '12' })
    outgoing.end('far too much')
    return undefined
  }
}

@Catch(ErrHTTPServiceUnavailable)
class TimedOut implements ErrorHandler<ErrHTTPServiceUnavailable> {
  handle(ctx: IContext): ActionResult {
    const outgoing = taken(ctx)
    outgoing.writeHead(504, { 'content-length': '8' })
    outgoing.end('too slow')
    return undefined
  }
}

describe('hijack', () => {
  it.each<[string, boolean]>([
    ['HTTP/1.1', false],
    ['HTTP/2', true],
  ])('the client gets what other code writes, and the request ends as answered, over %s', async (_protocol, http2) => {
    const { trace, ended, configure } = traced()
    const error = vi.fn()
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      const outgoing = taken(ctx)
      outgoing.writeHead(201, { 'x-other': 'yes' })
      outgoing.end('other')
    })
    const { origin } = await serve(routes, { settings: { http2 }, logger: { error }, configure })

    let status: unknown
    let header: unknown
    let body: string
    if (http2) {
      const session = http2Connect(origin)
      try {
        const stream = session.request({ ':path': '/a/x' })
        const [headers] = (await once(stream, 'response')) as [Record<string, unknown>]
        status = headers[':status']
        header = headers['x-other']
        const chunks: Buffer[] = []
        for await (const chunk of stream) {
          chunks.push(chunk as Buffer)
        }
        body = Buffer.concat(chunks).toString()
      } finally {
        session.close()
      }
    } else {
      const res = await fetch(`${origin}/a/x`)
      status = res.status
      header = res.headers.get('x-other')
      body = await res.text()
    }
    await ended

    expect(status).toBe(201)
    expect(header).toBe('yes')
    expect(body).toBe('other')
    expect(trace).toEqual(['onResponse', 'onRequestEnd'])
    expect(error).not.toHaveBeenCalled()
  })

  it('other code may finish after the handler has returned', async () => {
    const { trace, ended, configure } = traced()
    const handed = Promise.withResolvers<ServerResponse>()
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      handed.resolve(taken(ctx))
    })
    const { origin } = await serve(routes, { configure })

    const answered = fetch(`${origin}/a/x`)
    const outgoing = await handed.promise
    expect(trace).toEqual([])
    outgoing.end('later')

    expect(await (await answered).text()).toBe('later')
    await ended
    expect(trace).toEqual(['onResponse', 'onRequestEnd'])
  })

  it('a handler may hijack after it has waited', async () => {
    const { ended, configure } = traced()
    const onSend = vi.fn()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/x').handler(async ctx => {
      started.resolve()
      await held.promise
      taken(ctx).end('once')
    })
    const { origin } = await serve(routes, { configure: a => configure(a).onSend(onSend) })

    const answered = fetch(`${origin}/a/x`)
    await started.promise
    held.resolve()

    const res = await answered
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('once')
    await ended
    expect(onSend).not.toHaveBeenCalled()
  })

  it.each<[string, (outgoing: ServerResponse) => void, number]>([
    ['the status set on the route', outgoing => void outgoing.end(), 202],
    ['the status other code writes', outgoing => void outgoing.writeHead(201).end(), 201],
  ])('ctx.statusCode and ctx.sent tell of the hijacked response, with %s', async (_name, other, status) => {
    const { ended, configure } = traced()
    const sent: boolean[] = []
    const seen: number[] = []
    const routes = new Router('/a')
    routes
      .get('/x')
      .status(202)
      .handler(ctx => {
        sent.push(ctx.sent)
        const outgoing = taken(ctx)
        sent.push(ctx.sent)
        other(outgoing)
      })
    const { origin } = await serve(routes, {
      configure: a => configure(a).onResponse(ctx => void seen.push(ctx.statusCode)),
    })

    const res = await fetch(`${origin}/a/x`)
    await res.arrayBuffer()
    await ended

    expect(res.status).toBe(status)
    expect(sent).toEqual([false, true])
    expect(seen).toEqual([status])
  })

  it('a header set through the context is not sent', async () => {
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      ctx.header('x-context', 'yes')
      const outgoing = taken(ctx)
      outgoing.setHeader('x-other', 'yes')
      outgoing.end()
    })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/x`)
    await res.arrayBuffer()

    expect(res.headers.get('x-other')).toBe('yes')
    expect(res.headers.get('x-context')).toBe(null)
  })

  it('a hook that hijacks keeps the guards and the handler from running', async () => {
    const { ended, configure } = traced()
    const guard = vi.fn(() => true)
    const handler = vi.fn(() => 'from the handler')
    const routes = new Router('/a')
    routes.get('/x').guards([guard]).handler(handler)
    const { origin } = await serve(routes, {
      configure: a =>
        configure(a).onRequest(ctx => {
          taken(ctx).end('from the hook')
        }),
    })

    expect(await (await fetch(`${origin}/a/x`)).text()).toBe('from the hook')
    await ended
    expect(guard).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it('an error handler may hijack', async () => {
    const routes = new Router('/a')
    routes
      .get('/x')
      .catchBy([Conflicting])
      .handler(() => {
        throw new ErrBoom()
      })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/x`)

    expect(res.status).toBe(409)
    expect(await res.text()).toBe('conflict')
  })

  // Middleware written for Node may answer, or leave the request to the handler: only then does the handler know.
  it.each<[string, (outgoing: ServerResponse) => Promise<unknown>]>([
    ['is still being sent', () => Promise.resolve()],
    ['has closed', outgoing => once(outgoing, 'close')],
  ])('a handler may hijack once other code has answered, and its answer %s', async (_name, until) => {
    const { trace, ended, configure } = traced()
    const error = vi.fn()
    const seen: number[] = []
    const routes = new Router('/a')
    routes.get('/x').handler(async ctx => {
      const outgoing = (ctx.platform as NodeContextPlatform).outgoing as ServerResponse
      outgoing.writeHead(202).end('middleware')
      await until(outgoing)
      hijack(ctx)
    })
    const { origin } = await serve(routes, {
      logger: { error },
      configure: a => configure(a).onResponse(ctx => void seen.push(ctx.statusCode)),
    })

    const res = await fetch(`${origin}/a/x`)
    expect(await res.text()).toBe('middleware')
    await ended

    expect(res.status).toBe(202)
    expect(trace).toEqual(['onResponse', 'onRequestEnd'])
    expect(seen).toEqual([202])
    expect(error).not.toHaveBeenCalled()
  })

  it('what the handler returns or throws afterwards does not change the answer', async () => {
    const boom = new ErrBoom()
    const logged = Promise.withResolvers<void>()
    const error = vi.fn((..._args: unknown[]) => logged.resolve())
    const onError = vi.fn()
    const routes = new Router('/a')
    routes.get('/returns').handler(ctx => {
      taken(ctx).end('from the other code')
      return { from: 'the handler' }
    })
    routes.get('/throws').handler(ctx => {
      taken(ctx).end('from the other code')
      throw boom
    })
    const { origin } = await serve(routes, { logger: { error }, configure: a => a.onError(onError) })

    expect(await (await fetch(`${origin}/a/returns`)).text()).toBe('from the other code')
    expect(await (await fetch(`${origin}/a/throws`)).text()).toBe('from the other code')
    await logged.promise

    expect(error).toHaveBeenCalledTimes(1)
    expect((error.mock.calls[0]![0] as { err: unknown }).err).toBe(boom)
    expect(onError).not.toHaveBeenCalled()
  })

  it('the timeout of the route stops', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const handed = Promise.withResolvers<{ ctx: IContext; outgoing: ServerResponse }>()
    const routes = new Router('/a')
    routes.get('/ready').handler(() => 'ready')
    routes
      .get('/x')
      .timeout(50 * Millisecond)
      .handler(async ctx => {
        started.resolve()
        await held.promise
        handed.resolve({ ctx, outgoing: taken(ctx) })
      })
    const { origin } = await serve(routes)
    await (await fetch(`${origin}/a/ready`)).arrayBuffer()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const answered = fetch(`${origin}/a/x`)
      await started.promise
      held.resolve()
      const { ctx, outgoing } = await handed.promise
      await vi.advanceTimersByTimeAsync(50 * Millisecond)

      expect(ctx.signal.aborted).toBe(false)
      expect(ctx.expired).toBe(false)
      outgoing.end('in time')
      const res = await answered
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('in time')
    } finally {
      vi.useRealTimers()
    }
  })

  it('it throws once the timeout has answered', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const thrown = Promise.withResolvers<unknown>()
    const routes = new Router('/a')
    routes.get('/ready').handler(() => 'ready')
    routes
      .get('/x')
      .timeout(50 * Millisecond)
      .handler(async ctx => {
        started.resolve()
        await held.promise
        try {
          hijack(ctx)
          thrown.resolve(undefined)
        } catch (err) {
          thrown.resolve(err)
        }
      })
    const { origin } = await serve(routes)
    await (await fetch(`${origin}/a/ready`)).arrayBuffer()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const answered = fetch(`${origin}/a/x`)
      await started.promise
      await vi.advanceTimersByTimeAsync(50 * Millisecond)
      const res = await answered
      expect(res.status).toBe(503)
      await res.arrayBuffer()
      held.resolve()

      const err = await thrown.promise
      expect(err).toBeInstanceOf(ErrHijackTooLate)
      expect((err as ErrHijackTooLate).code).toBe('ERR_HIJACK_TOO_LATE')
    } finally {
      vi.useRealTimers()
    }
  })

  it('it throws the second time', async () => {
    let second: unknown
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      const outgoing = taken(ctx)
      try {
        hijack(ctx)
      } catch (err) {
        second = err
      }
      outgoing.end('first')
    })
    const { origin } = await serve(routes)

    expect(await (await fetch(`${origin}/a/x`)).text()).toBe('first')
    expect(second).toBeInstanceOf(ErrHijackTooLate)
  })

  it('it throws once a forced close has cut the request', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const thrown = Promise.withResolvers<unknown>()
    const routes = new Router('/a')
    routes.get('/x').handler(async ctx => {
      started.resolve()
      await held.promise
      try {
        hijack(ctx)
        thrown.resolve(undefined)
      } catch (err) {
        thrown.resolve(err)
      }
    })
    const { app, port } = await serve(routes, {
      configure: a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond)),
    })

    const socket = netConnect(port, '127.0.0.1')
    socket.on('error', () => undefined)
    try {
      socket.write('GET /a/x HTTP/1.1\r\nHost: x\r\n\r\n')
      await started.promise
      await app.close()
      held.resolve()

      expect(await thrown.promise).toBeInstanceOf(ErrHijackTooLate)
    } finally {
      socket.destroy()
    }
  })

  it('a client that leaves ends the request as aborted', async () => {
    const { trace, ended, configure } = traced()
    let signal: AbortSignal | undefined
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      signal = ctx.signal
      taken(ctx).write('part')
    })
    const { port } = await serve(routes, { configure })

    const socket = netConnect(port, '127.0.0.1')
    const received = reading(socket, text => text.includes('part'))
    socket.write('GET /a/x HTTP/1.1\r\nHost: x\r\n\r\n')
    await received
    socket.destroy()
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
    expect(signal?.aborted).toBe(true)
  })

  it('an HTTP/2 client that leaves ends the request as aborted, though other code ends the response as it goes', async () => {
    const { trace, ended, configure } = traced()
    let signal: AbortSignal | undefined
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      signal = ctx.signal
      const { incoming, outgoing } = hijack(ctx)
      ;(incoming as IncomingMessage).on('close', () => (outgoing as ServerResponse).end())
      ;(outgoing as ServerResponse).write('part')
    })
    const { origin } = await serve(routes, { settings: { http2: true }, configure })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':path': '/a/x' })
      stream.on('error', () => undefined)
      await once(stream, 'data')
      stream.close(http2Constants.NGHTTP2_CANCEL)
      await ended

      expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
      expect(signal?.aborted).toBe(true)
    } finally {
      session.close()
    }
  })

  it('a response already closed ends the request', async () => {
    const started = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/x').handler(async ctx => {
      const gone = new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }))
      started.resolve()
      await gone
      hijack(ctx)
    })
    const { app, port } = await serve(routes, { configure: a => a.onRequestEnd(() => ended.resolve()) })

    const socket = netConnect(port, '127.0.0.1')
    socket.write('GET /a/x HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    socket.destroy()

    await ended.promise
    await expect(app.close()).resolves.toBe(undefined)
  })

  it('close() waits for a hijacked response', async () => {
    const { trace, configure } = traced()
    const handed = Promise.withResolvers<ServerResponse>()
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      const outgoing = taken(ctx)
      outgoing.write('first ')
      handed.resolve(outgoing)
    })
    const { app, port } = await serve(routes, {
      configure: a =>
        configure(a)
          .shutdown(s => s.drainDelay(0))
          .onClose(() => void trace.push('onClose')),
    })

    // A connection the client does not keep: the close waits for the response, and for nothing after it.
    const socket = netConnect(port, '127.0.0.1')
    try {
      const answered = reading(socket, text => text.endsWith('0\r\n\r\n'))
      socket.write('GET /a/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
      const outgoing = await handed.promise
      const closing = app.close()
      while ((app.instance as NetServer).listening) {
        await new Promise(resolve => setImmediate(resolve))
      }
      expect(trace).toEqual([])
      outgoing.end('last')

      const answer = await answered
      expect(answer).toContain('\r\nfirst \r\n')
      expect(answer).toContain('\r\nlast\r\n0\r\n\r\n')
      await closing
      expect(trace).toEqual(['onResponse', 'onRequestEnd', 'onClose'])
    } finally {
      socket.destroy()
    }
  })

  it('a forced close cuts a hijacked response', async () => {
    const { trace, ended, configure } = traced()
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      taken(ctx).write('part')
    })
    const { app, port } = await serve(routes, {
      configure: a => configure(a).shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond)),
    })

    const socket = netConnect(port, '127.0.0.1')
    socket.on('error', () => undefined)
    try {
      const received = reading(socket, text => text.includes('part'))
      socket.write('GET /a/x HTTP/1.1\r\nHost: x\r\n\r\n')
      await received

      await app.close()
      await ended

      expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
    } finally {
      socket.destroy()
    }
  })

  it('the connection is kept when other code reads the body', async () => {
    const routes = new Router('/a')
    routes
      .post('/echo')
      .body('stream')
      .handler(ctx => {
        const { incoming, outgoing } = hijack(ctx)
        pipeline(incoming as IncomingMessage, outgoing as ServerResponse, () => undefined)
      })
    const { port } = await serve(routes)
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const sockets: Socket[] = []
    const echo = (body: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/a/echo', method: 'POST', agent }, res => {
          let received = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => (received += chunk))
          res.on('end', () => resolve(received))
        })
        req.on('socket', socket => sockets.push(socket))
        req.on('error', reject)
        req.end(body)
      })

    try {
      expect(await echo('one')).toBe('one')
      expect(await echo('two')).toBe('two')
      expect(sockets).toHaveLength(2)
      expect(sockets[1]).toBe(sockets[0])
    } finally {
      agent.destroy()
    }
  })

  it('a client still sending gets the answer other code gives early, and keeps its connection', async () => {
    const routes = new Router('/a')
    routes.post('/up').handler(() => 'never')
    let answers = 0
    const { port } = await serve(routes, {
      configure: a =>
        a.onRequest(ctx => {
          const outgoing = taken(ctx)
          outgoing.writeHead(401, { 'content-length': '1' })
          outgoing.end(String(++answers))
        }),
    })

    const socket = netConnect(port, '127.0.0.1')
    let failed = false
    socket.on('error', () => (failed = true))
    try {
      const first = reading(socket, text => text.endsWith('\r\n\r\n1'))
      socket.write('POST /a/up HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n')
      await upload(socket, first)
      expect((await first).startsWith('HTTP/1.1 401')).toBe(true)

      // The body ends only now: the server read it on, and answers what follows it.
      const second = reading(socket, text => text.endsWith('\r\n\r\n2'))
      socket.write('0\r\n\r\nPOST /a/up HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n')
      expect((await second).startsWith('HTTP/1.1 401')).toBe(true)
      expect(failed).toBe(false)
    } finally {
      socket.destroy()
    }
  })

  it('a client still sending a body that was refused gets the answer of an error handler that hijacks', async () => {
    const routes = new Router('/a')
    routes
      .post('/up')
      .bodyLimit(1 * KiB)
      .catchBy([Refusing])
      .handler(() => 'never')
    const { port } = await serve(routes)

    const socket = netConnect(port, '127.0.0.1')
    let failed = false
    socket.on('error', () => (failed = true))
    const closed = new Promise(resolve => socket.once('close', resolve))
    try {
      const answered = reading(socket, text => text.endsWith('far too much'))
      socket.write('POST /a/up HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n')
      await upload(socket, answered)

      const answer = await answered
      expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
      expect(answer.endsWith('\r\n\r\nfar too much')).toBe(true)
      expect(answer).toMatch(/^connection: close/im)
      await closed
      expect(failed).toBe(false)
    } finally {
      socket.destroy()
    }
  })

  it('a client still sending when the timeout ends gets the answer of an error handler that hijacks, and keeps its connection', async () => {
    const started = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/ready').handler(() => 'ready')
    routes
      .post('/up')
      .timeout(50 * Millisecond)
      .catchBy([TimedOut])
      .handler(() => 'never')
    const { port } = await serve(routes, { configure: a => a.onRequest(() => started.resolve()) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const socket = netConnect(port, '127.0.0.1')
    try {
      const first = reading(socket, text => text.endsWith('too slow'))
      socket.write('POST /a/up HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nhalf')
      await started.promise
      await vi.advanceTimersByTimeAsync(50 * Millisecond)
      expect((await first).startsWith('HTTP/1.1 504')).toBe(true)

      const second = reading(socket, text => text.endsWith('ready'))
      socket.write('rest' + 'GET /a/ready HTTP/1.1\r\nHost: x\r\n\r\n')
      expect((await second).startsWith('HTTP/1.1 200')).toBe(true)
    } finally {
      socket.destroy()
      vi.useRealTimers()
    }
  })

  it('a client that waits for a 100 Continue is not kept once other code refuses its body', async () => {
    const routes = new Router('/a')
    routes.post('/up').handler(() => 'never')
    const { port } = await serve(routes, {
      configure: a =>
        a.onRequest(ctx => {
          const outgoing = taken(ctx)
          outgoing.writeHead(401, { 'content-length': '0' })
          outgoing.end()
        }),
    })

    const socket = netConnect(port, '127.0.0.1')
    socket.on('error', () => undefined)
    try {
      const answered = reading(socket, text => text.includes('\r\n\r\n'))
      socket.write('POST /a/up HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 4\r\n\r\n')
      const answer = await answered

      expect(answer.startsWith('HTTP/1.1 401')).toBe(true)
      expect(answer).toMatch(/^connection: close/im)
    } finally {
      socket.destroy()
    }
  })

  it('the last hooks run inside wrap', async () => {
    const als = new AsyncLocalStorage<string>()
    const handed = Promise.withResolvers<IContext>()
    const done = Promise.withResolvers<void>()
    const seen = Promise.withResolvers<string | undefined>()
    const routes = new Router('/a')
    routes.get('/x').handler(async ctx => {
      handed.resolve(ctx)
      await done.promise
    })
    const { origin } = await serve(routes, {
      configure: a => a.wrap(() => next => als.run('request', next)).onResponse(() => seen.resolve(als.getStore())),
    })

    const answered = fetch(`${origin}/a/x`)
    const ctx = await handed.promise
    setTimeout(() => {
      taken(ctx).end('from outside')
      done.resolve()
    }, 0)

    expect(await (await answered).text()).toBe('from outside')
    expect(await seen.promise).toBe('request')
  })

  it('an HTTP/2 HEAD that is cancelled ends the request', async () => {
    const { trace, ended, configure } = traced()
    const handed = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      hijack(ctx)
      handed.resolve()
    })
    const { app, origin } = await serve(routes, { settings: { http2: true }, configure })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':method': 'HEAD', ':path': '/a/x' })
      stream.on('error', () => undefined)
      await handed.promise
      stream.close(http2Constants.NGHTTP2_CANCEL)
      await ended

      expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
    } finally {
      session.close()
    }
    await expect(app.close()).resolves.toBe(undefined)
  })

  it('a request with no Node response is refused', async () => {
    let refused: unknown
    const routes = new Router('/a')
    routes.get('/x').handler(ctx => {
      try {
        hijack(ctx)
      } catch (err) {
        refused = err
      }
      return 'ok'
    })
    const { app } = await serve(routes)

    const res = await app.request('/a/x')

    expect(await res.text()).toBe('ok')
    expect(refused).toBeInstanceOf(ErrConfiguration)
  })
})
