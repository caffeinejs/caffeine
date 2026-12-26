import assert from 'node:assert'
import { AsyncLocalStorage, createHook } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createReadStream } from 'node:fs'
import { Agent, createServer, IncomingMessage, request as httpRequest, ServerResponse } from 'node:http'
import { connect as http2Connect, constants as http2Constants, type Http2ServerResponse } from 'node:http2'
import { connect as netConnect, type Server as NetServer, Socket } from 'node:net'
import { duplexPair, Readable, Stream } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { CaffeineIoC, type Container, Scopes } from '@caffeinejs/di'
import {
  $p,
  type ActionResult,
  type AnyRouter,
  Args,
  Catch,
  Controller,
  createWebApplication,
  ErrHTTPBadRequest,
  ErrHTTPContentTooLarge,
  ErrHTTPServiceUnavailable,
  type ErrorHandler,
  Get,
  type IContext,
  Router,
  type WebApplication,
} from '@caffeinejs/http'
import type { HTTPServer } from '@caffeinejs/http/platform'
import { Byte, KiB, MiB } from '@caffeinejs/std/bytes'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { node, type NodeAdapter } from './node.js'
import { createNodePlatform, serveNode } from './platform.js'

@Controller('/peer')
class Peer {
  @Get('/')
  @Args([$p.context(), $p.address()])
  address(ctx: IContext, address: string | undefined): object {
    return { address: address ?? null, remoteAddress: ctx.server.remoteAddress }
  }
}

void [Peer]

type App = WebApplication<never, never, unknown, NodeAdapter>

const apps: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()))
})

async function serve(
  routes: AnyRouter,
  options: { settings?: object; logger?: { error?: (...args: unknown[]) => void }; container?: Container } = {},
): Promise<{ app: App; origin: string; port: number }> {
  const app = createWebApplication({ adapter: node(), container: options.container })
    .logger(b => b.use({ ...newNoopLogger(), ...options.logger }))
    .server(() => (options.settings ?? {}) as never)
    .mount(routes)
  apps.push(app)

  const { address } = await app.run({ host: '127.0.0.1', port: 0 })
  return { app, origin: address.origin, port: address.port }
}

/** The body of one HTTP/2 request of `headers` to `origin`, on a session of its own. */
async function http2Body(origin: string, headers: Record<string, string>): Promise<string> {
  const session = http2Connect(origin)
  try {
    const stream = session.request(headers, { endStream: true })
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks).toString()
  } finally {
    session.close()
  }
}

/** The status of a GET of `path`, over HTTP/2 when `http2`, once the answer is read whole. */
async function statusOf(origin: string, path: string, http2: boolean): Promise<number> {
  if (!http2) {
    const res = await fetch(`${origin}${path}`)
    await res.arrayBuffer()
    return res.status
  }
  const session = http2Connect(origin)
  try {
    const stream = session.request({ ':path': path })
    const [headers] = (await once(stream, 'response')) as [Record<string, unknown>]
    await once(stream.resume(), 'end')
    return headers[':status'] as number
  } finally {
    session.close()
  }
}

/** Writes `text` on a fresh connection and resolves with everything the server sent until it closed or `until` matched. */
function raw(port: number, text: string, until?: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => socket.write(text))
    let received = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      received += chunk
      if (until?.test(received)) {
        socket.destroy()
        resolve(received)
      }
    })
    socket.on('close', () => resolve(received))
    socket.on('error', reject)
  })
}

function connected(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => resolve(socket))
    socket.on('error', reject)
  })
}

// What `socket` sends from now on, once it matches `until`.
function receive(socket: Socket, until: RegExp): Promise<string> {
  return new Promise(resolve => {
    let received = ''
    const onData = (chunk: Buffer | string): void => {
      received += String(chunk)
      if (until.test(received)) {
        socket.off('data', onData)
        resolve(received)
      }
    }
    socket.on('data', onData)
  })
}

@Catch(ErrHTTPContentTooLarge)
class TooLargeAsBadRequest implements ErrorHandler<ErrHTTPContentTooLarge> {
  handle(ctx: IContext): ActionResult {
    ctx.status(400)
    return 'too large'
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<void> {
  for await (const _chunk of stream) {
    // Dropped.
  }
}

/** A Node stream that fails with `failure` as it is destroyed, as a file that is not there does. */
function failingStream(failure: Error): Readable {
  return new Readable({ read() {}, destroy: (_err, done) => done(failure) })
}

/** Waits until the failure of `source` is out: `closed` is set before `error` is emitted, on the next tick. */
async function lost(source: Readable): Promise<void> {
  while (!source.closed) {
    await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setImmediate(resolve))
}

/** What reached `uncaughtException` while `run` did: without a listener, each of them ends the process. */
async function uncaughtDuring(run: () => Promise<void>): Promise<unknown[]> {
  const heard: unknown[] = []
  const hear = (err: unknown): void => void heard.push(err)
  process.on('uncaughtException', hear)
  try {
    await run()
  } finally {
    process.off('uncaughtException', hear)
  }
  return heard
}

const missingFile = fileURLToPath(new URL('./_testdata/missing_file.ts', import.meta.url))

/** Starts the server of missing files in a Node.js process of its own, killed once the test is over. */
async function missingFiles(): Promise<{ origin: string; exitCode: () => number | null }> {
  const child = spawn(process.execPath, [missingFile], { stdio: ['ignore', 'pipe', 'pipe'] })
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
  })

  let stderr = ''
  child.stderr.on('data', chunk => (stderr += String(chunk)))
  const origin = await new Promise<string>((resolve, reject) => {
    let buffered = ''
    child.stdout.on('data', chunk => {
      buffered += String(chunk)
      // The logger's own lines name no origin: only the fixture's does.
      const line = /^\{"origin":"([^"]+)"\}$/m.exec(buffered)
      if (line !== null) {
        resolve(line[1]!)
      }
    })
    child.once('error', reject)
    child.once('exit', code => reject(new Error(`node exited with ${code} first: ${stderr}`)))
  })
  return { origin, exitCode: () => child.exitCode }
}

describe('the Node platform', () => {
  it('writes text, bytes and an empty answer under their lengths', async () => {
    const routes = new Router('/a')
    routes.get('/text').handler(() => 'hi')
    routes.get('/bytes').handler(() => new Uint8Array([1, 2, 3]))
    routes.get('/none').handler(ctx => ctx.status(204).body())
    const { origin } = await serve(routes)

    const text = await fetch(`${origin}/a/text`)
    expect(text.headers.get('content-length')).toBe('2')
    expect(await text.text()).toBe('hi')

    const bytes = await fetch(`${origin}/a/bytes`)
    expect(bytes.headers.get('content-length')).toBe('3')
    expect([...new Uint8Array(await bytes.arrayBuffer())]).toEqual([1, 2, 3])

    const none = await fetch(`${origin}/a/none`)
    expect(none.status).toBe(204)
    expect(none.headers.get('content-length')).toBe(null)
    expect(await none.text()).toBe('')
  })

  it('streams a body larger than the socket buffer to its end', async () => {
    const chunk = new Uint8Array(64 * 1024)
    const total = 8 * MiB
    const routes = new Router('/a')
    routes.get('/big').handler(() => {
      let sent = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= total) {
            controller.close()
            return
          }
          sent += chunk.byteLength
          controller.enqueue(chunk)
        },
      })
    })
    const { origin } = await serve(routes)

    const body = await (await fetch(`${origin}/a/big`)).arrayBuffer()
    expect(body.byteLength).toBe(total)
  })

  it('sends each value of a list-valued header on a line of its own', async () => {
    const routes = new Router('/a')
    routes.get('/cookies').handler(ctx => {
      ctx.header('set-cookie', 'a=1', { append: true }).header('set-cookie', 'b=2', { append: true })
      return 'ok'
    })
    const { origin } = await serve(routes)

    expect((await fetch(`${origin}/a/cookies`)).headers.getSetCookie()).toEqual(['a=1', 'b=2'])
  })

  it('sends each cookie set on a Set-Cookie line of its own', async () => {
    const routes = new Router('/a')
    routes.get('/set').handler(ctx => {
      ctx.cookie('a', 'b')
      ctx.cookie('c', 'd')
      return 'ok'
    })
    const { origin } = await serve(routes)

    expect((await fetch(`${origin}/a/set`)).headers.getSetCookie()).toEqual([
      'a=b; Path=/; SameSite=Lax',
      'c=d; Path=/; SameSite=Lax',
    ])
  })

  it('answers HEAD on a GET route with its length and no body', async () => {
    const routes = new Router('/a')
    routes.get('/text').handler(() => 'hi')
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/text`, { method: 'HEAD' })
    expect(res.headers.get('content-length')).toBe('2')
    expect(await res.text()).toBe('')
  })

  it('hands ctx.req.raw a Request built from the Node request', async () => {
    const routes = new Router('/a')
    routes.post('/echo').handler(ctx => {
      const raw = ctx.req.raw
      return { url: raw.url, method: raw.method, xa: raw.headers.get('x-a'), body: ctx.req.body() }
    })
    const { origin, port } = await serve(routes)

    const res = await fetch(`${origin}/a/echo?q=1`, { method: 'POST', body: 'ping', headers: { 'x-a': '1' } })
    expect(await res.json()).toEqual({
      url: `http://127.0.0.1:${port}/a/echo?q=1`,
      method: 'POST',
      xa: '1',
      body: 'ping',
    })
  })

  // A hook that reads only the headers of `raw` leaves the body to the route, which reads it next.
  it('takes no body byte when ctx.req.raw is built', async () => {
    const routes = new Router('/a')
    routes
      .post('/headers-first')
      .onRequest(ctx => void ctx.req.raw.headers)
      .handler(ctx => ({ body: ctx.req.body() }))
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/headers-first`, { method: 'POST', body: 'ping' })
    expect(await res.json()).toEqual({ body: 'ping' })
  })

  it('reads an empty ctx.req.raw body for a POST that declares none', async () => {
    const routes = new Router('/a')
    routes.post('/none').handler(async ctx => JSON.stringify(await ctx.req.raw.text()))
    const { port } = await serve(routes)

    const answer = await raw(port, 'POST /a/none HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    expect(answer.startsWith('HTTP/1.1 200')).toBe(true)
    expect(answer.endsWith('""')).toBe(true)
  })

  it('keeps every line of a repeated field in ctx.req.raw, in the order sent', async () => {
    const routes = new Router('/a')
    routes.get('/repeated').handler(ctx => ctx.req.raw.headers.get('x-r'))
    const { port } = await serve(routes)

    const answer = await raw(
      port,
      'GET /a/repeated HTTP/1.1\r\nHost: x\r\nX-R: one\r\nX-R: two\r\nConnection: close\r\n\r\n',
    )
    expect(answer.endsWith('\r\n\r\none, two')).toBe(true)
  })

  it('builds ctx.req.raw on localhost when the Host header names no host', async () => {
    const routes = new Router('/a')
    routes.get('/url').handler(ctx => ctx.req.raw.url)
    const { port } = await serve(routes)

    const answer = await raw(port, 'GET /a/url HTTP/1.1\r\nHost: a@b\r\nConnection: close\r\n\r\n')
    expect(answer.endsWith('http://localhost/a/url')).toBe(true)
  })

  // `ctx.req.raw` follows `ctx.signal`: a handler watching either learns its timeout fired.
  it("aborts ctx.req.raw's signal with ctx.signal's reason when the handler times out", async () => {
    const started = Promise.withResolvers<void>()
    let rawSignal: AbortSignal | undefined
    let ctxSignal: AbortSignal | undefined
    const routes = new Router('/a')
    routes.get('/slow').handler(async ctx => {
      rawSignal = ctx.req.raw.signal
      ctxSignal = ctx.signal
      started.resolve()
      await new Promise(resolve => rawSignal!.addEventListener('abort', resolve, { once: true }))
      return 'late'
    })
    const { port } = await serve(routes, { settings: { handlerTimeout: 1 * Second } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const answer = raw(port, 'GET /a/slow HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)

      expect((await answer).startsWith('HTTP/1.1 503')).toBe(true)
      expect(rawSignal?.aborted).toBe(true)
      expect(rawSignal?.reason).toBe(ctxSignal?.reason)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is ctx.platform: the Node request and its response', async () => {
    const routes = new Router('/a')
    routes.get('/platform').handler(ctx => {
      assert(ctx.platform.name === 'node')
      const platform = ctx.platform
      return { name: platform.name, paired: platform.incoming === platform.outgoing.req }
    })
    const { origin } = await serve(routes)

    expect(await (await fetch(`${origin}/a/platform`)).json()).toEqual({ name: 'node', paired: true })
  })

  it('aborts ctx.signal when the client leaves while the handler runs', async () => {
    const started = Promise.withResolvers<void>()
    const seen = Promise.withResolvers<{ aborted: boolean; reason: string }>()
    const routes = new Router('/a')
    routes.get('/hold').handler(async ctx => {
      started.resolve()
      await once(ctx.signal, 'abort')
      seen.resolve({ aborted: ctx.signal.aborted, reason: (ctx.signal.reason as Error).name })
      return 'late'
    })
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.write('GET /a/hold HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    socket.destroy()

    expect(await seen.promise).toEqual({ aborted: true, reason: 'AbortError' })
  })

  it('aborts ctx.signal first read after the client left', async () => {
    const started = Promise.withResolvers<IContext>()
    const held = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/hold').handler(async ctx => {
      started.resolve(ctx)
      await held.promise
      return 'late'
    })
    const { app, port } = await serve(routes)

    const socket = await connected(port)
    socket.write('GET /a/hold HTTP/1.1\r\nHost: x\r\n\r\n')
    const ctx = await started.promise
    const { platform } = ctx
    assert(platform.name === 'node')
    // Not events.once: it rejects on the error the cut request emits first.
    const closed = new Promise(resolve => platform.incoming.once('close', resolve))
    socket.destroy()
    await closed
    held.resolve()
    await app.close()

    expect(ctx.signal.aborted).toBe(true)
  })

  it('leaves ctx.signal unaborted for a request answered in full', async () => {
    let signal: AbortSignal | undefined
    const routes = new Router('/a')
    routes.get('/done').handler(ctx => {
      signal = ctx.signal
      return 'done'
    })
    const { app, origin } = await serve(routes)

    expect(await (await fetch(`${origin}/a/done`)).text()).toBe('done')
    await app.close()

    expect(signal?.aborted).toBe(false)
  })

  it('aborts ctx.signal when an HTTP/2 client cancels its stream while the handler runs', async () => {
    const started = Promise.withResolvers<void>()
    const seen = Promise.withResolvers<boolean>()
    const routes = new Router('/a')
    routes.get('/hold').handler(async ctx => {
      started.resolve()
      await once(ctx.signal, 'abort')
      seen.resolve(ctx.signal.aborted)
      return 'late'
    })
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':path': '/a/hold' })
      stream.on('error', () => undefined)
      await started.promise
      stream.close(http2Constants.NGHTTP2_CANCEL)

      expect(await seen.promise).toBe(true)
    } finally {
      session.close()
    }
  })

  it('hides HTTP/2 pseudo-header fields from ctx.req.header(), and shows host', async () => {
    const routes = new Router('/a')
    routes.get('/fields').handler(ctx => ({
      names: Object.keys(ctx.req.header()),
      path: ctx.req.header(':path') ?? null,
    }))
    const { origin } = await serve(routes, { settings: { http2: true } })

    const seen = JSON.parse(await http2Body(origin, { ':path': '/a/fields' })) as { names: string[]; path: unknown }

    expect(seen.names.filter(name => name.startsWith(':'))).toEqual([])
    expect(seen.names).toContain('host')
    expect(seen.path).toBe(null)
  })

  it('reads :authority over an HTTP/2 host field naming another authority', async () => {
    const routes = new Router('/a')
    routes.get('/authority').handler(ctx => ({
      host: ctx.req.host,
      header: ctx.req.header('host'),
      all: ctx.req.header().host,
      rawURL: new URL(ctx.req.raw.url).host,
      rawHeader: ctx.req.raw.headers.get('host'),
    }))
    const { origin } = await serve(routes, { settings: { http2: true } })

    const seen = JSON.parse(
      await http2Body(origin, { ':path': '/a/authority', ':authority': 'right.example', host: 'wrong.example' }),
    )

    expect(seen).toEqual({
      host: 'right.example',
      header: 'right.example',
      all: 'right.example',
      rawURL: 'right.example',
      rawHeader: 'right.example',
    })
  })

  it('cancels the source of a streamed answer whose client leaves part-way', async () => {
    const cancelled = Promise.withResolvers<void>()
    const error = vi.fn()
    const routes = new Router('/a')
    routes.get('/endless').handler(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(16 * 1024))
          },
          cancel() {
            cancelled.resolve()
          },
        }),
    )
    const { port } = await serve(routes, { logger: { error } })

    await raw(port, 'GET /a/endless HTTP/1.1\r\nHost: x\r\n\r\n', /\r\n\r\n/)
    await cancelled.promise

    expect(error).not.toHaveBeenCalled()
  })

  // Node's response takes writes after its socket is gone, until the socket's close event runs: a source that always has
  // a chunk ready would be read and dropped without end, and the event loop, the whole server with it, would never turn.
  it('cancels an always-ready streamed answer whose connection is gone before it is sent', async () => {
    const cancelled = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/endless').handler(ctx => {
      assert(ctx.platform.name === 'node')
      ctx.platform.incoming.socket.destroy()
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(16 * 1024))
        },
        cancel() {
          cancelled.resolve()
        },
      })
    })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.on('error', () => undefined)

    try {
      socket.write('GET /a/endless HTTP/1.1\r\nHost: x\r\n\r\n')
      await cancelled.promise
    } finally {
      socket.destroy()
    }
  })

  it('cancels the streamed answer of a response destroyed before it is sent, and logs nothing', async () => {
    const error = vi.fn()
    const cancelled = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/gone').handler(ctx => {
      assert(ctx.platform.name === 'node')
      ctx.platform.outgoing.destroy()
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(KiB))
        },
        cancel() {
          cancelled.resolve()
        },
      })
    })
    const { port } = await serve(routes, { logger: { error } })

    await raw(port, 'GET /a/gone HTTP/1.1\r\nHost: x\r\n\r\n').catch(() => undefined)
    await cancelled.promise

    expect(error).toHaveBeenCalledTimes(0)
  })

  it('logs a Node stream answer that fails as it is dropped for a destroyed response', async () => {
    const error = vi.fn()
    const dropped = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/gone').handler(ctx => {
      assert(ctx.platform.name === 'node')
      ctx.platform.outgoing.destroy()
      return new Readable({
        read() {},
        destroy(_err, callback) {
          dropped.resolve()
          callback(new Error('the source failed to close'))
        },
      })
    })
    const { port } = await serve(routes, { logger: { error } })

    await raw(port, 'GET /a/gone HTTP/1.1\r\nHost: x\r\n\r\n').catch(() => undefined)
    await dropped.promise
    await new Promise(resolve => setImmediate(resolve))

    const sending = error.mock.calls.filter(call => call[1] === 'Cannot send the streamed answer')
    expect(sending.length).toBe(1)
  })

  it('cuts the response when the source of a streamed answer fails part-way, and logs it', async () => {
    const error = vi.fn()
    const routes = new Router('/a')
    routes.get('/broken').handler(() => {
      let sent = false
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new Error('the source failed'))
            return
          }
          sent = true
          controller.enqueue(new TextEncoder().encode('first'))
        },
      })
    })
    const { origin } = await serve(routes, { logger: { error } })

    // Cut before or after its head is flushed: either way the client never reads a whole answer.
    await expect(fetch(`${origin}/a/broken`).then(res => res.text())).rejects.toThrow()

    const sending = error.mock.calls.filter(call => call[1] === 'Cannot send the streamed answer')
    expect(sending.length).toBe(1)
  })

  // A Node stream goes to the response as the handler returned it, with what a web stream's answer guarantees.
  it('pipes a Node stream answer to its end, text chunks included', async () => {
    const chunk = Buffer.alloc(64 * 1024)
    const total = 8 * MiB
    const routes = new Router('/a')
    routes.get('/big').handler(() =>
      Readable.from(
        (function* () {
          for (let sent = 0; sent < total; sent += chunk.byteLength) {
            yield chunk
          }
        })(),
      ),
    )
    routes.get('/text').handler(() => Readable.from(['a', 'b']))
    const { origin } = await serve(routes)

    const big = await fetch(`${origin}/a/big`)
    expect(big.headers.get('content-type')).toBe('application/octet-stream')
    expect((await big.arrayBuffer()).byteLength).toBe(total)
    expect(await (await fetch(`${origin}/a/text`)).text()).toBe('ab')
  })

  it('destroys the Node stream of an answer whose client leaves part-way', async () => {
    const closed = Promise.withResolvers<void>()
    const error = vi.fn()
    const routes = new Router('/a')
    routes.get('/endless').handler(() => {
      const stream = new Readable({
        read() {
          this.push(Buffer.alloc(16 * 1024))
        },
      })
      stream.on('close', () => closed.resolve())
      return stream
    })
    const { port } = await serve(routes, { logger: { error } })

    await raw(port, 'GET /a/endless HTTP/1.1\r\nHost: x\r\n\r\n', /\r\n\r\n/)
    await closed.promise

    expect(error).not.toHaveBeenCalled()
  })

  it('cuts the response when a Node stream answer fails part-way, and logs it', async () => {
    const error = vi.fn()
    const received = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/broken').handler(() => {
      let sent = false
      return new Readable({
        read() {
          if (sent) {
            void received.promise.then(() => this.destroy(new Error('the source failed')))
            return
          }
          sent = true
          this.push('first')
        },
      })
    })
    const { origin } = await serve(routes, { logger: { error } })

    const reader = (await fetch(`${origin}/a/broken`)).body!.getReader()
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('first')
    received.resolve()
    await expect(reader.read()).rejects.toThrow()

    const sending = error.mock.calls.filter(call => call[1] === 'Cannot send the streamed answer')
    expect(sending.length).toBe(1)
  })

  // Nothing reads a HEAD answer's body, so nothing would close its source.
  it('destroys the Node stream of a HEAD answer, which sends no body', async () => {
    const closed = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/file').handler(() => {
      const stream = Readable.from(['body'])
      stream.on('close', () => closed.resolve())
      return stream
    })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/file`, { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
    await closed.promise
  })

  // A stream nobody listens to ends the process with its error, and a file that cannot open fails after it was destroyed.
  // Vitest listens for that error, so only a process of its own shows the exit.
  it.each([
    ['is the answer', 'GET', '/plain', 500],
    ['answers a HEAD', 'HEAD', '/head', 200],
    ['is under a 204', 'GET', '/no-content', 204],
    ['waits on an async onSend hook', 'GET', '/on-send', 500],
    ['comes after the route timed out', 'GET', '/timed-out', 503],
    ['comes after the answer', 'GET', '/answered', 200],
  ])('keeps the process up when a file that cannot open %s', async (_case, method, path, status) => {
    const { origin, exitCode } = await missingFiles()

    expect((await fetch(`${origin}${path}`, { method })).status).toBe(status)

    // Answered once the failure of the file is out.
    expect(await (await fetch(`${origin}/closed`)).text()).toBe('closed')
    expect(exitCode()).toBe(null)
  })

  it.each([
    ['a HEAD', 'HEAD', 200],
    ['a 204', 'GET', 204],
    ['a 205', 'GET', 205],
    ['a 304', 'GET', 304],
  ])('answers %s though the stream it drops fails as it closes', async (_case, method, status) => {
    const source = failingStream(new Error('the file is not there'))
    const routes = new Router('/a')
    routes.get('/dropped').handler(ctx => {
      ctx.status(status)
      return source
    })
    routes.get('/ok').handler(() => 'ok')
    const { origin } = await serve(routes)

    const uncaught = await uncaughtDuring(async () => {
      expect((await fetch(`${origin}/a/dropped`, { method })).status).toBe(status)
      await lost(source)
      expect(await (await fetch(`${origin}/a/ok`)).text()).toBe('ok')
    })

    expect(uncaught).toEqual([])
  })

  it.each([
    ['HTTP/1.1', {}],
    ['HTTP/2', { http2: true }],
  ])(
    'answers 500 through onError for a file that is not there, over %s, and goes on serving',
    async (_case, settings) => {
      const seen: (Error & { code?: string })[] = []
      const routes = new Router('/a')
      routes
        .get('/file')
        .onError((_ctx, err) => void seen.push(err))
        .handler(() => createReadStream(fileURLToPath(new URL('./no-such-file', import.meta.url))))
      routes.get('/ok').handler(() => 'ok')
      const { origin } = await serve(routes, { settings })

      expect(await statusOf(origin, '/a/file', 'http2' in settings)).toBe(500)
      expect(seen.map(err => err.code)).toEqual(['ENOENT'])
      expect(await statusOf(origin, '/a/ok', 'http2' in settings)).toBe(200)
    },
  )

  it('lets go of a Node stream whose client leaves before its first chunk, and logs nothing', async () => {
    const error = vi.fn()
    const started = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes.get('/silent').handler(() => {
      started.resolve()
      return new Readable({
        read() {},
        destroy(err, done) {
          closed.resolve()
          done(err)
        },
      })
    })
    const { port } = await serve(routes, { logger: { error } })

    const socket = await connected(port)
    socket.write('GET /a/silent HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    socket.destroy()
    await closed.promise
    await new Promise(resolve => setImmediate(resolve))

    expect(error).not.toHaveBeenCalled()
  })

  // Read by the wait for its first chunk, the request would look consumed, and its connection would close.
  it('keeps the connection of a request answered with its own body', async () => {
    const sockets = new Set<Socket>()
    const routes = new Router('/a')
    routes
      .post('/echo')
      .body('stream')
      .handler(ctx => {
        assert(ctx.platform.name === 'node')
        sockets.add(ctx.platform.incoming.socket as Socket)
        return ctx.platform.incoming as Readable
      })
    const { port } = await serve(routes)
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    onTestFinished(() => agent.destroy())
    const echo = (body: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const options = { port, host: '127.0.0.1', path: '/a/echo', method: 'POST', agent }
        const request = httpRequest({ ...options, headers: { 'content-type': 'text/plain' } }, res => {
          let text = ''
          res.on('data', chunk => (text += String(chunk)))
          res.on('end', () => resolve(text))
        })
        request.on('error', reject)
        request.end(body)
      })

    expect([await echo('one'), await echo('two')]).toEqual(['one', 'two'])
    expect(sockets.size).toBe(1)
  })

  // The request is the platform's to let go: destroyed with the stream that timed out, it would reset the connection.
  it('answers 503 to a client that sends no body in time to a route that answers with it', async () => {
    const started = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes
      .post('/echo')
      .body('stream')
      .timeout(50 * Millisecond)
      .handler(ctx => {
        assert(ctx.platform.name === 'node')
        started.resolve()
        return ctx.platform.incoming as Readable
      })
    const { port } = await serve(routes)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const head = raw(
        port,
        'POST /a/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\n',
        /\r\n\r\n/,
      )
      await started.promise
      await vi.advanceTimersByTimeAsync(50)

      expect((await head).startsWith('HTTP/1.1 503')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each<[string, (source: Stream) => void]>([
    ['ends and closes at once', source => source.emit('close')],
    ['only ends', () => undefined],
  ])('sends a stream of the old kind that %s', async (_case, last) => {
    const routes = new Router('/a')
    routes.get('/old').handler(() => {
      const source = new Stream()
      setImmediate(() => {
        source.emit('data', 'a')
        source.emit('data', 'b')
        source.emit('end')
        last(source)
      })
      return source
    })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/old`)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ab')
  })

  it('answers 500 through onError for a Node stream that failed while an async onSend hook ran', async () => {
    const failure = new Error('the upstream was reset')
    const source = failingStream(failure)
    source.push('first')
    const seen: Error[] = []
    const routes = new Router('/a')
    routes
      .get('/held')
      .onError((_ctx, err) => void seen.push(err))
      .onSend(async () => {
        source.destroy()
        await lost(source)
      })
      .handler(() => source)
    const { origin } = await serve(routes)

    const uncaught = await uncaughtDuring(async () => {
      expect((await fetch(`${origin}/a/held`)).status).toBe(500)
    })

    expect(uncaught).toEqual([])
    expect(seen.length).toBe(1)
    expect(seen[0]).toBe(failure)
  })

  it.each<[string, (ctx: IContext) => void]>([
    ['the handler set', ctx => void ctx.headers({ 'content-length': '5', 'content-type': 'text/plain' })],
    [
      'the native response has',
      ctx => {
        assert(ctx.platform.name === 'node')
        const res = ctx.platform.outgoing as ServerResponse
        res.setHeader('content-length', '5')
        res.setHeader('content-type', 'text/plain')
      },
    ],
  ])('sends a 204 without the Content-Length and Content-Type %s', async (_case, set) => {
    const routes = new Router('/a')
    routes.get('/none').handler(ctx => {
      set(ctx as unknown as IContext)
      ctx.status(204)
    })
    const { port } = await serve(routes)

    const received = await raw(port, 'GET /a/none HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')

    const names = received
      .toLowerCase()
      .split('\r\n')
      .map(line => line.split(':')[0])
    expect(names[0]).toBe('http/1.1 204 no content')
    expect(names).not.toContain('content-length')
    expect(names).not.toContain('content-type')
  })

  it('logs the failure of a web stream whose cancel fails once its client leaves', async () => {
    const failure = new Error('the cursor would not close')
    const logged = Promise.withResolvers<void>()
    const error = vi.fn((fields: { err?: unknown }) => {
      if (fields.err === failure) {
        logged.resolve()
      }
    })
    const routes = new Router('/a')
    routes.get('/endless').handler(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(16 * 1024))
          },
          cancel() {
            throw failure
          },
        }),
    )
    const { port } = await serve(routes, { logger: { error: error as (...args: unknown[]) => void } })

    await raw(port, 'GET /a/endless HTTP/1.1\r\nHost: x\r\n\r\n', /\r\n\r\n/)
    await logged.promise

    expect(error).toHaveBeenCalledTimes(1)
  })

  // A hook is written against web bytes: a Node stream reaches it as one.
  it('hands an onSend hook a Node stream answer as web bytes', async () => {
    const seen: boolean[] = []
    const routes = new Router('/a')
    routes.onSend((_ctx, payload) => {
      seen.push(payload instanceof ReadableStream)
    })
    routes.get('/text').handler(() => Readable.from(['a', 'b']))
    const { origin } = await serve(routes)

    expect(await (await fetch(`${origin}/a/text`)).text()).toBe('ab')
    expect(seen).toEqual([true])
  })

  it('answers the 500 problem rather than resetting the connection when a header value cannot be sent', async () => {
    const error = vi.fn()
    const routes = new Router('/a')
    routes.get('/bad-header').handler(ctx => {
      ctx.header('x-bad', 'a\r\nb')
      return 'never'
    })
    const { origin } = await serve(routes, { logger: { error } })

    const res = await fetch(`${origin}/a/bad-header`)
    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(res.headers.has('x-bad')).toBe(false)
    // Once for the route's answer, once for the error's, which kept the header.
    expect(error).toHaveBeenCalledTimes(2)
  })

  // The same failure once the request waited: it reaches the platform after the engine returned, or while it still serves
  // a handler that answered before its promise settled.
  it.each<[string, (routes: AnyRouter) => void]>([
    [
      'an async handler returns',
      routes =>
        routes.get('/bad-header').handler(async ctx => {
          ctx.header('x-bad', 'a\r\nb')
          return 'never'
        }),
    ],
    [
      'an async handler answers before it settles',
      routes =>
        routes.get('/bad-header').handler(async ctx => {
          ctx.header('x-bad', 'a\r\nb')
          ctx.body('never')
          await Promise.resolve()
        }),
    ],
    [
      'an async onSend hook lets through',
      routes =>
        routes
          .get('/bad-header')
          .onSend(async ctx => {
            ctx.header('x-bad', 'a\r\nb')
          })
          .handler(() => 'never'),
    ],
  ])('answers 500 when the header value cannot be sent with what %s', async (_name, declare) => {
    const error = vi.fn()
    const routes = new Router('/a')
    declare(routes)
    const { origin } = await serve(routes, { logger: { error } })

    const res = await fetch(`${origin}/a/bad-header`)

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(res.headers.has('x-bad')).toBe(false)
    expect(error).toHaveBeenCalledTimes(2)
  })

  // Node keeps the status text, the length and the headers of a head it refused: none may reach the next answer.
  it("sends the error handler's answer with nothing left of the refused one", async () => {
    @Catch(TypeError)
    class Streaming implements ErrorHandler<TypeError> {
      handle(ctx: IContext): ReadableStream<Uint8Array> {
        ctx.removeHeader('x-bad')
        ctx.status(500)
        return new Blob(['abcdefghij']).stream()
      }
    }
    const routes = new Router('/a')
    routes
      .get('/bad-header')
      .catchBy([Streaming])
      .handler(ctx => {
        ctx.header('content-length', '5')
        ctx.header('x-bad', 'a\r\nb')
        return new Blob(['12345']).stream()
      })
    const { port } = await serve(routes)

    const answer = await raw(port, 'GET /a/bad-header HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n')

    expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 500 Internal Server Error')
    expect(answer).not.toMatch(/^content-length:/im)
    expect(answer).toContain('abcdefghij')
  })

  it.each([
    ['another value', 'SAMEORIGIN'],
    ['the same value', 'DENY'],
  ])(
    "keeps a header set on the Node response, and Node's Date, when a head giving it %s is refused",
    async (_name, value) => {
      const routes = new Router('/a')
      routes.get('/bad-header').handler(ctx => {
        assert(ctx.platform.name === 'node')
        ctx.platform.outgoing.setHeader('x-frame-options', 'DENY')
        ctx.header('date', 'Thu, 01 Jan 1970 00:00:00 GMT')
        ctx.header('x-ok', '1')
        ctx.header('x-bad', 'a\r\nb')
        // Node never got to this one: its own value stands.
        ctx.header('x-frame-options', value)
        return 'never'
      })
      const { origin } = await serve(routes)

      const res = await fetch(`${origin}/a/bad-header`)

      expect(res.status).toBe(500)
      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.has('x-ok')).toBe(false)
      expect(Date.parse(res.headers.get('date')!)).toBeGreaterThan(0)
    },
  )

  it('destroys the Node stream of an answer whose head is refused', async () => {
    const source = new Readable({ read() {} })
    source.push('x')
    const routes = new Router('/a')
    routes.get('/bad-header').handler(ctx => {
      ctx.header('x-bad', 'a\r\nb')
      return source
    })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/bad-header`)

    expect(res.status).toBe(500)
    expect(source.destroyed).toBe(true)
  })

  // HTTP/2 drops a bad value in silence, but refuses a name that is no field name.
  it('answers the 500 problem over HTTP/2 when a header name cannot be sent', async () => {
    const routes = new Router('/a')
    routes.get('/bad-header').handler(ctx => {
      ctx.header('date', 'Thu, 01 Jan 1970 00:00:00 GMT')
      ctx.header('x-ok', '1')
      ctx.header('bad name', '1')
      return 'never'
    })
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':path': '/a/bad-header' })
      const [headers] = (await once(stream, 'response')) as [Record<string, unknown>]
      let body = ''
      for await (const chunk of stream) {
        body += String(chunk)
      }

      expect(headers[':status']).toBe(500)
      expect(headers['x-ok']).toBeUndefined()
      expect(Date.parse(headers.date as string)).toBeGreaterThan(0)
      expect((JSON.parse(body) as { code: string }).code).toBe('ERR_INTERNAL')
    } finally {
      session.close()
    }
  })

  it('keeps a Date set on the Node response over HTTP/2 when Node refused the head before it got to another', async () => {
    const own = 'Fri, 02 Jan 1970 00:00:00 GMT'
    const routes = new Router('/a')
    routes.get('/bad-header').handler(ctx => {
      assert(ctx.platform.name === 'node')
      ctx.platform.outgoing.setHeader('date', own)
      ctx.header('bad name', '1')
      ctx.header('date', 'Thu, 01 Jan 1970 00:00:00 GMT')
      return 'never'
    })
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':path': '/a/bad-header' })
      const [headers] = (await once(stream, 'response')) as [Record<string, unknown>]
      stream.resume()

      expect(headers[':status']).toBe(500)
      expect(headers.date).toBe(own)
    } finally {
      session.close()
    }
  })

  it('reports the late answer of a handler that wrote the head itself, cuts it, and goes on serving', async () => {
    const told: string[] = []
    @Catch(Error)
    class Late implements ErrorHandler<Error> {
      handle(): string {
        told.push('handler')
        return 'late too'
      }
    }
    const routes = new Router('/a')
    routes
      .get('/own-head')
      .onError(() => void told.push('onError'))
      .catchBy([Late])
      .handler(ctx => {
        assert(ctx.platform.name === 'node')
        const outgoing = ctx.platform.outgoing as ServerResponse
        outgoing.writeHead(200)
        outgoing.write('part')
        return 'late'
      })
    routes.get('/next').handler(() => 'next')
    const { origin } = await serve(routes)

    await expect(fetch(`${origin}/a/own-head`).then(res => res.text())).rejects.toBeInstanceOf(TypeError)
    expect(told).toEqual(['onError', 'handler'])
    expect(await (await fetch(`${origin}/a/next`)).text()).toBe('next')
  })

  // Node takes the body away from every answer that follows a 204 or a 304 it began: the client would wait for the bytes
  // the error's answer declares.
  for (const status of [204, 304]) {
    it(`sends the whole body of the error's answer when the refused one was a ${status}`, async () => {
      const routes = new Router('/a')
      routes.get('/bad-header').handler(ctx => {
        ctx.header('x-bad', 'a\r\nb')
        ctx.status(status).body()
      })
      const { port } = await serve(routes)

      const answer = await raw(port, 'GET /a/bad-header HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n')
      const [head, body] = answer.split('\r\n\r\n') as [string, string]

      expect(head.split('\r\n')[0]).toBe('HTTP/1.1 500 Internal Server Error')
      expect((JSON.parse(body) as { code: string }).code).toBe('ERR_INTERNAL')
    })
  }

  // The refused answer read the request body, so its connection could be kept; with that body cancelled, nothing reads
  // the rest of the upload, and a kept connection would stall on it.
  it('closes the connection of a refused answer that streamed the request body, once the upload is over', async () => {
    @Catch(TypeError)
    class Later implements ErrorHandler<TypeError> {
      async handle(ctx: IContext): Promise<object> {
        // Past the cancel of the refused stream, which reaches the request in microtasks.
        await new Promise(resolve => setImmediate(resolve))
        ctx.removeHeader('x-bad')
        ctx.status(422)
        return { handled: true }
      }
    }
    const size = 4 * MiB
    const routes = new Router('/a').catchBy([Later])
    routes
      .post('/echo')
      .body('stream')
      .bodyLimit(size)
      .handler(ctx => {
        ctx.header('x-bad', 'a\r\nb')
        return ctx.req.raw.body!
      })
    const { port } = await serve(routes)

    const socket = await connected(port)
    onTestFinished(() => void socket.destroy())
    const closed = once(socket, 'close')
    const answered = receive(socket, /"handled":true\}/)
    socket.write(`POST /a/echo HTTP/1.1\r\nhost: a\r\ncontent-length: ${size}\r\n\r\nhello`)
    const answer = await answered
    socket.write(Buffer.alloc(size - 5))

    expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 422 Unprocessable Entity')
    expect(answer).toMatch(/^connection: close/im)
    const [hadError] = (await closed) as [boolean]
    expect(hadError).toBe(false)
  })

  // The request never reached its handler, so nothing else tells the operator why it was answered 500.
  it('logs a request it cannot serve at all, and answers 500', async () => {
    const error = vi.fn()
    const routes = new Router('/a')
    routes.get('/').handler(() => 'never')
    const { app, origin } = await serve(routes, { logger: { error } })

    // The server's listener runs inside an open request scope, so the server cannot open the request's own.
    const server = app.instance as NetServer
    const listener = server.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void
    server.removeAllListeners('request')
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      app.container.requestScopeManager.enter(end => {
        res.once('close', () => void end())
        listener(req, res)
      })
    })
    const res = await fetch(`${origin}/a`)

    expect(res.status).toBe(500)
    expect(error.mock.calls.map(call => call[1])).toEqual(['Cannot serve the request'])
    expect((error.mock.calls[0]![0] as { err: Error }).err.name).toBe('ErrIllegalScopeState')
  })

  it("hands a `.body('buffer')` route a Buffer for a request a socket carried", async () => {
    const routes = new Router('/a')
    routes
      .post('/buf')
      .body('buffer')
      .handler(ctx => {
        const body = ctx.req.body() as Buffer
        return { isBuffer: Buffer.isBuffer(body), text: body.toString() }
      })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/buf`, {
      method: 'POST',
      body: 'raw bytes',
      headers: { 'content-type': 'text/plain' },
    })

    expect(await res.json()).toEqual({ isBuffer: true, text: 'raw bytes' })
  })

  // Node joins a short body into a pool shared with other bytes of the process, which code passing the buffer on would
  // pass on too: the body read whole is in a buffer of its own.
  it("hands a `.body('buffer')` route a short body in a buffer of its own", async () => {
    const routes = new Router('/a')
    routes
      .post('/own')
      .body('buffer')
      .handler(ctx => {
        const body = ctx.req.body() as Buffer
        return { text: body.toString(), own: body.byteOffset === 0 && body.buffer.byteLength === body.byteLength }
      })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/own`, {
      method: 'POST',
      body: 'raw bytes',
      headers: { 'content-type': 'text/plain' },
    })

    expect(await res.json()).toEqual({ text: 'raw bytes', own: true })
  })

  // Web code expects `Uint8Array`: on a `Buffer`, `slice()` would share the bytes rather than copy them.
  it('hands the chunks of a streamed body as plain Uint8Array, not Buffer', async () => {
    const routes = new Router('/a')
    routes
      .post('/chunks')
      .body('stream')
      .handler(async ctx => {
        const types = new Set<string>()
        for await (const chunk of ctx.req.body() as ReadableStream<Uint8Array>) {
          types.add(Object.getPrototypeOf(chunk).constructor.name)
        }
        return [...types]
      })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/chunks`, { method: 'POST', body: Buffer.alloc(256 * 1024, 1) })

    expect(await res.json()).toEqual(['Uint8Array'])
  })

  // An upload costs no second pass over its bytes: each chunk Node read is handed on, not copied.
  it('hands the bytes Node read over HTTP/1.1 to a streamed body without copying them', async () => {
    const routes = new Router('/a')
    routes
      .post('/same')
      .bodyLimit(8 * MiB)
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        const native: Buffer[] = []
        const streamed: Uint8Array[] = []
        let next = await reader.read()
        // Paused by the read under way: listening takes nothing from it, and sees each chunk Node reads from here on.
        ctx.platform.incoming.on('data', (chunk: Buffer) => native.push(chunk))
        while (next.done !== true) {
          streamed.push(next.value)
          next = await reader.read()
        }
        // Only a chunk that is its buffer whole is handed on as it is: one that is part of a larger buffer is copied.
        const whole = native.filter(n => n.byteOffset === 0 && n.byteLength === n.buffer.byteLength)
        const copied = whole.filter(
          n =>
            !streamed.some(
              c => c.buffer === n.buffer && c.byteOffset === n.byteOffset && c.byteLength === n.byteLength,
            ),
        )
        return { seen: whole.length > 0, copied: copied.length }
      })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/same`, { method: 'POST', body: Buffer.alloc(4 * 1024 * 1024, 1) })

    expect(await res.json()).toEqual({ seen: true, copied: 0 })
  })

  // `raw.body` already fails past the route's limit on Node: the streamed body is that stream, counted once.
  it("hands a `.body('stream')` route ctx.req.raw's own body stream", async () => {
    const routes = new Router('/a')
    routes
      .post('/same-stream')
      .body('stream')
      .handler(ctx => ({ same: ctx.req.body() === ctx.req.raw.body }))
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/a/same-stream`, { method: 'POST', body: 'ping' })

    expect(await res.json()).toEqual({ same: true })
  })

  // What waits to be read is measured in the bytes it came as, text included: a request read as text pauses at its
  // high-water mark of bytes, not of characters three times as large.
  it('pauses a request decoded as text once the bytes waiting reach its high-water mark', async () => {
    const firstRead = Promise.withResolvers<number>()
    const paused = Promise.withResolvers<boolean>()
    const routes = new Router('/a')
    routes
      .post('/text')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const incoming = ctx.platform.incoming
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        incoming.setEncoding('utf8')
        // Three bytes each: the last one brings the bytes waiting to the high-water mark.
        const characters = Math.ceil(incoming.readableHighWaterMark / 3)
        let received = 0
        incoming.on('data', (chunk: string) => {
          received += chunk.length
          if (received === characters) {
            paused.resolve(incoming.isPaused())
          }
        })
        firstRead.resolve(characters)
        const answer = { paused: await paused.promise }
        await reader.cancel()
        return answer
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const answered = receive(socket, /\{"paused":(true|false)\}/)
    socket.write('POST /a/text HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n')
    const text = '€'.repeat(await firstRead.promise)
    socket.write(`${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`)

    expect(await answered).toMatch(/\{"paused":true\}$/)
    socket.destroy()
  })

  // Text a route's read turned back into bytes is in a buffer of its own: Node encodes a short text into a pool shared
  // with other bytes of the process, which code passing the buffer on would pass on too.
  it('hands text read after an encoding was set as bytes in a buffer of their own', async () => {
    const firstRead = Promise.withResolvers<void>()
    const routes = new Router('/a')
    routes
      .post('/text')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        ctx.platform.incoming.setEncoding('utf8')
        firstRead.resolve()
        const next = await reader.read()
        assert(next.done !== true)
        const chunk = next.value
        await reader.cancel()
        return {
          text: Buffer.from(chunk).toString('utf8'),
          own: chunk.byteOffset === 0 && chunk.buffer.byteLength === chunk.byteLength,
        }
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const answered = receive(socket, /\}$/)
    socket.write('POST /a/text HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n')
    await firstRead.promise
    socket.write(`${Buffer.byteLength('€uro').toString(16)}\r\n€uro\r\n`)

    expect(JSON.parse((await answered).split('\r\n\r\n')[1]!)).toEqual({ text: '€uro', own: true })
    socket.destroy()
  })

  it('streams a body many times the read-ahead to its end, every byte in order', async () => {
    const routes = new Router('/a')
    routes
      .post('/count')
      .bodyLimit(8 * MiB)
      .body('stream')
      .handler(async ctx => {
        let size = 0
        let sum = 0
        for await (const chunk of ctx.req.body() as ReadableStream<Uint8Array>) {
          for (const byte of chunk) {
            sum = (sum * 31 + byte) % 1_000_000_007
          }
          size += chunk.byteLength
        }
        return { size, sum }
      })
    const { origin } = await serve(routes)
    const body = Buffer.alloc(4 * 1024 * 1024)
    for (let i = 0; i < body.length; i++) {
      body[i] = (i * 7 + (i >> 11)) & 0xff
    }
    let sum = 0
    for (const byte of body) {
      sum = (sum * 31 + byte) % 1_000_000_007
    }

    const res = await fetch(`${origin}/a/count`, { method: 'POST', body })

    expect(await res.json()).toEqual({ size: body.length, sum })
  })

  it('answers 100 Continue before reading a body the client holds back', async () => {
    const routes = new Router('/a')
    routes.post('/echo').handler(ctx => ctx.req.body() as string)
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.setEncoding('utf8')
    let received = ''
    const continued = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<void>()
    socket.on('data', chunk => {
      received += chunk
      if (received.startsWith('HTTP/1.1 100 Continue\r\n\r\n')) {
        continued.resolve()
      }
      if (received.endsWith('ping')) {
        answered.resolve()
      }
    })

    socket.write(
      'POST /a/echo HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\n',
    )
    await continued.promise
    socket.write('ping')
    await answered.promise
    socket.destroy()

    expect(received.split('\r\n\r\n')[1]!.startsWith('HTTP/1.1 200 OK')).toBe(true)
  })

  /** The head of a POST to `path` that declares `length` bytes and holds them back for a 100 Continue. */
  const expecting = (path: string, length: number) =>
    `POST ${path} HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Type: text/plain\r\nContent-Length: ${length}\r\n\r\n`

  it('answers a declared body over bodyLimit with 413, no 100, and connection: close', async () => {
    const routes = new Router('/a')
    routes
      .post('/limited')
      .bodyLimit(1 * KiB)
      .handler(() => 'never')
    const { port } = await serve(routes)

    const received = await raw(port, expecting('/a/limited', 2 * KiB))

    expect(received.startsWith('HTTP/1.1 413')).toBe(true)
    expect(received).not.toContain('100 Continue')
    expect(received.toLowerCase()).toContain('connection: close')
  })

  it('answers a request for no route with 404 and no 100, and closes the connection', async () => {
    const { port } = await serve(new Router('/a'))

    const received = await raw(port, expecting('/a/nowhere', 4))

    expect(received.startsWith('HTTP/1.1 404')).toBe(true)
    expect(received).not.toContain('100 Continue')
    expect(received.toLowerCase()).toContain('connection: close')
  })

  it('closes a connection whose client sent no body after a refusal, answering nothing more on it', async () => {
    const routes = new Router('/a')
    routes.get('/hello').handler(() => 'hello')
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.setEncoding('utf8')
    let received = ''
    socket.on('data', chunk => (received += chunk))
    const ended = once(socket, 'end')
    socket.write(expecting('/a/nowhere', 4))
    await receive(socket, /\r\n\r\n/)

    // The client never sends the body it declared, and asks again on the same connection.
    socket.write('GET /a/hello HTTP/1.1\r\nHost: x\r\n\r\n')
    await ended
    socket.destroy()

    expect(received.startsWith('HTTP/1.1 404')).toBe(true)
    expect(received.toLowerCase()).toContain('connection: close')
    expect(received.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 404'])
    expect(received).not.toContain('100 Continue')
  })

  it('sends the 100 when a hook reads ctx.platform.incoming itself', async () => {
    const routes = new Router('/a')
    routes
      .post('/direct')
      .onRequest(async ctx => {
        assert(ctx.platform.name === 'node')
        let bytes = 0
        for await (const chunk of ctx.platform.incoming) {
          bytes += (chunk as Buffer).byteLength
        }
        // The engine refuses a body read elsewhere: the hook answers itself.
        ctx.status(200).body(String(bytes))
      })
      .handler(() => 'never')
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.setEncoding('utf8')
    const continued = receive(socket, /^HTTP\/1\.1 100 Continue\r\n\r\n/)
    socket.write(expecting('/a/direct', 4))
    await continued
    const answered = receive(socket, /\r\n\r\n4$/)
    socket.write('ping')
    const answer = await answered
    socket.destroy()

    expect(answer.startsWith('HTTP/1.1 200 OK')).toBe(true)
  })

  it('keeps the own read of a custom request class, for a request sent its 100 and for one refused', async () => {
    let called = false
    const made: IncomingMessage[] = []
    const reads = new WeakMap<IncomingMessage, unknown>()
    class Counting extends IncomingMessage {
      constructor(socket: Socket) {
        super(socket)
        const read = this.read.bind(this)
        const own = (size?: number): unknown => {
          called = true
          return read(size)
        }
        // Configurable but not writable: an own method a class may define as well as assign.
        Object.defineProperty(this, 'read', { value: own, configurable: true, writable: false })
        reads.set(this, own)
        made.push(this)
      }
    }
    const routes = new Router('/a')
    routes
      .post('/count')
      .body('buffer')
      .handler(ctx => String((ctx.req.body() as Uint8Array).byteLength))
    const { port } = await serve(routes, { settings: { http: { IncomingMessage: Counting } } })

    const socket = await connected(port)
    socket.setEncoding('utf8')
    const continued = receive(socket, /^HTTP\/1\.1 100 Continue\r\n\r\n/)
    socket.write(expecting('/a/count', 4))
    await continued
    const answered = receive(socket, /\r\n\r\n4$/)
    socket.write('ping')
    const answer = await answered
    socket.destroy()
    const refused = await raw(port, expecting('/a/nowhere', 4))

    expect(answer.startsWith('HTTP/1.1 200 OK')).toBe(true)
    expect(refused.startsWith('HTTP/1.1 404')).toBe(true)
    expect(called).toBe(true)
    expect(made.map(req => req.read === reads.get(req))).toEqual([true, true])
  })

  it('sends the 100 when a hook reads the HTTP/2 stream of ctx.platform.incoming itself', async () => {
    const routes = new Router('/a')
    routes
      .post('/direct')
      .onRequest(async ctx => {
        assert(ctx.platform.name === 'node')
        let bytes = 0
        for await (const chunk of (ctx.platform.incoming as unknown as { stream: Readable }).stream) {
          bytes += (chunk as Buffer).byteLength
        }
        ctx.status(200).body(String(bytes))
      })
      .handler(() => 'never')
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const events: string[] = []
      const body = await new Promise<string>((resolve, reject) => {
        const stream = session.request(
          {
            ':method': 'POST',
            ':path': '/a/direct',
            'content-type': 'text/plain',
            'content-length': '4',
            expect: '100-continue',
          },
          { endStream: false },
        )
        let text = ''
        stream.setEncoding('utf8')
        stream.on('continue', () => {
          events.push('continue')
          stream.end('ping')
        })
        stream.on('response', headers => events.push(String(headers[':status'])))
        stream.on('data', chunk => (text += chunk))
        stream.on('end', () => resolve(text))
        stream.on('error', reject)
      })

      expect(events).toEqual(['continue', '200'])
      expect(body).toBe('4')
    } finally {
      session.close()
    }
  })

  // Read by the handler: a route reading its body with @Body('stream').
  it('fails the body read of a client that aborts its upload', async () => {
    const reading = Promise.withResolvers<void>()
    const failed = Promise.withResolvers<boolean>()
    const routes = new Router('/a')
    routes
      .post('/upload')
      .body('stream')
      .handler(async ctx => {
        reading.resolve()
        try {
          await new Response(ctx.req.body() as ReadableStream<Uint8Array>).text()
          failed.resolve(false)
        } catch {
          failed.resolve(true)
        }
        return 'late'
      })
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.write('POST /a/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\npi')
    await reading.promise
    socket.destroy()

    expect(await failed.promise).toBe(true)
  })

  // An upload cut short is told from one read whole: the read waiting for the rest fails, rather than end the body.
  it('fails the pending read of a streamed body when the client leaves mid-body', async () => {
    const pending = Promise.withResolvers<void>()
    const failure = Promise.withResolvers<unknown>()
    const routes = new Router('/a')
    routes
      .post('/upload')
      .body('stream')
      .handler(async ctx => {
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        const next = reader.read()
        pending.resolve()
        await next.then(
          () => failure.resolve(undefined),
          (err: unknown) => failure.resolve(err),
        )
        return 'late'
      })
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.write('POST /a/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 8\r\n\r\npi')
    await pending.promise
    socket.destroy()

    expect(await failure.promise).toBeInstanceOf(Error)
  })

  // A request destroyed before its body ended fails the read as aborted, as a web stream over it does.
  it('fails the pending read of a streamed body with an AbortError when the request is destroyed mid-body', async () => {
    const failure = Promise.withResolvers<unknown>()
    const routes = new Router('/a')
    routes
      .post('/upload')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        const next = reader.read()
        ctx.platform.incoming.destroy()
        await next.then(
          () => failure.resolve(undefined),
          (err: unknown) => failure.resolve(err),
        )
        return 'late'
      })
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.on('error', () => undefined)
    socket.write('POST /a/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 8\r\n\r\npi')

    expect(await failure.promise).toMatchObject({
      name: 'AbortError',
      code: 'ABORT_ERR',
      cause: { code: 'ERR_STREAM_PREMATURE_CLOSE' },
    })
    socket.destroy()
  })

  // A read that starts after the client left fails at once, rather than wait for bytes that never come.
  it('fails a read of a streamed body that starts after the client left', async () => {
    const firstRead = Promise.withResolvers<void>()
    const failure = Promise.withResolvers<unknown>()
    const routes = new Router('/a')
    routes
      .post('/late')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        // Not `once()`, which rejects on the `error` a client leaving emits.
        const incoming = ctx.platform.incoming
        const closed = new Promise(resolve => incoming.once('close', resolve))
        firstRead.resolve()
        await closed
        await reader.read().then(
          () => failure.resolve(undefined),
          (err: unknown) => failure.resolve(err),
        )
        return 'late'
      })
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.write('POST /a/late HTTP/1.1\r\nHost: x\r\nContent-Length: 8\r\n\r\npi')
    await firstRead.promise
    socket.destroy()

    expect(await failure.promise).toBeInstanceOf(Error)
  })

  // A connection that is no socket, such as a stream handed to the server, has no connection to read the rest on: a
  // route that cancels a read it started destroys the request, and nothing more of it is read.
  it('destroys the request of a connection that is no socket when the route cancels a read it started', async () => {
    const destroyed = Promise.withResolvers<boolean>()
    const routes = new Router('/a')
    routes
      .post('/cancel')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        await reader.cancel()
        destroyed.resolve(ctx.platform.incoming.destroyed)
        return 'cancelled'
      })
    const { app } = await serve(routes)
    const [client, server] = duplexPair()
    client.on('error', () => undefined)

    ;(app.instance as NetServer).emit('connection', server)
    client.write('POST /a/cancel HTTP/1.1\r\nHost: x\r\nContent-Length: 8\r\n\r\npi')

    expect(await destroyed.promise).toBe(true)
    client.destroy()
  })

  it('destroys the request of a connection that is no socket when the route cancels a ctx.req.raw read still waiting for the body', async () => {
    const outcome = Promise.withResolvers<{ read: unknown; destroyed: boolean }>()
    const routes = new Router('/a')
    routes
      .post('/wait')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const reader = ctx.req.raw.body!.getReader()
        await reader.read()
        const pending = reader.read()
        // The stream asks its source for the next chunk once the first pull has settled: cancelled after, the read
        // waits on the request.
        await new Promise(resolve => setImmediate(resolve))
        await reader.cancel()
        outcome.resolve({ read: await pending, destroyed: ctx.platform.incoming.destroyed })
        return 'cancelled'
      })
    const { app } = await serve(routes)
    const [client, server] = duplexPair()
    client.on('error', () => undefined)

    ;(app.instance as NetServer).emit('connection', server)
    client.write('POST /a/wait HTTP/1.1\r\nHost: x\r\nContent-Length: 8\r\n\r\npi')

    expect(await outcome.promise).toEqual({ read: { done: true, value: undefined }, destroyed: true })
    client.destroy()
  })

  // A text answer needs nothing from the request scope once Node holds it: ending the scope then keeps a slow reader
  // from holding every object of its request.
  it('ends the request scope of a text answer once Node has it, though the client has not read it', async () => {
    const ended = Promise.withResolvers<void>()
    class Session {}
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => ended.resolve()),
    )
    const routes = new Router('/a')
    routes
      .get('/large')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        deps.session.get()
        return 'x'.repeat(16 * 1024 * 1024)
      })
    const app = createWebApplication({ adapter: node(), container })
      .logger(b => b.use(newNoopLogger()))
      .mount(routes)
    apps.push(app)
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })

    const socket = await connected(address.port)
    socket.pause()
    socket.write('GET /a/large HTTP/1.1\r\nHost: x\r\n\r\n')

    await ended.promise
    socket.destroy()
  })

  it('keeps the request scope of a streamed answer until it has been sent', async () => {
    let destroyed = false
    class Session {}
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          destroyed = true
        }),
    )
    const routes = new Router('/a')
    routes
      .get('/streamed')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        deps.session.get()
        let sent = 0
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            // Read after the handler settled: the scope must still be open.
            if (sent === 3) {
              controller.enqueue(new TextEncoder().encode(String(destroyed)))
              controller.close()
              return
            }
            sent++
            controller.enqueue(new TextEncoder().encode('.'))
          },
        })
      })
    const app = createWebApplication({ adapter: node(), container })
      .logger(b => b.use(newNoopLogger()))
      .mount(routes)
    apps.push(app)
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })

    expect(await (await fetch(`${address.origin}/a/streamed`)).text()).toBe('...false')
  })

  // The response closed before the answer reached it, so it will not close again: the request must be let go at once,
  // or its scope never ends and close() waits for it forever.
  it('drains registered work after the client leaves before a streamed answer', async () => {
    let started!: () => void
    const running = new Promise<void>(resolve => (started = resolve))
    let destroyed!: () => void
    const scopeEnded = new Promise<void>(resolve => (destroyed = resolve))
    const work = Promise.withResolvers<void>()
    const events: string[] = []
    class Session {}
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => destroyed()),
    )
    const routes = new Router('/a')
    routes
      .get('/late')
      .inject(i => ({ session: i.provide(Session) }))
      .handler(async (ctx, deps) => {
        deps.session.get()
        ctx.server.waitUntil!(work.promise.then(() => void events.push('work')))
        started()
        if (!ctx.signal.aborted) {
          await once(ctx.signal, 'abort')
        }
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('late'))
            controller.close()
          },
        })
      })
    const app = createWebApplication({ adapter: node(), container })
      .logger(b => b.use(newNoopLogger()))
      .mount(routes)
      .onClose(() => void events.push('close'))
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })
    const socket = netConnect(address.port, '127.0.0.1', () =>
      socket.write('GET /a/late HTTP/1.1\r\nHost: localhost\r\n\r\n'),
    )
    socket.on('error', () => undefined)

    try {
      await running
      socket.destroy()
      await scopeEnded

      const stoppedListening = once(app.instance, 'close')
      const closing = app.close()
      await stoppedListening
      expect(events).toEqual([])

      work.resolve()
      await closing
      expect(events).toEqual(['work', 'close'])
    } finally {
      socket.destroy()
      work.resolve()
      await app.close()
    }
  })

  it('reports the socket peer through ctx.server and the address picker with a trusted proxy', async () => {
    const { origin } = await serve(new Router('/unused'), { settings: { trustProxy: '127.0.0.1' } })
    const headers = { 'x-forwarded-for': '203.0.113.1' }

    const response = await fetch(`${origin}/peer`, { headers })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ address: '127.0.0.1', remoteAddress: '127.0.0.1' })
  })

  it('follows the forwarding headers of a proxy trusted by address, and only of one', async () => {
    const routes = new Router('/a')
    routes.get('/scheme').handler(ctx => ctx.req.protocol)

    const trusted = createWebApplication({ adapter: node() })
      .server(() => ({ trustProxy: '127.0.0.1' }))
      .mount(routes)
    const other = createWebApplication({ adapter: node() })
      .server(() => ({ trustProxy: '10.0.0.0/8' }))
      .mount(routes)
    apps.push(trusted, other)
    await Promise.all([trusted.bootstrap(), other.bootstrap()])

    const headers = { 'x-forwarded-proto': 'https' }
    expect(await (await trusted.request('/a/scheme', { headers })).text()).toBe('https')
    expect(await (await other.request('/a/scheme', { headers })).text()).toBe('http')
  })

  // `res.destroyed` is still false right after its socket was destroyed: the engine must still hear the client is gone.
  it('aborts ctx.signal at once for a client whose socket is already destroyed', async () => {
    const seen = Promise.withResolvers<boolean>()
    const routes = new Router('/a')
    routes.get('/gone').handler(ctx => {
      assert(ctx.platform.name === 'node')
      ctx.platform.incoming.socket.destroy()
      seen.resolve(ctx.signal.aborted)
      return 'gone'
    })
    const { port } = await serve(routes)

    void raw(port, 'GET /a/gone HTTP/1.1\r\nHost: x\r\n\r\n').catch(() => undefined)

    expect(await seen.promise).toBe(true)
  })

  it('stops telling a watcher the client left once its watch is stopped', async () => {
    const platform = createNodePlatform(newNoopLogger())
    const reached = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    let stopped = 0
    let kept = 0
    const server = createServer((_, res) => {
      const x = { res, body: undefined } as Parameters<typeof platform.watch>[0]
      const stop = platform.watch(x, () => stopped++)
      platform.watch(x, () => kept++)
      stop()
      res.once('close', () => closed.resolve())
      reached.resolve()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    try {
      const socket = await connected(port)
      socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
      await reached.promise
      socket.destroy()
      await closed.promise

      expect([stopped, kept]).toEqual([0, 1])
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  // An engine whose request fails once it has to wait: what serving rejects with.
  const failing = (failure: unknown): HTTPServer => ({ serve: () => Promise.reject(failure) }) as unknown as HTTPServer

  // A forced close destroys the sockets first, so only the platform itself shows what it does with the failure.
  it.each([
    ['sends nothing for a request a forced close cut', new ErrHTTPServiceUnavailable('closed'), ''],
    ['answers 500 for a request that failed otherwise', new Error('unsendable'), 'HTTP/1.1 500'],
  ])('%s', async (_name, failure, start) => {
    const platform = createNodePlatform(newNoopLogger())
    const server = createServer((_, res) => serveNode(failing(failure), platform, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    try {
      const answer = await raw(port, 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')

      expect(answer.slice(0, 12)).toBe(start)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  // Left open, the client would wait for the rest of an answer nobody writes.
  it('cuts the connection of a request that failed once its head had gone', async () => {
    const platform = createNodePlatform(newNoopLogger())
    const server = createServer((_, res) => {
      res.writeHead(200, { 'content-length': '10' })
      res.write('part', () => serveNode(failing(new Error('the rest failed')), platform, res))
    })
    // Not a `finally`: a connection left open keeps the read below waiting, past the test's own timeout.
    onTestFinished(async () => {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    const answer = await raw(port, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n')

    expect(answer.startsWith('HTTP/1.1 200')).toBe(true)
    expect(answer.endsWith('\r\n\r\npart')).toBe(true)
  })

  it('throws for a body whose client has left, and never calls back', () => {
    const platform = createNodePlatform(newNoopLogger())
    const done = vi.fn()
    const incoming = new IncomingMessage(new Socket())
    incoming.destroy()
    const x = { res: new ServerResponse(incoming), body: undefined }

    expect(() => platform.readBody(x, 1 * MiB, 5, done)).toThrow(ErrHTTPBadRequest)
    expect(done).toHaveBeenCalledTimes(0)
  })

  it('refuses a body whose length is not the one the engine declared to readBody', async () => {
    const platform = createNodePlatform(newNoopLogger())
    const outcome = Promise.withResolvers<unknown>()
    const server = createServer((_, res) => {
      platform.readBody({ res, body: undefined }, 1 * MiB, 5, (...result) => {
        outcome.resolve(result[0] ?? 'read')
        res.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    try {
      void raw(port, 'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nConnection: close\r\n\r\nping')

      const error = await outcome.promise
      expect(error).toBeInstanceOf(ErrHTTPBadRequest)
      expect((error as ErrHTTPBadRequest).code).toBe('ERR_HTTP_BAD_REQUEST')
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('hooks on Node', () => {
  async function run(app: {
    run(options: { host: string; port: number }): Promise<{ address: { origin: string } }>
    close(): Promise<void>
  }): Promise<string> {
    apps.push(app)
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })
    return address.origin
  }

  function latch(): { promise: Promise<void>; release: () => void } {
    let release!: () => void
    const promise = new Promise<void>(resolve => (release = resolve))
    return { promise, release }
  }

  it('keeps the headers an onRequest hook set on the Node response', async () => {
    const origin = await run(
      createWebApplication({ adapter: node() })
        .onRequest(ctx => {
          assert(ctx.platform.name === 'node')
          ctx.platform.outgoing.setHeader('x-frame-options', 'DENY')
        })
        .mount(new Router('/x').get('/', () => 'x')),
    )

    const res = await fetch(`${origin}/x`)

    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(await res.text()).toBe('x')
  })

  // A streamed answer ends in a `close` event, outside the request's own continuation: onResponse is run inside it.
  it('lets onResponse resolve a request-scoped dependency after a streamed answer', async () => {
    class Session {
      readonly id = Math.random()
    }
    const ids: number[] = []
    const ended = latch()
    const container = new CaffeineIoC()
    container.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST))

    const origin = await run(
      createWebApplication({ adapter: node(), container })
        .onRequest(() => void ids.push(container.get(Session).id))
        .onResponse(() => {
          ids.push(container.get(Session).id)
          ended.release()
        })
        .mount(new Router('/x').get('/', () => Readable.toWeb(Readable.from(['a', 'b'])))),
    )

    expect(await (await fetch(`${origin}/x`)).text()).toBe('ab')
    await ended.promise

    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
  })

  /** An application recording how each request ends, and what settles once one has. */
  function ending(trace: string[]) {
    const ended = Promise.withResolvers<void>()
    const app = createWebApplication({ adapter: node() })
      .logger(b => b.use(newNoopLogger()))
      .onResponse(() => void trace.push('onResponse'))
      .onRequestEnd(() => {
        trace.push('onRequestEnd')
        ended.resolve()
      })
    return { app, ended: ended.promise }
  }

  const endless = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16 * 1024))
      },
    })

  it('runs onRequestAborted at once when the client leaves while the handler runs', async () => {
    const trace: string[] = []
    const started = latch()
    const aborted = latch()
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .onRequestAborted(() => {
          trace.push('onRequestAborted')
          aborted.release()
        })
        .mount(
          new Router('/x').get('/', async () => {
            started.release()
            await aborted.promise
            trace.push('handler')
            return 'late'
          }),
        ),
    )

    const socket = await connected(Number(new URL(origin).port))
    socket.write('GET /x HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    socket.destroy()
    await ended

    expect(trace).toEqual(['onRequestAborted', 'handler', 'onRequestEnd'])
  })

  // One watch of the client serves the hook, `ctx.signal` and the signal of `ctx.req.raw` alike.
  it('runs onRequestAborted at once when the client leaves an upload read through ctx.req.raw', async () => {
    const trace: string[] = []
    const started = latch()
    const aborted = latch()
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .onRequestAborted(() => {
          trace.push('onRequestAborted')
          aborted.release()
        })
        .mount(
          new Router('/x')
            .post('/')
            .body('stream')
            .handler(async ctx => {
              const request = ctx.req.raw
              await request.body!.getReader().read()
              started.release()
              await aborted.promise
              trace.push(`handler ${request.signal.aborted} ${ctx.signal.aborted}`)
              return 'late'
            }),
        ),
    )

    const socket = await connected(Number(new URL(origin).port))
    socket.write(`POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000\r\n\r\n${'a'.repeat(1000)}`)
    await started.promise
    socket.destroy()
    await ended

    expect(trace).toEqual(['onRequestAborted', 'handler true true', 'onRequestEnd'])
  })

  it('runs onRequestAborted when the client leaves a streamed answer', async () => {
    const trace: string[] = []
    const { app, ended } = ending(trace)
    const origin = await run(
      app.onRequestAborted(() => void trace.push('onRequestAborted')).mount(new Router('/x').get('/', endless)),
    )

    await raw(Number(new URL(origin).port), 'GET /x HTTP/1.1\r\nHost: x\r\n\r\n', /\r\n\r\n/)
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  // Fails after its first chunk, once `held` settles.
  const parted = (failure: Error, held: Promise<void>): Readable => {
    let sent = false
    return new Readable({
      read() {
        if (sent) {
          void held.then(() => this.destroy(failure))
          return
        }
        sent = true
        this.push('first')
      },
    })
  }

  it.each<[string, boolean, (ctx: IContext, source: Readable) => unknown]>(
    [true, false].flatMap(hooked => [
      ['a Node stream', hooked, (_ctx: IContext, source: Readable) => source],
      ['a web stream', hooked, (_ctx: IContext, source: Readable) => Readable.toWeb(source)],
      [
        'an answer with trailers',
        hooked,
        (ctx: IContext, source: Readable) => {
          ctx.trailer('x-v', () => 'v')
          return source
        },
      ],
    ]),
  )(
    'aborts ctx.signal with the failure of %s that fails part-way (onRequestAborted: %s)',
    async (_case, hooked, answer) => {
      const failure = new Error('the source failed')
      const reason = Promise.withResolvers<unknown>()
      const held = latch()
      const source = parted(failure, held.promise)
      const { app } = ending([])
      const hooks = hooked ? app.onRequestAborted(() => undefined) : app
      const origin = await run(
        hooks
          .onRequestEnd(ctx => reason.resolve(ctx.signal.reason))
          .mount(new Router('/x').get('/', ctx => answer(ctx as unknown as IContext, source) as ActionResult)),
      )

      const res = await fetch(`${origin}/x`)
      const reader = res.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
      held.release()

      await expect(reader.read()).rejects.toThrow()
      expect(await reason.promise).toBe(failure)
    },
  )

  it('aborts ctx.signal with an AbortError when the client leaves a streamed answer', async () => {
    const reason = Promise.withResolvers<unknown>()
    const { app } = ending([])
    const origin = await run(
      app.onRequestEnd(ctx => reason.resolve(ctx.signal.reason)).mount(new Router('/x').get('/', endless)),
    )

    await raw(Number(new URL(origin).port), 'GET /x HTTP/1.1\r\nHost: x\r\n\r\n', /\r\n\r\n/)

    expect(((await reason.promise) as Error).name).toBe('AbortError')
  })

  // The socket goes first and the response closes later: until then the pipe fails for the client that left.
  it('aborts ctx.signal with an AbortError when the connection goes while a chunk is on its way', async () => {
    const reason = Promise.withResolvers<unknown>()
    const { app } = ending([])
    const origin = await run(
      app
        .onRequestEnd(ctx => reason.resolve(ctx.signal.reason))
        .mount(
          new Router('/x').get('/', ctx => {
            assert(ctx.platform.name === 'node')
            const socket = (ctx.platform.outgoing as ServerResponse).socket!
            let sent = false
            return new Readable({
              read() {
                if (sent) {
                  socket.destroy()
                }
                sent = true
                this.push('chunk')
              },
            })
          }),
        ),
    )

    await fetch(`${origin}/x`)
      .then(res => res.text())
      .catch(() => undefined)

    expect(((await reason.promise) as Error).name).toBe('AbortError')
  })

  // Ended is not sent: the end is written but waits to be flushed, and the connection is destroyed, as a socket timeout
  // destroys one whose client has stopped reading. The socket's writes are held from the end on, as a full socket buffer
  // holds them.
  it('runs onRequestAborted when the connection of a streamed answer whose end is written but not sent is destroyed', async () => {
    const trace: string[] = []
    const endWritten = latch()
    let connection: Socket | undefined
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .mount(
          new Router('/x').get('/', ctx => {
            assert(ctx.platform.name === 'node')
            const res = ctx.platform.outgoing as ServerResponse
            connection = res.socket as Socket
            const held = connection as unknown as { _write: () => void; _writev: () => void }
            const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse
            res.end = ((...args: unknown[]) => {
              held._write = () => undefined
              held._writev = () => undefined
              const result = end(...args)
              endWritten.release()
              return result
            }) as typeof res.end
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(KiB))
                controller.close()
              },
            })
          }),
        ),
    )

    const client = await connected(Number(new URL(origin).port))
    client.on('error', () => undefined)
    try {
      client.write('GET /x HTTP/1.1\r\nHost: x\r\n\r\n')
      await endWritten.promise
      connection?.destroy()
      await ended
    } finally {
      client.destroy()
    }

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  it('runs onRequestAborted when an HTTP/2 client cancels a streamed answer', async () => {
    const trace: string[] = []
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .server(() => ({ http2: true }) as never)
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .mount(new Router('/x').get('/', endless)),
    )

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':path': '/x' })
      stream.on('error', () => undefined)
      await once(stream, 'response')
      stream.close(http2Constants.NGHTTP2_CANCEL)
      await ended
    } finally {
      session.close()
    }

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  // With no onRequestAborted hook nothing watches the client: how the answer ended says it alone.
  it('skips onResponse when the client leaves a streamed answer, with no onRequestAborted hook', async () => {
    const trace: string[] = []
    const { app, ended } = ending(trace)
    const origin = await run(app.mount(new Router('/x').get('/', endless)))

    await raw(Number(new URL(origin).port), 'GET /x HTTP/1.1\r\nHost: x\r\n\r\n', /\r\n\r\n/)
    await ended

    expect(trace).toEqual(['onRequestEnd'])
  })

  it('runs onResponse for a streamed answer sent whole', async () => {
    const trace: string[] = []
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .mount(new Router('/x').get('/', () => Readable.toWeb(Readable.from(['a', 'b'])))),
    )

    expect(await (await fetch(`${origin}/x`)).text()).toBe('ab')
    await ended

    expect(trace).toEqual(['onResponse', 'onRequestEnd'])
  })

  it('runs onRequestAborted for a streamed answer whose response was destroyed before it was sent', async () => {
    const trace: string[] = []
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .mount(
          new Router('/x').get('/', ctx => {
            assert(ctx.platform.name === 'node')
            ctx.platform.outgoing.destroy()
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(KiB))
                controller.close()
              },
            })
          }),
        ),
    )

    await raw(Number(new URL(origin).port), 'GET /x HTTP/1.1\r\nHost: x\r\n\r\n').catch(() => undefined)
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  it('runs onRequestAborted for a request a forced close cuts', async () => {
    const trace: string[] = []
    const started = latch()
    const held = latch()
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond))
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .mount(
          new Router('/x').get('/', async () => {
            started.release()
            await held.promise
            return 'late'
          }),
        ),
    )

    try {
      const answer = fetch(`${origin}/x`).catch(() => undefined)
      await started.promise
      await app.close().catch(() => undefined)
      await ended
      await answer
    } finally {
      held.release()
      // Closed above, and the close timed out on purpose.
      apps.pop()
    }

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  // The forced close, not the connection it destroys, is why what the handler watches aborts.
  it.each([
    ['without', false],
    ['with', true],
  ])(
    "aborts ctx.signal and ctx.req.raw's signal with the forced close's reason while the answer streams, %s an onRequestAborted hook",
    async (_, hooked) => {
      let ctxSignal: AbortSignal | undefined
      let rawSignal: AbortSignal | undefined
      const { app, ended } = ending([])
      const shutting = app.shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond))
      const origin = await run(
        (hooked ? shutting.onRequestAborted(() => undefined) : shutting).mount(
          new Router('/x').get('/', ctx => {
            ctxSignal = ctx.signal
            rawSignal = ctx.req.raw.signal
            return new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(16 * 1024))
              },
            })
          }),
        ),
      )
      const socket = await connected(Number(new URL(origin).port))

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        socket.write('GET /x HTTP/1.1\r\nHost: x\r\n\r\n')
        await receive(socket, /\r\n\r\n[\s\S]/)
        const closing = app.close().catch(() => undefined)
        await vi.advanceTimersByTimeAsync(50 * Millisecond)
        await closing
        await ended
      } finally {
        vi.useRealTimers()
        socket.destroy()
        // Closed above, and the close timed out on purpose.
        apps.pop()
      }

      expect(ctxSignal?.reason).toBeInstanceOf(ErrHTTPServiceUnavailable)
      expect(rawSignal?.reason).toBe(ctxSignal?.reason)
    },
  )

  // A forced close destroys the connection: the source a catch handler answered the timeout with is released unread.
  it('releases the source a catch handler answers the timeout with when a forced close cuts the request', async () => {
    const started = latch()
    const reading = latch()
    const released = latch()
    const never = latch()
    let releasedWith: unknown
    let timeout: unknown
    const idle: AsyncIterableIterator<unknown> = {
      [Symbol.asyncIterator]: () => idle,
      next: () => {
        reading.release()
        return new Promise<IteratorResult<unknown>>(() => undefined)
      },
      return: reason => {
        releasedWith = reason
        released.release()
        return Promise.resolve({ done: true, value: undefined })
      },
    }

    @Catch(ErrHTTPServiceUnavailable)
    class TimeoutSource implements ErrorHandler<ErrHTTPServiceUnavailable> {
      handle(_ctx: IContext, error: ErrHTTPServiceUnavailable) {
        timeout = error
        return idle
      }
    }

    const late = new Router('/t').catchBy([TimeoutSource])
    late
      .get('/idle')
      .timeout(1 * Second)
      .handler(async () => {
        started.release()
        await never.promise
        return 'never'
      })
    const { app } = ending([])
    const origin = await run(app.shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond)).mount(late))
    const socket = await connected(Number(new URL(origin).port))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      socket.write('GET /t/idle HTTP/1.1\r\nHost: x\r\n\r\n')
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)
      await reading.promise
      const closing = app.close().catch(() => undefined)
      await vi.advanceTimersByTimeAsync(50 * Millisecond)
      await closing
      await released.promise
    } finally {
      vi.useRealTimers()
      never.release()
      socket.destroy()
      apps.pop()
    }

    // The close's own error, not the timeout's: both are `ErrHTTPServiceUnavailable`.
    expect(releasedWith).toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(timeout).toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(releasedWith).not.toBe(timeout)
  })

  // The client leaving and the answer failing to go out are one abort, not two.
  it('runs onRequestAborted once when the answer cannot be sent either', async () => {
    const trace: string[] = []
    const started = latch()
    const aborted = latch()
    const { app, ended } = ending(trace)
    const origin = await run(
      app
        .onRequestAborted(() => {
          trace.push('onRequestAborted')
          aborted.release()
        })
        .mount(
          new Router('/x').get('/', async ctx => {
            started.release()
            await aborted.promise
            return ctx.header('x-bad', 'a\u0000b').body('late')
          }),
        ),
    )

    const socket = await connected(Number(new URL(origin).port))
    socket.write('GET /x HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    socket.destroy()
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  describe('trailers', () => {
    /** The head of a raw answer as lower-case lines. */
    const headOf = (received: string): string[] =>
      received.slice(0, received.indexOf('\r\n\r\n')).toLowerCase().split('\r\n')

    /** The body of a raw chunked answer, its chunks put together: sizes in hex, `0` ends. */
    function dechunk(text: string): string {
      let rest = text.slice(text.indexOf('\r\n\r\n') + 4)
      let decoded = ''
      for (;;) {
        const eol = rest.indexOf('\r\n')
        assert(eol >= 0, 'a chunk size line ends in CRLF')
        assert(/^[0-9a-f]+$/i.test(rest.slice(0, eol)), 'a chunk size line is hex digits')
        const size = parseInt(rest.slice(0, eol), 16)
        if (size === 0) {
          return decoded
        }
        decoded += rest.slice(eol + 2, eol + 2 + size)
        rest = rest.slice(eol + 2 + size + 2)
      }
    }

    const get = (path: string): string => `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`

    it('sends a trailer after a whole body, chunked and announced', async () => {
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-length', p => String((p as string).length))
        return 'hello'
      })
      const { port } = await serve(routes)

      const received = await raw(port, get('/t'))

      const head = headOf(received)
      expect(head[0]).toBe('http/1.1 200 ok')
      expect(head).toContain('transfer-encoding: chunked')
      expect(head).toContain('trailer: x-length')
      expect(head.filter(line => line.startsWith('content-length:'))).toEqual([])
      expect(received.endsWith('0\r\nx-length: 5\r\n\r\n')).toBe(true)
      expect(dechunk(received)).toBe('hello')
    })

    it('announces several trailers as one comma-separated list', async () => {
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-a', () => 'a').trailer('x-b', () => 'b')
        return 'hello'
      })
      const { port } = await serve(routes)

      const received = await raw(port, get('/t'))

      expect(headOf(received)).toContain('trailer: x-a, x-b')
    })

    it('sends a trailer after an empty body, computed from null', async () => {
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-seen', p => String(p))
        ctx.status(200)
      })
      const { port } = await serve(routes)

      const received = await raw(port, get('/t'))

      expect(received.endsWith('0\r\nx-seen: null\r\n\r\n')).toBe(true)
    })

    it('drops a content-length set on the native response when trailers follow', async () => {
      const origin = await run(
        createWebApplication({ adapter: node() })
          .logger(b => b.use(newNoopLogger()))
          .onRequest(ctx => {
            assert(ctx.platform.name === 'node')
            ;(ctx.platform.outgoing as ServerResponse).setHeader('content-length', '5')
          })
          .mount(
            new Router('/t').get('/', ctx => {
              ctx.trailer('x-v', () => 'v')
              return 'hello'
            }),
          ),
      )

      const received = await raw(Number(new URL(origin).port), get('/t'))

      const head = headOf(received)
      expect(head[0]).toBe('http/1.1 200 ok')
      expect(head).toContain('transfer-encoding: chunked')
      expect(head).toContain('trailer: x-v')
      expect(head.filter(line => line.startsWith('content-length:'))).toEqual([])
    })

    it("runs a trailer's function once the whole body has been written to the response", async () => {
      let written = 0
      const origin = await run(
        createWebApplication({ adapter: node() })
          .logger(b => b.use(newNoopLogger()))
          .onRequest(ctx => {
            assert(ctx.platform.name === 'node')
            const outgoing = ctx.platform.outgoing as ServerResponse
            const write = outgoing.write as (...args: unknown[]) => boolean
            outgoing.write = function (this: ServerResponse, chunk: Uint8Array, ...rest: unknown[]): boolean {
              written += chunk.byteLength
              return write.call(this, chunk, ...rest)
            } as typeof outgoing.write
          })
          .mount(
            new Router('/t').get('/', ctx => {
              ctx.trailer('x-written', () => String(written))
              return Readable.from(Array.from({ length: 128 }, () => Buffer.alloc(64 * KiB, 'x')))
            }),
          ),
      )

      const received = await raw(Number(new URL(origin).port), get('/t'))

      expect(received.endsWith('0\r\nx-written: 8388608\r\n\r\n')).toBe(true)
    })

    it('sends a trailer after a Node stream the handler returns', async () => {
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-null', p => String(p === null))
        return Readable.from(['a', 'b'])
      })
      const { port } = await serve(routes)

      const received = await raw(port, get('/t'))

      expect(received.endsWith('0\r\nx-null: true\r\n\r\n')).toBe(true)
      expect(dechunk(received)).toBe('ab')
    })

    it('sends a trailer after a web stream the handler returns', async () => {
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-null', p => String(p === null))
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('a'))
            controller.enqueue(new TextEncoder().encode('b'))
            controller.close()
          },
        })
      })
      const { port } = await serve(routes)

      const received = await raw(port, get('/t'))

      expect(received.endsWith('0\r\nx-null: true\r\n\r\n')).toBe(true)
      expect(dechunk(received)).toBe('ab')
    })

    it('cuts a streamed answer with a trailer when its source fails part-way, and logs it', async () => {
      const error = vi.fn()
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-sent', () => 'yes')
        let sent = false
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.error(new Error('the source failed'))
              return
            }
            sent = true
            controller.enqueue(new TextEncoder().encode('first'))
          },
        })
      })
      const { origin } = await serve(routes, { logger: { error } })

      // Cut before or after its head is flushed: either way the client never reads a whole answer.
      await expect(fetch(`${origin}/t`).then(res => res.text())).rejects.toThrow()

      const sending = error.mock.calls.filter(call => call[1] === 'Cannot send the streamed answer')
      expect(sending.length).toBe(1)
    })

    it('cancels the streamed answer with a trailer of a response destroyed before it is sent, and logs nothing', async () => {
      const error = vi.fn()
      const cancelled = Promise.withResolvers<void>()
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        assert(ctx.platform.name === 'node')
        ctx.trailer('x-sent', () => 'yes')
        ctx.platform.outgoing.destroy()
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(KiB))
          },
          cancel() {
            cancelled.resolve()
          },
        })
      })
      const { port } = await serve(routes, { logger: { error } })

      await raw(port, get('/t')).catch(() => undefined)
      await cancelled.promise

      expect(error).toHaveBeenCalledTimes(0)
    })

    it("runs a trailer's function in the request's frame of its call, when the answer is sent from outside it", async () => {
      class Session {}
      const container = new CaffeineIoC()
      container.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST))
      const gate = new EventEmitter()
      const entered = latch()
      const routes = new Router('/t')
      routes.get('/').handler(async ctx => {
        const seen = container.get(Session)
        ctx.trailer('x-same', () => String(container.get(Session) === seen))
        entered.release()
        await new Promise<void>(resolve =>
          gate.once('go', () => {
            ctx.body('x')
            resolve()
          }),
        )
      })
      const { port } = await serve(routes, { container })

      const received = raw(port, get('/t'))
      await entered.promise
      gate.emit('go')

      expect((await received).endsWith('0\r\nx-same: true\r\n\r\n')).toBe(true)
    })

    it('keeps a read body and its 100 Continue when trailers follow', async () => {
      const routes = new Router('/t')
      routes
        .post('/')
        .body('buffer')
        .handler(ctx => {
          ctx.trailer('x-v', () => 'v')
          return String((ctx.req.body() as Uint8Array).byteLength)
        })
      const { port } = await serve(routes)

      const socket = await connected(port)
      socket.setEncoding('utf8')
      const continued = receive(socket, /^HTTP\/1\.1 100 Continue\r\n\r\n/)
      socket.write(
        'POST /t HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\n',
      )
      await continued
      const answered = receive(socket, /\r\n0\r\nx-v: v\r\n\r\n$/)
      socket.write('ping')
      const answer = await answered
      socket.destroy()

      const head = headOf(answer)
      expect(head[0]).toBe('http/1.1 200 ok')
      expect(head).toContain('transfer-encoding: chunked')
      expect(dechunk(answer)).toBe('4')
    })

    it('releases the request when the client leaves while a trailer is computed', async () => {
      const trace: string[] = []
      const entered = latch()
      const held = latch()
      const { app, ended } = ending(trace)
      const origin = await run(
        app
          .onRequestAborted(() => void trace.push('onRequestAborted'))
          .mount(
            new Router('/t').get('/', ctx => {
              ctx.trailer('x-v', async () => {
                entered.release()
                await held.promise
                return 'v'
              })
              return 'hello'
            }),
          ),
      )

      try {
        const socket = await connected(Number(new URL(origin).port))
        socket.write('GET /t HTTP/1.1\r\nHost: x\r\n\r\n')
        await entered.promise
        expect(trace).toEqual([])
        socket.destroy()
        await ended

        expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
      } finally {
        held.release()
      }
    })

    it('releases the request once its answer has gone while an HTTP/2 upload stays open', async () => {
      const trace: string[] = []
      const { app, ended } = ending(trace)
      const origin = await run(
        app
          .server(() => ({ http2: true }) as never)
          .mount(
            new Router('/t').get('/', ctx => {
              ctx.trailer('x-v', () => 'v')
              return 'hello'
            }),
          ),
      )

      const session = http2Connect(origin)
      try {
        const stream = session.request({ ':path': '/t' }, { endStream: false })
        stream.on('error', () => undefined)
        const response = once(stream, 'response')
        const trailers = once(stream, 'trailers')
        stream.resume()
        const [head] = await response
        const [tail] = await trailers
        await ended

        expect(head[':status']).toBe(200)
        expect(head['content-length']).toBeUndefined()
        expect(tail['x-v']).toBe('v')
        expect(trace).toEqual(['onResponse', 'onRequestEnd'])
        expect(stream.closed).toBe(false)
        stream.close()
      } finally {
        session.close()
      }
    })

    it('releases the request as cut when an HTTP/2 client cancels while a trailer is computed', async () => {
      const trace: string[] = []
      const entered = latch()
      const held = latch()
      const { app, ended } = ending(trace)
      const origin = await run(
        app
          .onRequestAborted(() => void trace.push('onRequestAborted'))
          .server(() => ({ http2: true }) as never)
          .mount(
            new Router('/t').get('/', ctx => {
              ctx.trailer('x-v', async () => {
                entered.release()
                await held.promise
                return 'v'
              })
              return 'hello'
            }),
          ),
      )

      const session = http2Connect(origin)
      try {
        const stream = session.request({ ':path': '/t' }, { endStream: true })
        stream.on('error', () => undefined)
        stream.resume()
        await entered.promise
        stream.close(http2Constants.NGHTTP2_CANCEL)
        await ended

        expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
      } finally {
        held.release()
        session.close()
      }
    })

    it('sends a trailer after the empty body of an HTTP/1.1 205', async () => {
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-v', () => 'v')
        ctx.status(205)
      })
      const { port } = await serve(routes)

      const received = await raw(port, get('/t'))

      const head = headOf(received)
      expect(head[0]).toBe('http/1.1 205 reset content')
      expect(head).toContain('transfer-encoding: chunked')
      expect(head).toContain('trailer: x-v')
      expect(dechunk(received)).toBe('')
      expect(received.endsWith('\r\n\r\n0\r\nx-v: v\r\n\r\n')).toBe(true)
    })

    // Node ends an HTTP/2 stream with the HEADERS frame of a 205: no trailer could follow it.
    it('sends an HTTP/2 205 as it is, without trailers', async () => {
      const calls = vi.fn(() => 'v')
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-v', calls)
        ctx.status(205)
      })
      const { origin } = await serve(routes, { settings: { http2: true } })

      const session = http2Connect(origin)
      try {
        const stream = session.request({ ':path': '/t' }, { endStream: true })
        const trailers = vi.fn()
        stream.on('trailers', trailers)
        const [head] = (await once(stream, 'response')) as [Record<string, unknown>]
        stream.resume()
        await once(stream, 'end')

        expect(head[':status']).toBe(205)
        expect(head.trailer).toBeUndefined()
        expect(head['content-length']).toBe('0')
        expect(trailers).toHaveBeenCalledTimes(0)
        expect(calls).toHaveBeenCalledTimes(0)
      } finally {
        session.close()
      }
    })

    it('sends an HTTP/1.0 request the answer as it is, without trailers', async () => {
      const calls = vi.fn(() => 'v')
      const routes = new Router('/t')
      routes.get('/').handler(ctx => {
        ctx.trailer('x-v', calls)
        return 'hello'
      })
      const { port } = await serve(routes)

      const received = await raw(port, 'GET /t HTTP/1.0\r\nHost: x\r\n\r\n')

      const head = headOf(received)
      expect(head[0]).toBe('http/1.1 200 ok')
      expect(head).toContain('content-length: 5')
      expect(head.filter(line => line.startsWith('trailer:'))).toEqual([])
      expect(received.slice(received.indexOf('\r\n\r\n') + 4)).toBe('hello')
      expect(calls).toHaveBeenCalledTimes(0)
    })
  })
})

describe('the request body on Node', () => {
  async function listen(app: App): Promise<number> {
    apps.push(app)
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })
    return address.port
  }

  function echo(): AnyRouter {
    const routes = new Router('/b')
    routes.post('/echo').handler(ctx => ctx.req.body())
    return routes
  }

  const text = (body: string, extra = '') =>
    `POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\n${extra}Content-Length: ${body.length}\r\n\r\n${body}`

  // An onRequest hook that starts reading the body through Node's own request, ahead of the route, and stops at the
  // first chunk: it goes on, or fails with `failure`.
  function readFirstChunk(failure?: Error): (ctx: IContext) => Promise<void> {
    return ctx => {
      assert(ctx.platform.name === 'node')
      const req = ctx.platform.incoming
      return new Promise<void>((resolve, reject) => {
        req.once('data', () => {
          req.pause()
          if (failure === undefined) {
            resolve()
          } else {
            reject(failure)
          }
        })
      })
    }
  }

  it('reads a body whole and keeps the connection', async () => {
    const { port } = await serve(echo())

    const answer = await raw(port, text('ping'), /ping$/)

    expect(answer.startsWith('HTTP/1.1 200 OK')).toBe(true)
    expect(answer).toMatch(/\r\nConnection: keep-alive\r\n/i)
  })

  it('answers 413 to a declared length over the limit and closes the connection', async () => {
    const { port } = await serve(echo(), { settings: { bodyLimit: 10 * Byte } })

    const answer = await raw(port, text('x'.repeat(11)))

    expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
    expect(answer).toMatch(/\r\nConnection: close\r\n/i)
  })

  // The refusal closes the connection, whatever answer an error handler makes of it.
  it('closes the connection after refusing a body declared over the limit, though a handler answers 400', async () => {
    const routes = new Router('/b')
    routes
      .post('/echo')
      .bodyLimit(6 * Byte)
      .catchBy([TooLargeAsBadRequest])
      .handler(ctx => ctx.req.body())
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')
    const closed = once(socket, 'close')

    const answered = receive(socket, /too large$/)
    socket.write('POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 12\r\n\r\nping')
    const received = await answered

    expect(received.startsWith('HTTP/1.1 400')).toBe(true)
    expect(received).toMatch(/\r\nConnection: close\r\n/i)
    await closed
  })

  it('answers 413 to a chunked body over the limit and closes the connection', async () => {
    const { port } = await serve(echo(), { settings: { bodyLimit: 10 * Byte } })

    const answer = await raw(
      port,
      'POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\nb\r\nxxxxxxxxxxx\r\n0\r\n\r\n',
    )

    expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
    expect(answer).toMatch(/\r\nConnection: close\r\n/i)
  })

  // A body nothing read is dropped once the answer has gone, as Node drops it, so the connection serves the next
  // request: closing under a client still sending would reset the connection before it read the answer.
  it('keeps the connection after a 415 that left the body unread, and serves the next request on it', async () => {
    const routes = echo()
    routes.get('/next').handler(() => 'next')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const answered = receive(socket, /next$/)
    socket.write('POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/xml\r\nContent-Length: 4\r\n\r\n<a/>')
    socket.write('GET /b/next HTTP/1.1\r\nHost: x\r\n\r\n')
    const received = await answered

    expect(received.startsWith('HTTP/1.1 415')).toBe(true)
    expect(received).toMatch(/\r\nConnection: keep-alive\r\n/i)
    expect(received).toMatch(/HTTP\/1\.1 200 OK\r\n/)
    socket.destroy()
  })

  it('keeps the connection after an early answer that left the body unread, and serves the next request on it', async () => {
    const routes = new Router('/b')
    routes
      .post('/echo')
      .onRequest(ctx => void ctx.status(401).body('no'))
      .handler(() => 'never')
    routes.get('/next').handler(() => 'next')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const refused = receive(socket, /no$/)
    socket.write('POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    const first = await refused
    expect(first.startsWith('HTTP/1.1 401')).toBe(true)
    expect(first).toMatch(/\r\nConnection: keep-alive\r\n/i)

    const served = receive(socket, /next$/)
    socket.write('pong')
    socket.write('GET /b/next HTTP/1.1\r\nHost: x\r\n\r\n')
    expect((await served).startsWith('HTTP/1.1 200')).toBe(true)
    socket.destroy()
  })

  // Only the server refusing the body as too large closes at once: any answer a guard sends to a body declared over the
  // limit, a 413 among them, keeps the connection while the body is dropped, up to the limit.
  it.each([401, 413])(
    'answers keep-alive to a guard %i on a body declared over the limit, then cuts once it passes',
    async status => {
      const routes = new Router('/b')
      routes
        .post('/echo')
        .bodyLimit(6 * Byte)
        .onRequest(ctx => void ctx.status(status).body('no'))
        .handler(() => 'never')
      const { port } = await serve(routes)
      const socket = await connected(port)
      socket.setEncoding('utf8')
      const closed = once(socket, 'close')

      const refused = receive(socket, /no$/)
      socket.write('POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 12\r\n\r\nping')
      const first = await refused
      expect(first.startsWith(`HTTP/1.1 ${status}`)).toBe(true)
      expect(first).toMatch(/\r\nConnection: keep-alive\r\n/i)
      socket.write('pongping')

      await closed
    },
  )

  // A body read through `ctx.req.raw` once the answer has gone was dropped, not read by something else.
  it('fails a read of ctx.req.raw that starts once the answer has gone', async () => {
    const answered = Promise.withResolvers<void>()
    let late: Promise<unknown> = Promise.resolve()
    const routes = new Router('/b')
    routes
      .post('/late')
      .onRequest(ctx => {
        const request = ctx.req.raw
        late = answered.promise
          .then(() => request.arrayBuffer())
          .then(
            () => undefined,
            (err: unknown) => err,
          )
        ctx.status(202).body('accepted')
      })
      .handler(() => 'never')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const accepted = receive(socket, /accepted$/)
    socket.write('POST /b/late HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    expect((await accepted).startsWith('HTTP/1.1 202')).toBe(true)
    answered.resolve()

    expect(await late).toMatchObject({ code: 'ERR_REQUEST_BODY_DISCARDED' })
    socket.destroy()
  })

  // No route matched: the body is dropped up to the server's limit.
  it('keeps the connection after a 404 on a request that carries a body', async () => {
    const routes = new Router('/b')
    routes.get('/next').handler(() => 'next')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const answered = receive(socket, /next$/)
    socket.write('POST /nowhere HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\nping')
    socket.write('GET /b/next HTTP/1.1\r\nHost: x\r\n\r\n')
    const received = await answered

    expect(received.startsWith('HTTP/1.1 404')).toBe(true)
    expect(received).toMatch(/\r\nConnection: keep-alive\r\n/i)
    expect(received).toMatch(/HTTP\/1\.1 200 OK\r\n/)
    socket.destroy()
  })

  // The body dropped after the answer is held to the request's limit: a client cannot hold the connection by sending
  // on.
  it('closes the connection when a body nothing read goes over its limit after the answer', async () => {
    const routes = new Router('/b')
    routes
      .post('/echo')
      .bodyLimit(6 * Byte)
      .onRequest(ctx => void ctx.status(401).body('no'))
      .handler(() => 'never')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')
    const closed = once(socket, 'close')

    const refused = receive(socket, /no$/)
    socket.write(
      'POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n',
    )
    const first = await refused
    expect(first.startsWith('HTTP/1.1 401')).toBe(true)
    expect(first).toMatch(/\r\nConnection: keep-alive\r\n/i)
    socket.write('6\r\npongpo\r\n')

    await closed
  })

  // A route that answers before its body has arrived, and reads on, as a server refusing a token does: the client is
  // still sending, and closing under it would reset the connection before it read the answer.
  function answeringEarly(limit = 1 * MiB): AnyRouter {
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .bodyLimit(limit)
      .handler(ctx => {
        void new Response(ctx.req.body() as ReadableStream<Uint8Array>).arrayBuffer().catch(() => undefined)
        return ctx.status(401).body('no')
      })
    routes.get('/next').handler(() => 'next')
    return routes
  }

  it('keeps the connection of a route that answered while it reads the body, and serves the next request on it', async () => {
    const { port } = await serve(answeringEarly())
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const refused = receive(socket, /no$/)
    socket.write('POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    const first = await refused

    expect(first.startsWith('HTTP/1.1 401')).toBe(true)
    expect(first).toMatch(/\r\nConnection: keep-alive\r\n/i)

    const served = receive(socket, /next$/)
    socket.write('pong')
    socket.write('GET /b/next HTTP/1.1\r\nHost: x\r\n\r\n')
    expect((await served).startsWith('HTTP/1.1 200')).toBe(true)
    socket.destroy()
  })

  it('closes the connection when the read of a route that answered early goes over its limit', async () => {
    const { port } = await serve(answeringEarly(6 * Byte))
    const socket = await connected(port)
    socket.setEncoding('utf8')
    const closed = once(socket, 'close')

    const refused = receive(socket, /no$/)
    socket.write(
      'POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n',
    )
    expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)
    socket.write('6\r\npongpo\r\n0\r\n\r\n')

    await closed
  })

  // A route that takes the body and never reads it must not hold the connection until Node's `requestTimeout`: the
  // body is larger than every buffer between the socket and the route.
  it('serves the next request on the connection of a route that answered early and never read the body it took', async () => {
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .bodyLimit(4 * MiB)
      .handler(ctx => {
        ;(ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        return ctx.status(401).body('no')
      })
    routes.get('/next').handler(() => 'next')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const body = Buffer.alloc(2 * MiB, 'x')
    const refused = receive(socket, /no$/)
    socket.write(
      `POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n`,
    )
    expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)

    const served = receive(socket, /next$/)
    socket.write(body)
    socket.write('GET /b/next HTTP/1.1\r\nHost: x\r\n\r\n')
    expect((await served).startsWith('HTTP/1.1 200')).toBe(true)
    socket.destroy()
  })

  // In process, the request has no socket to cut: a route that cancels its read once the head is out still has its
  // answer end.
  it('ends the answer of an in-process route that cancels its read after its head is out', async () => {
    const head = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    let cancelled: Promise<void> = Promise.resolve()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(ctx => {
        const body = ctx.req.body() as ReadableStream<Uint8Array>
        cancelled = head.promise.then(() => body.cancel())
        return new ReadableStream<Uint8Array>({
          start: controller => {
            controller.enqueue(new Uint8Array(0))
            answer.resolve(controller)
          },
        })
      })
    const app = createWebApplication({ adapter: node() })
      .logger(b => b.use(newNoopLogger()))
      .mount(routes)
    apps.push(app)
    await app.bootstrap()

    const res = await app.request('/b/early', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'ping',
    })
    head.resolve()
    await cancelled
    ;(await answer.promise).close()

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  // Once its answer has gone, the route cannot read what is left: the server discards it to keep the connection.
  it('fails the read of a route that answered early once the answer has gone', async () => {
    let failure: Promise<unknown> = Promise.resolve()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(ctx => {
        failure = readAll(ctx.req.body() as ReadableStream<Uint8Array>).then(
          () => undefined,
          (err: unknown) => err,
        )
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const refused = receive(socket, /no$/)
    socket.write('POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)

    expect(await failure).toMatchObject({ code: 'ERR_REQUEST_BODY_DISCARDED' })
    socket.destroy()
  })

  // What arrived of the body before the answer, and the route did not read, goes with the rest: its read fails once the
  // answer has gone, as it does for bytes still to come.
  it('fails the read of a route that answered early though the rest of its body had arrived', async () => {
    const firstRead = Promise.withResolvers<void>()
    const afterAnswer = Promise.withResolvers<unknown>()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const ended = once(ctx.platform.incoming, 'end')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        firstRead.resolve()
        await ended
        ctx.platform.outgoing.once('finish', () => {
          reader.read().then(
            result => afterAnswer.resolve(result),
            (err: unknown) => afterAnswer.resolve(err),
          )
        })
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const refused = receive(socket, /no$/)
    socket.write('POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    await firstRead.promise
    socket.write('pong')
    expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)

    expect(await afterAnswer.promise).toMatchObject({ code: 'ERR_REQUEST_BODY_DISCARDED' })
    socket.destroy()
  })

  // A read the route cancelled closes the connection, whatever of the body had arrived by then.
  it('closes the connection of a route that cancels its read though the rest of its body had arrived', async () => {
    const firstRead = Promise.withResolvers<void>()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        const ended = once(ctx.platform.incoming, 'end')
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        firstRead.resolve()
        await ended
        await reader.cancel()
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const refused = receive(socket, /no$/)
    socket.write('POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    await firstRead.promise
    socket.write('pong')
    const answer = await refused

    expect(answer.startsWith('HTTP/1.1 401')).toBe(true)
    expect(answer).toMatch(/\r\nConnection: close\r\n/i)
    socket.destroy()
  })

  // A body something other than the route's stream started reading is left as it is: a kept connection would hold it
  // half-read, and the next request on it would never be served.
  it('closes the connection after an onRequest hook read part of the body and stopped', async () => {
    const routes = new Router('/b')
    routes.post('/partial').handler(() => 'never')
    const port = await listen(
      createWebApplication({ adapter: node() })
        .logger(b => b.use(newNoopLogger()))
        .onRequest(readFirstChunk(new Error('stopped')))
        .mount(routes),
    )
    const socket = await connected(port)
    socket.setEncoding('utf8')

    const answered = receive(socket, /\r\n\r\n/)
    socket.write('POST /b/partial HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
    const received = await answered

    expect(received.startsWith('HTTP/1.1 500')).toBe(true)
    expect(received).toMatch(/\r\nConnection: close\r\n/i)
    socket.destroy()
  })

  // The head goes out on a kept connection while the answer streams; the read that then goes over its limit leaves the
  // rest of the body unread, so the connection closes once the answer ends.
  it('closes the connection when a read goes over its limit while the answer streams', async () => {
    const answer = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    let failure: Promise<unknown> = Promise.resolve()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .bodyLimit(6 * Byte)
      .handler(ctx => {
        failure = readAll(ctx.req.body() as ReadableStream<Uint8Array>).then(
          () => undefined,
          (err: unknown) => err,
        )
        // A first chunk sends the head: Node holds it until the body starts.
        return new ReadableStream<Uint8Array>({
          start: controller => {
            controller.enqueue(new TextEncoder().encode('a'))
            answer.resolve(controller)
          },
        })
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')
    const closed = once(socket, 'close')

    const headed = receive(socket, /\r\n\r\n/)
    socket.write(
      'POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n',
    )
    const received = await headed
    expect(received.startsWith('HTTP/1.1 200')).toBe(true)
    expect(received).toMatch(/\r\nConnection: keep-alive\r\n/i)

    socket.write('6\r\npongpo\r\n')
    expect(await failure).toMatchObject({ code: 'ERR_HTTP_CONTENT_TOO_LARGE' })
    ;(await answer.promise).close()

    await closed
  })

  it('closes the connection when a route cancels its read before answering', async () => {
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(async ctx => {
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        await reader.cancel()
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.setEncoding('utf8')
    const closed = once(socket, 'close')

    const refused = receive(socket, /no$/)
    socket.write('POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')

    expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)
    await closed
  })

  /** Resolves once `req` can take more, has closed, or `answered` has settled; leaves no listener behind. */
  function writable(req: ReturnType<typeof httpRequest>, answered: Promise<unknown>): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        req.off('drain', done)
        req.off('close', done)
        resolve()
      }
      req.on('drain', done)
      req.on('close', done)
      void answered.then(done, done)
    })
  }

  /**
   * Sends `size` bytes chunked to `path` with `node:http`, each write waiting for the socket to drain, until the server
   * answers; then ends the body, as a client that read the answer does. Its status and body, the socket's close, and
   * what failed on the client after the answer: a reset shows there. Rejects when the client fails before it reads the
   * answer. `onHead` runs once the head has arrived, before the body is read; `headers` go with the request.
   */
  async function sendUntilAnswered(
    port: number,
    path: string,
    size: number,
    onHead?: () => void,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string; closed: Promise<unknown>; failures: unknown[] }> {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked', ...headers },
    })
    const [socket] = (await once(req, 'socket')) as [Socket]
    const closed = new Promise(resolve => socket.once('close', resolve))
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      req.once('response', resolve)
      req.once('error', reject)
    })

    const chunk = new Uint8Array(64 * 1024)
    let answered = false
    void (async () => {
      for (let sent = 0; sent < size; sent += chunk.byteLength) {
        if (answered || req.destroyed) {
          return
        }
        if (!req.write(chunk)) {
          await writable(req, response)
        }
      }
      // No answer before the end of the body: the server waits for it, which a test sees as a wrong status.
      req.end()
    })()

    const res = await response
    answered = true
    const failures: unknown[] = []
    req.on('error', (err: NodeJS.ErrnoException) => failures.push(err.code))
    req.end()
    onHead?.()
    res.setEncoding('utf8')
    let body = ''
    res.on('data', (part: string) => (body += part))
    await new Promise(resolve => {
      res.once('end', resolve)
      res.once('close', resolve)
    })
    return { status: res.statusCode!, body, closed, failures }
  }

  // RFC 9112 §9.6: closed at once under a client still sending, a connection is reset, and the client can lose the
  // answer it has not read yet. It is half-closed instead, and what the client still sends is read and dropped.
  it('answers a client still sending after the route cancels its read, then closes the connection', async () => {
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(async ctx => {
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        await reader.cancel()
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)

    const { status, body, closed, failures } = await sendUntilAnswered(port, '/b/early', 32 * MiB)

    expect([status, body]).toEqual([401, 'no'])
    await closed
    expect(failures).toEqual([])
  })

  it('answers 413 to a client still sending a streamed body over the limit, then closes the connection', async () => {
    const routes = new Router('/b')
    routes
      .post('/stream')
      .bodyLimit(1 * MiB)
      .body('stream')
      .handler(async ctx => {
        for await (const _ of ctx.req.body() as ReadableStream<Uint8Array>) {
          // Read until the limit fails the read.
        }
        return 'read'
      })
    const { port } = await serve(routes)

    const { status, closed, failures } = await sendUntilAnswered(port, '/b/stream', 32 * MiB)

    expect(status).toBe(413)
    await closed
    expect(failures).toEqual([])
  })

  it('answers 413 to a client still sending a body over the limit, then closes the connection', async () => {
    const { port } = await serve(echo(), { settings: { bodyLimit: 1 * MiB } })

    const { status, closed, failures } = await sendUntilAnswered(port, '/b/echo', 32 * MiB)

    expect(status).toBe(413)
    await closed
    expect(failures).toEqual([])
  })

  // The route's stream is piped through the limit, so its cancel reaches the platform only once the answer has started.
  it('answers a client still sending after the route cancels a read it never started, then closes the connection', async () => {
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(async ctx => {
        await (ctx.req.body() as ReadableStream<Uint8Array>).cancel()
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)

    const { status, body, closed, failures } = await sendUntilAnswered(port, '/b/early', 32 * MiB)

    expect([status, body]).toEqual([401, 'no'])
    await closed
    expect(failures).toEqual([])
  })

  it('answers a client that asked to close, still sending after the route cancels a read it never started', async () => {
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(async ctx => {
        await (ctx.req.body() as ReadableStream<Uint8Array>).cancel()
        return ctx.status(401).body('no')
      })
    const { port } = await serve(routes)

    const { status, body, closed, failures } = await sendUntilAnswered(port, '/b/early', 32 * MiB, undefined, {
      connection: 'close',
    })

    expect([status, body]).toEqual([401, 'no'])
    await closed
    expect(failures).toEqual([])
  })

  it("reads on a body the route cancels once its answer's head is out, then closes the connection", async () => {
    const head = Promise.withResolvers<void>()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .handler(ctx => {
        const body = ctx.req.body() as ReadableStream<Uint8Array>
        return new ReadableStream<Uint8Array>({
          start: controller => controller.enqueue(new TextEncoder().encode('a')),
          pull: async controller => {
            await head.promise
            await body.cancel()
            controller.enqueue(new TextEncoder().encode('b'))
            controller.close()
          },
        })
      })
    const { port } = await serve(routes)

    const { status, body, closed, failures } = await sendUntilAnswered(port, '/b/early', 32 * MiB, () => head.resolve())

    expect([status, body]).toEqual([200, 'ab'])
    await closed
    expect(failures).toEqual([])
  })

  // The answer has gone whole and the connection reads on: a request that follows is not served, and holds nothing open.
  it('closes a connection reading on after its answer once a request follows the rest of the body', async () => {
    const head = Promise.withResolvers<void>()
    let server: Socket | undefined
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        server = ctx.platform.incoming.socket as Socket
      })
      .handler(ctx => {
        const body = ctx.req.body() as ReadableStream<Uint8Array>
        return new ReadableStream<Uint8Array>({
          start: controller => controller.enqueue(new TextEncoder().encode('a')),
          pull: async controller => {
            await head.promise
            await body.cancel()
            controller.enqueue(new TextEncoder().encode('b'))
            controller.close()
          },
        })
      })
    const { app, port } = await serve(routes)
    let requests = 0
    const pipelined = Promise.withResolvers<void>()
    ;(app.instance as NetServer).on('request', () => {
      if (++requests === 2) {
        pipelined.resolve()
      }
    })
    const { socket } = await halfOpen(port)

    try {
      socket.setEncoding('utf8')
      const started = receive(socket, /\r\n\r\n/)
      // The server's half-close once the answer has gone: it reads on from here.
      const readingOn = once(socket, 'end')
      socket.write(
        'POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n',
      )
      socket.write('4\r\nping\r\n')
      await started
      head.resolve()
      await readingOn

      socket.write('0\r\n\r\nGET /b/early HTTP/1.1\r\nHost: x\r\n\r\n')
      await pipelined.promise

      expect(server?.destroyed).toBe(true)
    } finally {
      socket.destroy()
    }
  })

  it('reads on a body nothing read that goes over its limit after the answer, then closes the connection', async () => {
    const routes = new Router('/b')
    routes
      .post('/echo')
      .bodyLimit(1 * MiB)
      .onRequest(ctx => void ctx.status(401).body('no'))
      .handler(() => 'never')
    const { port } = await serve(routes)
    const socket = netConnect({ port, host: '127.0.0.1', allowHalfOpen: true })
    await once(socket, 'connect')
    const errors: unknown[] = []
    socket.on('error', (err: NodeJS.ErrnoException) => errors.push(err.code))
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.setEncoding('utf8')

    try {
      const answered = receive(socket, /no$/)
      socket.write('POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n')
      expect((await answered).startsWith('HTTP/1.1 401')).toBe(true)

      const chunk = `10000\r\n${'x'.repeat(64 * 1024)}\r\n`
      for (let sent = 0; sent < 8 * MiB && !socket.destroyed; sent += 64 * 1024) {
        if (!socket.write(chunk)) {
          await new Promise<void>(resolve => {
            const done = () => {
              socket.off('drain', done)
              socket.off('close', done)
              resolve()
            }
            socket.on('drain', done)
            socket.on('close', done)
          })
        }
      }
      socket.end('0\r\n\r\n')
      await closed

      expect(errors).toEqual([])
    } finally {
      socket.destroy()
    }
  })

  // The engine is still reading the body when the timeout answers: the answer closes the connection under the client.
  it('answers a client still sending when the handler times out during the body read, then closes the connection', async () => {
    const started = Promise.withResolvers<void>()
    const routes = new Router('/b')
    routes
      .post('/slow')
      .onRequest(() => started.resolve())
      .handler(ctx => ctx.req.body())
    const { port } = await serve(routes, { settings: { bodyLimit: 64 * MiB, handlerTimeout: 1 * Second } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const sent = sendUntilAnswered(port, '/b/slow', 1024 * MiB)
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)
      const { status, closed, failures } = await sent

      expect(status).toBe(503)
      await closed
      expect(failures).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  /** A socket that stays open when the server closes its end, as a client still sending does. */
  async function halfOpen(port: number): Promise<{ socket: Socket; closed: Promise<unknown> }> {
    const socket = netConnect({ port, host: '127.0.0.1', allowHalfOpen: true })
    await once(socket, 'connect')
    // The server cuts the connection at its caps: the writes still going fail.
    socket.on('error', () => undefined)
    return { socket, closed: new Promise(resolve => socket.once('close', resolve)) }
  }

  it('stops reading a refused body after 64 MiB though the client keeps sending', async () => {
    const { port } = await serve(echo(), { settings: { bodyLimit: 1 * MiB } })
    // Only the byte cap may close the connection: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { socket, closed } = await halfOpen(port)
    try {
      let isClosed = false
      void closed.then(() => (isClosed = true))
      socket.setEncoding('utf8')
      const answered = receive(socket, /\r\n\r\n/)

      socket.write(
        'POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 10000000000\r\n\r\n',
      )
      const chunk = new Uint8Array(64 * 1024)
      let written = 0
      // Bounded, so a server that never stops reading fails the assertion rather than the timeout.
      while (!isClosed && written < 256 * MiB) {
        written += chunk.byteLength
        if (!socket.write(chunk)) {
          await new Promise<void>(resolve => {
            const done = () => {
              socket.off('drain', done)
              socket.off('close', done)
              resolve()
            }
            socket.on('drain', done)
            socket.on('close', done)
          })
        }
      }

      expect((await answered).startsWith('HTTP/1.1 413')).toBe(true)
      // 64 MiB dropped, and what the sockets held on either side.
      expect(written).toBeGreaterThan(64 * MiB)
      expect(written).toBeLessThan(96 * MiB)
      await closed
    } finally {
      socket.destroy()
      vi.useRealTimers()
    }
  })

  it('closes a refused connection after 5 s of a client that neither sends nor closes', async () => {
    let server: Socket | undefined
    const routes = new Router('/b')
    routes
      .post('/watched')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        server = ctx.platform.incoming.socket as Socket
      })
      .handler(ctx => ctx.req.body())
    const { port } = await serve(routes, { settings: { bodyLimit: 1 * MiB } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { socket } = await halfOpen(port)
    try {
      socket.setEncoding('utf8')
      const answered = receive(socket, /\r\n\r\n/)

      socket.write(
        'POST /b/watched HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 2097152\r\n\r\nping',
      )
      expect((await answered).startsWith('HTTP/1.1 413')).toBe(true)

      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(server?.destroyed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(server?.destroyed).toBe(true)
    } finally {
      socket.destroy()
      vi.useRealTimers()
    }
  })

  // Whole by the time the answer ends, the body leaves nothing to read on: the connection closes as Node closes it.
  it('closes a refused connection at once when the rest of its body arrived before the answer ended', async () => {
    let server: Socket | undefined
    let incoming: IncomingMessage | undefined
    const answer = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const routes = new Router('/b')
    routes
      .post('/late')
      .bodyLimit(6 * Byte)
      .body('stream')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        incoming = ctx.platform.incoming as IncomingMessage
        server = incoming.socket as Socket
      })
      .handler(async ctx => {
        try {
          for await (const _ of ctx.req.body() as ReadableStream<Uint8Array>) {
            // Read until the limit fails the read.
          }
        } catch {
          // Answered below.
        }
        return new ReadableStream<Uint8Array>({
          start: controller => {
            controller.enqueue(new TextEncoder().encode('a'))
            answer.resolve(controller)
          },
        })
      })
    const { port } = await serve(routes)
    // Only a close that does not wait closes the connection: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { socket } = await halfOpen(port)
    try {
      socket.setEncoding('utf8')
      const headed = receive(socket, /\r\n\r\n/)
      socket.write(
        'POST /b/late HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n6\r\npongpo\r\n',
      )
      expect((await headed).startsWith('HTTP/1.1 200')).toBe(true)

      socket.write('0\r\n\r\n')
      while (incoming?.complete !== true) {
        await new Promise(resolve => setImmediate(resolve))
      }
      ;(await answer.promise).close()

      await once(server!, 'close')
    } finally {
      socket.destroy()
      vi.useRealTimers()
    }
  })

  it('closes a kept connection at once when a read went over its limit after the head and the body then arrived whole', async () => {
    let server: Socket | undefined
    let incoming: IncomingMessage | undefined
    let failure: Promise<unknown> = Promise.resolve()
    const answer = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .bodyLimit(6 * Byte)
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        incoming = ctx.platform.incoming as IncomingMessage
        server = incoming.socket as Socket
      })
      .handler(ctx => {
        failure = readAll(ctx.req.body() as ReadableStream<Uint8Array>).then(
          () => undefined,
          (err: unknown) => err,
        )
        // A first chunk sends the head: Node holds it until the body starts.
        return new ReadableStream<Uint8Array>({
          start: controller => {
            controller.enqueue(new TextEncoder().encode('a'))
            answer.resolve(controller)
          },
        })
      })
    const { port } = await serve(routes)
    // Only a close that does not wait closes the connection: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { socket } = await halfOpen(port)
    try {
      socket.setEncoding('utf8')
      const headed = receive(socket, /\r\n\r\n/)
      socket.write(
        'POST /b/early HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n',
      )
      const received = await headed
      expect(received.startsWith('HTTP/1.1 200')).toBe(true)
      expect(received).toMatch(/\r\nConnection: keep-alive\r\n/i)

      socket.write('6\r\npongpo\r\n0\r\n\r\n')
      expect(await failure).toMatchObject({ code: 'ERR_HTTP_CONTENT_TOO_LARGE' })
      while (incoming?.complete !== true) {
        await new Promise(resolve => setImmediate(resolve))
      }
      ;(await answer.promise).close()

      await once(server!, 'close')
    } finally {
      socket.destroy()
      vi.useRealTimers()
    }
  })

  // The read of `ctx.req.raw` that starts once the head is out goes over the limit, and so do the bytes dropped after.
  it('closes a kept connection when a read that starts after the head goes over its limit, and the client sends on', async () => {
    let request: Request | undefined
    const answer = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const routes = new Router('/b')
    routes
      .post('/late')
      .bodyLimit(6 * Byte)
      .onRequest(ctx => {
        request = ctx.req.raw
        ctx.status(200).body(
          new ReadableStream<Uint8Array>({
            start: controller => {
              controller.enqueue(new TextEncoder().encode('a'))
              answer.resolve(controller)
            },
          }),
        )
      })
      .handler(() => 'never')
    const { port } = await serve(routes)
    const { socket, closed } = await halfOpen(port)
    try {
      socket.setEncoding('utf8')
      const headed = receive(socket, /\r\n\r\n/)
      socket.write(
        'POST /b/late HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nping\r\n',
      )
      const received = await headed
      expect(received.startsWith('HTTP/1.1 200')).toBe(true)
      expect(received).toMatch(/\r\nConnection: keep-alive\r\n/i)

      const failure = readAll(request!.body!).then(
        () => undefined,
        (err: unknown) => err,
      )
      socket.write('6\r\npongpo\r\n')
      expect(await failure).toMatchObject({ code: 'ERR_HTTP_CONTENT_TOO_LARGE' })
      const ended = once(socket, 'end')
      ;(await answer.promise).close()
      await ended

      socket.end('8\r\nabcdefgh\r\n0\r\n\r\n')
      await closed
    } finally {
      socket.destroy()
    }
  })

  // A graceful close waits for a lingering connection, as nginx does, until its client closes or its time is up.
  it('waits for a lingering connection as the app closes, and closes once its client does', async () => {
    let server: Socket | undefined
    const routes = new Router('/b')
    routes
      .post('/watched')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        server = ctx.platform.incoming.socket as Socket
      })
      .handler(ctx => ctx.req.body())
    // Closed by the test; a test that fails first leaves it to the close after it.
    const { app, port } = await serve(routes, { settings: { bodyLimit: 1 * MiB } })
    const { socket } = await halfOpen(port)
    try {
      socket.setEncoding('utf8')
      const answered = receive(socket, /\r\n\r\n/)
      // The server's half-close: the connection lingers from here.
      const lingering = once(socket, 'end')
      socket.write(
        'POST /b/watched HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 2097152\r\n\r\nping',
      )
      expect((await answered).startsWith('HTTP/1.1 413')).toBe(true)
      await lingering

      let done = false
      const closing = app.close().then(() => (done = true))
      // Once the server has stopped listening, the close only waits on its connections.
      while ((app.instance as NetServer).listening) {
        await new Promise(resolve => setImmediate(resolve))
      }
      await new Promise(resolve => setImmediate(resolve))
      expect([server?.destroyed, done]).toEqual([false, false])

      socket.end()
      await closing
      expect(server?.destroyed).toBe(true)
    } finally {
      socket.destroy()
    }
  })

  it('answers the plain 503 to a request with a body served in process while a lingering connection holds the close', async () => {
    const { app, port } = await serve(echo(), { settings: { bodyLimit: 1 * MiB } })
    const { socket } = await halfOpen(port)
    try {
      socket.setEncoding('utf8')
      const answered = receive(socket, /\r\n\r\n/)
      const lingering = once(socket, 'end')
      socket.write(
        'POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 2097152\r\n\r\nping',
      )
      expect((await answered).startsWith('HTTP/1.1 413')).toBe(true)
      await lingering

      const closing = app.close()
      while ((app.instance as NetServer).listening) {
        await new Promise(resolve => setImmediate(resolve))
      }
      const res = await app.request('/b/echo', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'ping',
      })
      expect(res.status).toBe(503)
      expect(await res.text()).toBe('Service Unavailable')

      socket.end()
      await closing
    } finally {
      socket.destroy()
    }
  })

  // RFC 9112 §9.6: a server that sent "close" must not process a request that follows on the connection.
  it('serves no request sent on a connection after a refused one', async () => {
    let hits = 0
    const routes = echo()
    routes.get('/hit').handler(() => {
      hits++
      return 'hit'
    })
    const { port } = await serve(routes, { settings: { bodyLimit: 1 * MiB } })
    const socket = await connected(port)
    socket.on('error', () => undefined)
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.setEncoding('utf8')
    let received = ''
    socket.on('data', (chunk: string) => (received += chunk))

    try {
      socket.write('POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 2097152\r\n\r\n')
      socket.write(new Uint8Array(2 * MiB))
      socket.write('GET /b/hit HTTP/1.1\r\nHost: x\r\n\r\n')
      await closed

      expect(received.startsWith('HTTP/1.1 413')).toBe(true)
      expect(hits).toBe(0)
    } finally {
      socket.destroy()
    }
  })

  // A request pipelined behind a refused body is never served, and the answer already going out still goes out whole.
  it('finishes the answer in flight before closing a connection a pipelined request follows on', async () => {
    const release = Promise.withResolvers<void>()
    let hits = 0
    const routes = new Router('/b')
    routes
      .post('/stream')
      .bodyLimit(1 * KiB)
      .body('stream')
      .handler(async ctx => {
        // Over the limit: the body is refused, and the connection closes after the answer.
        await readAll(ctx.req.body() as ReadableStream<Uint8Array>).catch(() => undefined)
        const encoder = new TextEncoder()
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('first;'))
            await release.promise
            controller.enqueue(encoder.encode('second;'))
            controller.close()
          },
        })
      })
    routes.get('/hit').handler(() => {
      hits++
      return 'hit'
    })
    const { app, port } = await serve(routes)
    let requests = 0
    const pipelined = Promise.withResolvers<void>()
    ;(app.instance as NetServer).on('request', () => {
      if (++requests === 2) {
        pipelined.resolve()
      }
    })
    const socket = await connected(port)
    socket.on('error', () => undefined)
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.setEncoding('utf8')
    let received = ''
    socket.on('data', (chunk: string) => (received += chunk))

    try {
      const head = receive(socket, /first;/)
      socket.write(
        'POST /b/stream HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n',
      )
      socket.write(`800\r\n${'x'.repeat(2048)}\r\n`)
      await head

      // The rest of the refused body, and a request behind it, while the answer is still going out.
      socket.write('0\r\n\r\nGET /b/hit HTTP/1.1\r\nHost: x\r\n\r\n')
      await pipelined.promise
      release.resolve()
      await closed

      expect(received.startsWith('HTTP/1.1 200')).toBe(true)
      expect(received.endsWith('first;\r\n7\r\nsecond;\r\n0\r\n\r\n')).toBe(true)
      expect(hits).toBe(0)
    } finally {
      socket.destroy()
    }
  })

  it('reads a body over HTTP/2', async () => {
    const { origin } = await serve(echo(), { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/echo', 'content-type': 'text/plain' })
      stream.setEncoding('utf8')
      let body = ''
      stream.on('data', (chunk: string) => (body += chunk))
      stream.end('ping')
      await once(stream, 'end')

      expect(body).toBe('ping')
    } finally {
      session.close()
    }
  })

  // One HTTP/2 connection carries several requests, whose frames Node can read into one buffer: a chunk's buffer holds its
  // own bytes and nothing else, so code that passes the buffer on passes no other request's bytes.
  it('hands an HTTP/2 body chunk a buffer that holds only its own bytes', async () => {
    const routes = new Router('/b')
    routes
      .post('/own')
      .body('stream')
      .handler(async ctx => {
        let shared = 0
        let size = 0
        for await (const chunk of ctx.req.body() as ReadableStream<Uint8Array>) {
          if (chunk.byteOffset !== 0 || chunk.buffer.byteLength !== chunk.byteLength) {
            shared++
          }
          size += chunk.byteLength
        }
        return { shared, size }
      })
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({
        ':method': 'POST',
        ':path': '/b/own',
        'content-type': 'application/octet-stream',
      })
      stream.setEncoding('utf8')
      let body = ''
      stream.on('data', (chunk: string) => (body += chunk))
      stream.end(Buffer.alloc(256 * 1024, 1))
      await once(stream, 'end')

      expect(JSON.parse(body)).toEqual({ shared: 0, size: 256 * 1024 })
    } finally {
      session.close()
    }
  })

  // RFC 9113 §8.1: a server that answered before the whole request arrived reads on what the client still sends, as
  // over HTTP/1.1, rather than reset the stream under it: some clients then lose the answer they were sent.
  it('reads on the HTTP/2 stream a route cancels its read of before answering, and closes it once the client ends', async () => {
    let incoming: { readonly readableEnded: boolean } | undefined
    let serverClosed: Promise<unknown> | undefined
    const routes = new Router('/b')
    routes
      .post('/early')
      .body('stream')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        incoming = ctx.platform.incoming
        serverClosed ??= once(ctx.platform.incoming, 'close')
      })
      .handler(async ctx => {
        const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        await reader.cancel()
        return ctx.status(401).body('no')
      })
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/early', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()
      stream.write('ping')

      expect(await status).toBe(401)
      stream.end('rest')
      await closed
      // Read to the client's end, not reset under it.
      // Its own `close` comes whether the stream ended or was reset.
      await serverClosed
      expect(incoming?.readableEnded).toBe(true)
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.close()
    }
  })

  // An HTTP/2 response reports `finish` only as its stream closes, which a client still sending holds open: the read
  // must stop once the answer itself has left. What the client still sends is read on, and the stream is reset with
  // NO_ERROR (RFC 9113 §8.1) once 5 s have passed.
  it.each([
    ['buffered', false],
    ['streamed', true],
  ])(
    'drops a %s read over HTTP/2 once a timeout answer has left, reads on, and resets the stream with NO_ERROR after 5 s',
    async (_, streamed) => {
      const started = Promise.withResolvers<void>()
      const failed = Promise.withResolvers<unknown>()
      let server: { readonly destroyed: boolean } | undefined
      const routes = new Router('/b')
      const route = routes.post('/slow')
      ;(streamed ? route.body('stream') : route)
        .onRequest(ctx => {
          assert(ctx.platform.name === 'node')
          server = (ctx.platform.outgoing as Http2ServerResponse).stream
          started.resolve()
        })
        .handler(async ctx => {
          try {
            const body = await ctx.req.body()
            if (streamed) {
              await readAll(body as ReadableStream<Uint8Array>)
            }
          } catch (err) {
            failed.resolve(err)
            throw err
          }
          return 'read'
        })
      const { origin } = await serve(routes, {
        settings: { http2: true, bodyLimit: 64 * MiB, handlerTimeout: 1 * Second },
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const session = http2Connect(origin)
      session.on('error', () => undefined)
      try {
        const stream = session.request({ ':method': 'POST', ':path': '/b/slow', 'content-type': 'text/plain' })
        stream.on('error', () => undefined)
        const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
        const closed = once(stream, 'close')
        stream.resume()
        // The client sends a first chunk and holds its side open, as a slow upload does.
        stream.write(new Uint8Array(64 * 1024))
        await started.promise
        await vi.advanceTimersByTimeAsync(1 * Second)

        expect(await status).toBe(503)
        await vi.advanceTimersByTimeAsync(5 * Second - 1)
        expect(server?.destroyed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await closed
        expect(server?.destroyed).toBe(true)
        expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
        if (streamed) {
          expect(((await failed.promise) as { code?: unknown }).code).toBe('ERR_REQUEST_BODY_DISCARDED')
        }
      } finally {
        session.destroy()
        vi.useRealTimers()
      }
    },
  )

  it('answers 413 to an HTTP/2 body over the limit while the client is still sending, and closes the stream once the client ends', async () => {
    let incoming: { readonly readableEnded: boolean } | undefined
    let serverClosed: Promise<unknown> | undefined
    const routes = new Router('/b')
    routes
      .post('/echo')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        incoming = ctx.platform.incoming
        serverClosed ??= once(ctx.platform.incoming, 'close')
      })
      .handler(ctx => ctx.req.body())
    const { origin } = await serve(routes, { settings: { http2: true, bodyLimit: 10 * Byte } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/echo', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()
      stream.write('x'.repeat(11))

      expect(await status).toBe(413)
      stream.end('y'.repeat(100))
      await closed
      // Its own `close` comes whether the stream ended or was reset.
      await serverClosed
      expect(incoming?.readableEnded).toBe(true)
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.close()
    }
  })

  it('stops reading a refused HTTP/2 body after 64 MiB though the client keeps sending', async () => {
    const { origin } = await serve(echo(), { settings: { http2: true, bodyLimit: 1 * MiB } })
    // Only the byte cap may reset the stream: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/echo', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()

      const chunk = new Uint8Array(64 * 1024)
      let written = 0
      // Bounded, so a server that never stops reading fails the assertion rather than the timeout. A stream already
      // closed takes no write and emits nothing more to wait on.
      while (!stream.destroyed && written < 256 * MiB) {
        written += chunk.byteLength
        if (!stream.write(chunk) && !stream.destroyed) {
          await new Promise<void>(resolve => {
            const done = () => {
              stream.off('drain', done)
              stream.off('close', done)
              resolve()
            }
            stream.on('drain', done)
            stream.on('close', done)
          })
        }
      }

      expect(await status).toBe(413)
      // 64 MiB dropped, and what the streams held on either side.
      expect(written).toBeGreaterThan(64 * MiB)
      expect(written).toBeLessThan(96 * MiB)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })

  // The route's read still waiting when the answer leaves lands on a chunk over its limit: the stream reads on once, so
  // the 64 MiB it drops are counted by one reader, not split between two.
  it('stops reading an HTTP/2 body after 64 MiB when a read the route left waiting lands over its limit after the answer', async () => {
    const routes = new Router('/b')
    routes
      .post('/pending')
      .bodyLimit(1 * KiB)
      .body('stream')
      .handler(ctx => {
        void (ctx.req.body() as ReadableStream<Uint8Array>)
          .getReader()
          .read()
          .catch(() => undefined)
        return ctx.status(401).body('no')
      })
    const { origin } = await serve(routes, { settings: { http2: true } })
    // Only the byte cap may reset the stream: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/pending', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()
      expect(await status).toBe(401)
      await once(stream, 'end')

      const chunk = new Uint8Array(64 * 1024)
      let written = 0
      // Bounded, so a server that never stops reading fails the assertion rather than the timeout.
      while (!stream.destroyed && written < 256 * MiB) {
        written += chunk.byteLength
        if (!stream.write(chunk) && !stream.destroyed) {
          await new Promise<void>(resolve => {
            const done = () => {
              stream.off('drain', done)
              stream.off('close', done)
              resolve()
            }
            stream.on('drain', done)
            stream.on('close', done)
          })
        }
      }

      expect(written).toBeGreaterThan(64 * MiB)
      expect(written).toBeLessThan(96 * MiB)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })

  // The cap counts the request in bytes, not in the characters a hook asked it to be decoded to.
  it('stops reading an HTTP/2 body after 64 MiB when a hook set an encoding on the request', async () => {
    const routes = new Router('/b')
    routes
      .post('/refuse')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        ctx.platform.incoming.setEncoding('utf8')
        ctx.status(401).body('no')
      })
      .handler(() => 'unreachable')
    const { origin } = await serve(routes, { settings: { http2: true } })
    // Only the byte cap may reset the stream: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/refuse', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()

      const chunk = new Uint8Array(64 * 1024)
      let written = 0
      // Bounded, so a server that never stops reading fails the assertion rather than the timeout.
      while (!stream.destroyed && written < 256 * MiB) {
        written += chunk.byteLength
        if (!stream.write(chunk) && !stream.destroyed) {
          await new Promise<void>(resolve => {
            const done = () => {
              stream.off('drain', done)
              stream.off('close', done)
              resolve()
            }
            stream.on('drain', done)
            stream.on('close', done)
          })
        }
      }

      expect(await status).toBe(401)
      expect(written).toBeGreaterThan(64 * MiB)
      expect(written).toBeLessThan(96 * MiB)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })

  it('closes an HTTP/1.1 connection whose untouched body goes over the limit after a hook set an encoding on it', async () => {
    const routes = new Router('/b')
    routes
      .post('/refuse')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        ctx.platform.incoming.setEncoding('utf8')
        ctx.status(401).body('no')
      })
      .handler(() => 'unreachable')
    routes.get('/hit').handler(() => 'hit')
    const { port } = await serve(routes, { settings: { bodyLimit: 1 * KiB } })
    const socket = await connected(port)
    socket.on('error', () => undefined)
    socket.setEncoding('utf8')

    try {
      const refused = receive(socket, /no$/)
      socket.write('POST /b/refuse HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 65536\r\n\r\n')
      expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)

      // Past the limit, the server closes its side; a connection it kept would answer the request that follows.
      const outcome = Promise.race([
        once(socket, 'end').then(() => 'closed'),
        receive(socket, /hit$/).then(() => 'served'),
      ])
      socket.write(new Uint8Array(64 * KiB))
      socket.write('GET /b/hit HTTP/1.1\r\nHost: x\r\n\r\n')
      expect(await outcome).toBe('closed')
    } finally {
      socket.destroy()
    }
  })

  // An encoding set on the request turns its reads into text: the body the route would read is no longer the one sent.
  it.each([
    ['a parsed body', (routes: AnyRouter, ran: () => void) => void routes.post('/read').handler(ran)],
    [
      "a @Body('stream') body",
      (routes: AnyRouter, ran: () => void) =>
        void routes
          .post('/read')
          .body('stream')
          .handler(ctx => {
            ctx.req.body()
            ran()
          }),
    ],
  ])('answers 500 to %s an onRequest hook set an encoding on', async (_case, declare) => {
    const error = vi.fn()
    let ran = false
    const routes = new Router('/b')
    routes.onRequest(ctx => {
      assert(ctx.platform.name === 'node')
      ctx.platform.incoming.setEncoding('utf8')
    })
    declare(routes, () => {
      ran = true
    })
    const { port } = await serve(routes, { logger: { error } })

    const answer = await raw(
      port,
      'POST /b/read HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\nping',
      /\r\n\r\n/,
    )

    expect(answer.startsWith('HTTP/1.1 500')).toBe(true)
    expect(ran).toBe(false)
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ code: 'ERR_REQUEST_BODY_CONSUMED' }) }),
      expect.any(String),
    )
  })

  it('refuses a read of ctx.req.raw after an onRequest hook set an encoding on the request', async () => {
    const routes = new Router('/b')
    routes
      .post('/read')
      .onRequest(async ctx => {
        assert(ctx.platform.name === 'node')
        ctx.platform.incoming.setEncoding('utf8')
        const outcome = await ctx.req.raw.arrayBuffer().then(
          () => 'read',
          (err: { code?: string }) => `refused ${err.code}`,
        )
        ctx.status(200).body(outcome)
      })
      .handler(() => 'unreachable')
    const { port } = await serve(routes)

    const answer = await raw(
      port,
      'POST /b/read HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\nping',
      /refused ERR_\w+|read$/,
    )

    expect(answer.endsWith('refused ERR_REQUEST_BODY_CONSUMED')).toBe(true)
  })

  // An encoding set once the route's read has started: what arrives while the route holds no pending read is queued.
  it('queues decoded text of a held body that arrives while no read is pending', async () => {
    const head = 'POST /b/hold HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n'
    const first = '5\r\nfirst\r\n'
    const chunks = ['5\r\nhello\r\n', '5\r\nworld\r\n']
    const release = Promise.withResolvers<void>()
    let server: Socket | undefined
    const routes = new Router('/b')
    routes
      .post('/hold')
      .body('stream')
      .handler(async ctx => {
        assert(ctx.platform.name === 'node')
        server = ctx.platform.incoming.socket as Socket
        await (ctx.req.body() as ReadableStream<Uint8Array>).getReader().read()
        ctx.platform.incoming.setEncoding('utf8')
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('first;'))
            await release.promise
            controller.enqueue(new TextEncoder().encode('second;'))
            controller.close()
          },
        })
      })
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.on('error', () => undefined)
    socket.setEncoding('utf8')

    try {
      const started = receive(socket, /first;/)
      socket.write(head + first)
      await started
      // Read off the socket while the route holds no pending read: the second queues behind the first.
      let sent = head.length + first.length
      for (const chunk of chunks) {
        socket.write(chunk)
        sent += chunk.length
        await vi.waitFor(() => expect(server?.bytesRead).toBe(sent))
      }
      const finished = receive(socket, /second;\r\n0\r\n\r\n$/)
      release.resolve()

      expect((await finished).endsWith('second;\r\n0\r\n\r\n')).toBe(true)
    } finally {
      socket.destroy()
    }
  })

  // Node resets an HTTP/2 stream whose body nothing read once the answer has left: read on instead, as over HTTP/1.1.
  it('answers a route that never touched its HTTP/2 body, and reads on until the client ends', async () => {
    let incoming: { readonly readableEnded: boolean } | undefined
    let serverClosed: Promise<unknown> | undefined
    const routes = new Router('/b')
    routes
      .post('/refuse')
      .body('stream')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        incoming ??= ctx.platform.incoming
        serverClosed ??= once(ctx.platform.incoming, 'close')
      })
      .handler(ctx => ctx.status(401).body('no'))
    routes.get('/hit').handler(() => 'hit')
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/refuse', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      let body = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => (body += chunk))
      const answered = once(stream, 'end')
      const closed = once(stream, 'close')
      stream.write(new Uint8Array(64 * 1024))

      expect(await status).toBe(401)
      await answered
      expect(body).toBe('no')
      // Frames arrive in order: once a later request on the session is answered, a reset of this stream would be in.
      const hit = session.request({ ':path': '/b/hit' }, { endStream: true })
      hit.resume()
      await once(hit, 'close')
      expect(stream.closed).toBe(false)

      stream.end()
      await closed
      // Its own `close` comes whether the stream ended or was reset.
      await serverClosed
      expect(incoming?.readableEnded).toBe(true)
    } finally {
      session.close()
    }
  })

  // Answered by an onRequest hook, as an authentication gate refuses: no read of the body was ever built.
  it('resets an HTTP/2 stream whose body nothing touched after 5 s of a client that neither sends nor ends', async () => {
    let server: { readonly destroyed: boolean } | undefined
    const routes = new Router('/b')
    routes
      .post('/refuse')
      .onRequest(ctx => {
        assert(ctx.platform.name === 'node')
        server = (ctx.platform.outgoing as Http2ServerResponse).stream
        ctx.status(401).body('no')
      })
      .handler(() => 'unreachable')
    const { origin } = await serve(routes, { settings: { http2: true } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/refuse', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const closed = once(stream, 'close')
      stream.resume()
      stream.write(new Uint8Array(64 * 1024))
      await once(stream, 'end')

      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(server?.destroyed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(server?.destroyed).toBe(true)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })

  // A hook that read a chunk of `ctx.req.raw` and let go of its reader still started the read: the answer ends it.
  it('fails a raw HTTP/2 read whose lock was released before the answer, and closes the stream within 5 s', async () => {
    let server: { readonly destroyed: boolean } | undefined
    let kept: ReadableStream<Uint8Array> | undefined
    const routes = new Router('/b')
    routes
      .post('/refuse')
      .onRequest(async ctx => {
        assert(ctx.platform.name === 'node')
        server = (ctx.platform.outgoing as Http2ServerResponse).stream
        const body = ctx.req.raw.body!
        const reader = body.getReader()
        await reader.read()
        reader.releaseLock()
        kept = body
        ctx.status(401).body('no')
      })
      .handler(() => 'unreachable')
    routes.get('/hit').handler(() => 'hit')
    const { origin } = await serve(routes, { settings: { http2: true } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/refuse', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()
      stream.write(new Uint8Array(1024))

      expect(await status).toBe(401)
      await once(stream, 'end')
      // More of the upload arrives after the answer: none of it reaches the read the hook started.
      stream.write(new Uint8Array(64 * 1024))
      const late = await kept!
        .getReader()
        .read()
        .then(
          () => undefined,
          (err: unknown) => err,
        )
      expect(late).toMatchObject({ code: 'ERR_REQUEST_BODY_DISCARDED' })

      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(server?.destroyed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(server?.destroyed).toBe(true)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)

      // The session serves on.
      const hit = session.request({ ':path': '/b/hit' }, { endStream: true })
      const hitStatus = new Promise(resolve => hit.once('response', headers => resolve(headers[':status'])))
      hit.resume()
      expect(await hitStatus).toBe(200)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })

  it('fails a raw HTTP/1.1 read whose lock was released before the answer', async () => {
    let kept: ReadableStream<Uint8Array> | undefined
    const routes = new Router('/b')
    routes
      .post('/refuse')
      .onRequest(async ctx => {
        const body = ctx.req.raw.body!
        const reader = body.getReader()
        await reader.read()
        reader.releaseLock()
        kept = body
        ctx.status(401).body('no')
      })
      .handler(() => 'unreachable')
    const { port } = await serve(routes)
    const socket = await connected(port)
    socket.on('error', () => undefined)
    socket.setEncoding('utf8')

    try {
      const refused = receive(socket, /no$/)
      socket.write('POST /b/refuse HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\nping')
      expect((await refused).startsWith('HTTP/1.1 401')).toBe(true)
      // The rest of the upload arrives after the answer: none of it reaches the read the hook started.
      socket.write('pong')
      const late = await kept!
        .getReader()
        .read()
        .then(
          () => undefined,
          (err: unknown) => err,
        )
      expect(late).toMatchObject({ code: 'ERR_REQUEST_BODY_DISCARDED' })
    } finally {
      socket.destroy()
    }
  })

  // A read the route holds, failed by a timeout answer, reads on through its own reader: past the route's limit too.
  it('reads on a streamed HTTP/2 read a timeout answer failed, past the route limit, up to 64 MiB', async () => {
    const started = Promise.withResolvers<void>()
    const routes = new Router('/b')
    routes
      .post('/slow')
      .bodyLimit(1 * MiB)
      .body('stream')
      .onRequest(() => started.resolve())
      .handler(async ctx => {
        await readAll(ctx.req.body() as ReadableStream<Uint8Array>)
        return 'read'
      })
    const { origin } = await serve(routes, { settings: { http2: true, handlerTimeout: 1 * Second } })
    // Only the byte cap may reset the stream: the clock moves only for the timeout answer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/slow', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()
      stream.write(new Uint8Array(64 * 1024))
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)
      expect(await status).toBe(503)

      const chunk = new Uint8Array(64 * 1024)
      let written = 64 * 1024
      // Bounded, so a server that never stops reading fails the assertion rather than the timeout. A stream already
      // closed takes no write and emits nothing more to wait on.
      while (!stream.destroyed && written < 256 * MiB) {
        written += chunk.byteLength
        if (!stream.write(chunk) && !stream.destroyed) {
          await new Promise<void>(resolve => {
            const done = () => {
              stream.off('drain', done)
              stream.off('close', done)
              resolve()
            }
            stream.on('drain', done)
            stream.on('close', done)
          })
        }
      }

      // 64 MiB dropped, and what the streams held on either side.
      expect(written).toBeGreaterThan(64 * MiB)
      expect(written).toBeLessThan(96 * MiB)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })

  // A stream read on after its answer closes once the client ends, and with it the app.
  it('closes the app after a large answer to an HTTP/2 body over the limit', async () => {
    const routes = new Router('/b')
    routes
      .post('/big')
      .bodyLimit(10 * Byte)
      .body('stream')
      .handler(async ctx => {
        try {
          for await (const _ of ctx.req.body() as ReadableStream<Uint8Array>) {
            // Read until the limit fails the read.
          }
        } catch {
          // Answered below.
        }
        return 'x'.repeat(4 * MiB)
      })
    const app = createWebApplication({ adapter: node() })
      .logger(b => b.use(newNoopLogger()))
      .server(() => ({ http2: true }))
      .shutdown(s => s.shutdownTimeout(1 * Second))
      .mount(routes)
    // Closed by the test; a test that fails first leaves it to the close after it.
    apps.push(app)
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })

    const session = http2Connect(address.origin)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/big', 'content-type': 'text/plain' })
      let received = 0
      stream.on('data', (chunk: Buffer) => (received += chunk.byteLength))
      const closed = once(stream, 'close')
      stream.write(new Uint8Array(1 * MiB))
      stream.end()
      await closed

      expect([received, stream.rstCode]).toEqual([4 * MiB, http2Constants.NGHTTP2_NO_ERROR])
    } finally {
      session.destroy()
    }
    await expect(app.close()).resolves.toBeUndefined()
  })

  // A stream's event runs in the connection's async context: what a hook stored for the request must outlive the body.
  it.each<[string, (read: () => object) => () => object | Promise<object>]>([
    ['sync', read => read],
    [
      'async',
      read => async () => {
        await Promise.resolve()
        return read()
      },
    ],
  ])("keeps an application's own AsyncLocalStorage past a parsed body, in a %s handler", async (_name, handler) => {
    const tenant = new AsyncLocalStorage<string>()
    const routes = new Router('/b')
    routes
      .post('/tenant')
      .onRequest(ctx => tenant.enterWith(ctx.req.header('x-tenant')!))
      .handler(ctx => handler(() => ({ body: ctx.req.body(), tenant: tenant.getStore() ?? null }))())
    const { origin } = await serve(routes)
    const post = (name: string): Promise<unknown> =>
      fetch(`${origin}/b/tenant`, {
        method: 'POST',
        body: JSON.stringify({ from: name }),
        headers: { 'content-type': 'application/json', 'x-tenant': name },
      }).then(res => res.json())

    expect(await Promise.all([post('acme'), post('globex')])).toEqual([
      { body: { from: 'acme' }, tenant: 'acme' },
      { body: { from: 'globex' }, tenant: 'globex' },
    ])
  })

  it("keeps an application's own AsyncLocalStorage past a body that goes over the limit as it arrives", async () => {
    const tenant = new AsyncLocalStorage<string>()
    const failed = Promise.withResolvers<unknown>()
    const routes = new Router('/b')
    routes
      .post('/tenant')
      .bodyLimit(4 * Byte)
      .onRequest(() => tenant.enterWith('acme'))
      .onError((_ctx, err) => failed.resolve([(err as ErrHTTPContentTooLarge).statusCode, tenant.getStore()]))
      .handler(() => 'never')
    const { port } = await serve(routes)

    const answer = await raw(
      port,
      'POST /b/tenant HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
      /\r\n\r\n/,
    )

    expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
    expect(await failed.promise).toEqual([413, 'acme'])
  })

  // A tracer that holds each resource until it hears it is over would hold the body with it.
  it('tells async_hooks that the read of a body is over, read whole or failed', async () => {
    const open = new Map<number, object>()
    let ended = 0
    const hook = createHook({
      init: (id, type, _trigger, resource) => {
        if (type === 'caffeine.http.body') {
          open.set(id, resource)
        }
      },
      destroy: id => {
        if (open.delete(id)) {
          ended++
        }
      },
    })
    const routes = new Router('/b')
    routes
      .post('/read')
      .bodyLimit(4 * Byte)
      .handler(ctx => ctx.req.body())
    const { port } = await serve(routes)
    const send = (body: string): Promise<string> =>
      raw(
        port,
        `POST /b/read HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n${body.length}\r\n${body}\r\n0\r\n\r\n`,
        /\r\n\r\n/,
      )

    hook.enable()
    try {
      expect((await send('ping')).startsWith('HTTP/1.1 200')).toBe(true)
      expect((await send('hello')).startsWith('HTTP/1.1 413')).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      hook.disable()
    }

    expect([open.size, ended]).toEqual([0, 2])
  })

  // The body fails once the timeout's answer has left, in an event of the stream: a throw there would end the process.
  it('serves on when the logger throws over a body the timeout answered before', async () => {
    const started = Promise.withResolvers<void>()
    const logged = Promise.withResolvers<void>()
    const routes = new Router('/b')
    routes
      .post('/slow')
      .timeout(1 * Second)
      .onRequest(() => started.resolve())
      .handler(() => 'never')
    routes.get('/next').handler(() => 'served')
    const { origin, port } = await serve(routes, {
      logger: {
        error: () => {
          logged.resolve()
          throw new Error('the sink is down')
        },
      },
    })

    const socket = await connected(port)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const answer = receive(socket, /\r\n\r\n/)
      socket.write('POST /b/slow HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\np')
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)

      expect((await answer).startsWith('HTTP/1.1 503')).toBe(true)
      await logged.promise
      vi.useRealTimers()
      expect(await (await fetch(`${origin}/b/next`)).text()).toBe('served')
    } finally {
      vi.useRealTimers()
      socket.destroy()
    }
  })

  // The operator reads why the request ended in this failure: the server gave up on it, the client cut nothing short.
  it('logs that the server discarded a body still arriving when the timeout answered', async () => {
    const started = Promise.withResolvers<void>()
    const logged = Promise.withResolvers<unknown>()
    const routes = new Router('/b')
    routes
      .post('/slow')
      .timeout(1 * Second)
      .onRequest(() => started.resolve())
      .handler(() => 'never')
    const { port } = await serve(routes, {
      logger: { error: fields => logged.resolve((fields as { err?: unknown }).err) },
    })
    const socket = await connected(port)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      socket.write('POST /b/slow HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\np')
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)

      expect(await logged.promise).toMatchObject({ code: 'ERR_REQUEST_BODY_DISCARDED' })
    } finally {
      vi.useRealTimers()
      socket.destroy()
    }
  })

  // The client may send without end: what follows a refused body waits in its socket, not in this process.
  it('pauses a request whose body went over the limit while its refusal is being answered', async () => {
    const paused = Promise.withResolvers<boolean>()
    const routes = new Router('/b')
    routes
      .post('/up')
      .bodyLimit(4 * Byte)
      .onError(ctx => {
        assert(ctx.platform.name === 'node')
        paused.resolve(ctx.platform.incoming.isPaused())
      })
      .handler(() => 'never')
    const { port } = await serve(routes)

    const socket = await connected(port)
    try {
      socket.write(
        'POST /b/up HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
      )

      expect(await paused.promise).toBe(true)
    } finally {
      socket.destroy()
    }
  })

  // An error hook tells a client that left from a failure by `ctx.signal`: aborted by the time the body fails.
  it.each<[string, (port: number) => () => void]>([
    [
      'HTTP/1.1',
      port => {
        const socket = netConnect(port, '127.0.0.1')
        socket.write('POST /b/up HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 8\r\n\r\npart')
        return () => socket.destroy()
      },
    ],
    [
      'HTTP/2',
      port => {
        const session = http2Connect(`http://127.0.0.1:${port}`)
        const stream = session.request({ ':method': 'POST', ':path': '/b/up', 'content-type': 'text/plain' })
        stream.on('error', () => undefined)
        stream.write('part')
        return () => session.destroy()
      },
    ],
    [
      // Ending short of its length is a protocol error: the stream is reset, its answer reported as over.
      'misbehaving HTTP/2',
      port => {
        const session = http2Connect(`http://127.0.0.1:${port}`)
        const stream = session.request({
          ':method': 'POST',
          ':path': '/b/up',
          'content-type': 'text/plain',
          'content-length': '8',
        })
        stream.on('error', () => undefined)
        stream.on('close', () => session.destroy())
        stream.write('part')
        return () => stream.end()
      },
    ],
  ])(
    'fails a parsed body whose %s client leaves part-way, once the client is known to have left',
    async (name, send) => {
      const reading = Promise.withResolvers<void>()
      const ended = Promise.withResolvers<void>()
      const trace: unknown[] = []
      const routes = new Router('/b')
      routes
        .post('/up')
        .onRequest(() => reading.resolve())
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .onError(ctx => void trace.push(['onError', ctx.signal.aborted]))
        .onRequestEnd(() => ended.resolve())
        .handler(() => void trace.push('handler'))
      const { port } = await serve(routes, { settings: { http2: name !== 'HTTP/1.1' } })

      const leave = send(port)
      await reading.promise
      leave()
      await ended.promise

      expect(trace).toEqual(['onRequestAborted', ['onError', true]])
    },
  )

  // No length and no coding: the request has no body, whatever type it names.
  it('hands a buffer route no bytes for a POST that names a type and sends no body, and keeps the connection', async () => {
    const routes = new Router('/b')
    routes
      .post('/raw')
      .body('buffer')
      .handler(ctx => ({ size: (ctx.req.body() as Uint8Array).byteLength }))
    const { port } = await serve(routes)

    const socket = await connected(port)
    try {
      for (const _request of ['first', 'second']) {
        const answer = receive(socket, /\}$/)
        socket.write('POST /b/raw HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\n\r\n')

        expect((await answer).startsWith('HTTP/1.1 200')).toBe(true)
        expect((await answer).endsWith('{"size":0}')).toBe(true)
      }
    } finally {
      socket.destroy()
    }
  })

  // The client left: its request is cut short, not read by something before the route.
  it('answers a client that left before its body arrived as cut short', async () => {
    const entered = Promise.withResolvers<void>()
    const failed = Promise.withResolvers<unknown>()
    const routes = new Router('/b')
    routes
      .post('/slow')
      .onRequest(async ctx => {
        entered.resolve()
        await once(ctx.signal, 'abort')
      })
      .onError((_ctx, err) => failed.resolve(err))
      .handler(() => 'never')
    const { port } = await serve(routes)

    const socket = await connected(port)
    socket.write('POST /b/slow HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\n')
    await entered.promise
    socket.destroy()

    expect(await failed.promise).toMatchObject({ statusCode: 400 })
  })

  // HTTP/2 sends a body without Content-Length: the route reads it all the same, and nothing keeps it for a second read.
  it('reads an HTTP/2 body without Content-Length, and refuses it to ctx.req.raw after', async () => {
    const routes = new Router('/b')
    routes.post('/raw').handler(async ctx => ({
      body: ctx.req.body(),
      raw: await ctx.req.raw.text().catch((err: unknown) => (err as { code?: string }).code),
    }))
    const { origin } = await serve(routes, { settings: { http2: true } })

    const session = http2Connect(origin)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/b/raw', 'content-type': 'text/plain' })
      stream.setEncoding('utf8')
      let answer = ''
      stream.on('data', (chunk: string) => (answer += chunk))
      stream.end('ping')
      await once(stream, 'end')

      expect(JSON.parse(answer)).toEqual({ body: 'ping', raw: 'ERR_REQUEST_BODY_CONSUMED' })
    } finally {
      session.close()
    }
  })

  // What the route failed to read whole is not served as if whole: ctx.req.raw refuses it.
  it('refuses ctx.req.raw a body the route failed to read past its limit', async () => {
    const outcome = Promise.withResolvers<string>()
    const routes = new Router('/b')
    routes
      .post('/echo')
      .onError(async ctx => {
        try {
          outcome.resolve(`read "${await ctx.req.raw.text()}"`)
        } catch (err) {
          outcome.resolve(`refused ${String((err as { statusCode?: number }).statusCode)}`)
        }
      })
      .handler(() => 'never')
    const { port } = await serve(routes, { settings: { bodyLimit: 10 * Byte } })

    await raw(
      port,
      'POST /b/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\nb\r\nxxxxxxxxxxx\r\n4\r\ntail\r\n0\r\n\r\n',
    )

    expect(await outcome.promise).toBe('refused 413')
  })

  it('refuses ctx.req.raw a body an onRequest hook started reading', async () => {
    const outcome = Promise.withResolvers<string>()
    const routes = new Router('/b')
    routes
      .post('/echo')
      .onError(async ctx => {
        try {
          outcome.resolve(`read "${await ctx.req.raw.text()}"`)
        } catch (err) {
          outcome.resolve(`refused ${String((err as { code?: string }).code)}`)
        }
      })
      .handler(() => 'never')
    const port = await listen(
      createWebApplication({ adapter: node() })
        .logger(b => b.use(newNoopLogger()))
        .onRequest(readFirstChunk())
        .mount(routes),
    )

    await raw(port, text('ping'), /\r\n\r\n/)

    expect(await outcome.promise).toBe('refused ERR_REQUEST_BODY_CONSUMED')
  })

  // The route read the body whole before its handler: nothing keeps the bytes for a second read.
  it('refuses ctx.req.raw the body of a request the route already read', async () => {
    const outcome = Promise.withResolvers<string>()
    const routes = new Router('/b')
    routes.post('/echo').handler(async ctx => {
      void ctx.req.body()
      try {
        outcome.resolve(`read "${await ctx.req.raw.text()}"`)
      } catch (err) {
        outcome.resolve(`refused ${String((err as { code?: string }).code)}`)
      }
      return 'ok'
    })
    const { port } = await serve(routes)

    await raw(port, text('ping'), /\r\n\r\n/)

    expect(await outcome.promise).toBe('refused ERR_REQUEST_BODY_CONSUMED')
  })

  it('holds a body read through ctx.req.raw to the limit', async () => {
    const routes = new Router('/b')
    routes
      .post('/echo')
      .onRequest(async ctx => void (await ctx.req.raw.text()))
      .handler(() => 'never')
    const { port } = await serve(routes, { settings: { bodyLimit: 10 * Byte } })

    const answer = await raw(port, text('x'.repeat(11)))

    expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
  })

  it('refuses a body the route read to the ctx.req.raw a hook took before it', async () => {
    let seen: Request | undefined
    const routes = new Router('/b')
    routes
      .post('/echo')
      .onRequest(ctx => void (seen = ctx.req.raw))
      .handler(async ctx => {
        const before = seen!.bodyUsed
        const text = await seen!.text().catch((err: unknown) => (err as { code?: string }).code)
        return { same: ctx.req.raw === seen, before, text, after: seen!.bodyUsed, body: ctx.req.body() }
      })
    const { origin } = await serve(routes)

    const res = await fetch(`${origin}/b/echo`, { method: 'POST', body: 'ping' })

    expect(await res.json()).toEqual({
      same: true,
      before: false,
      text: 'ERR_REQUEST_BODY_CONSUMED',
      after: true,
      body: 'ping',
    })
  })

  it.each([
    ['a parsed body', (routes: AnyRouter) => void routes.post('/read').handler(() => 'never')],
    [
      "a @Body('stream') body",
      (routes: AnyRouter) =>
        void routes
          .post('/read')
          .body('stream')
          .handler(() => 'never'),
    ],
  ])('answers 500 to %s an onRequest hook started reading', async (_case, declare) => {
    const error = vi.fn()
    const routes = new Router('/b')
    declare(routes)
    const port = await listen(
      createWebApplication({ adapter: node() })
        .logger(b => b.use({ ...newNoopLogger(), error }))
        .onRequest(readFirstChunk())
        .mount(routes),
    )

    const answer = await raw(
      port,
      'POST /b/read HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\nping',
      /\r\n\r\n/,
    )

    expect(answer.startsWith('HTTP/1.1 500')).toBe(true)
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ code: 'ERR_REQUEST_BODY_CONSUMED' }) }),
      expect.any(String),
    )
  })

  // An HTTP/2 stream names no length: its body is told from none by the HEADERS frame that did not end it.
  async function http2Status(
    routes: AnyRouter,
    path: string,
    headers: Record<string, string> = {},
    payload: string | null = 'abcd',
  ): Promise<{ status: unknown; body: string }> {
    const { origin } = await serve(routes, { settings: { http2: true } })
    const session = http2Connect(origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': path, ...headers })
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      const ended = once(stream, 'end')
      stream.end(payload ?? undefined)
      const code = await status
      await ended
      return { status: code, body: Buffer.concat(chunks).toString() }
    } finally {
      session.close()
    }
  }

  it('answers 415 to an HTTP/2 body that declares no length and names no Content-Type', async () => {
    const routes = new Router('/b').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))

    expect((await http2Status(routes, '/b')).status).toBe(415)
  })

  it('hands a buffer route the HTTP/2 body that declares no length', async () => {
    const routes = new Router('/b')
      .post('/')
      .body('buffer')
      .handler(ctx => Buffer.from(ctx.req.body() as Uint8Array).toString())

    const answer = await http2Status(routes, '/b')

    expect(answer.status).toBe(200)
    expect(answer.body).toBe('abcd')
  })

  it('reads no body from an HTTP/2 POST that declares Content-Length 0 and ends with an empty DATA frame', async () => {
    const routes = new Router('/b').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))

    const answer = await http2Status(routes, '/b', { 'content-length': '0' }, null)

    expect(answer.status).toBe(200)
    expect(answer.body).toBe('{"body":null}')
  })

  it('reads no body from an HTTP/2 POST that declares no length and ends with an empty DATA frame', async () => {
    const routes = new Router('/b').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))

    const answer = await http2Status(routes, '/b', {}, null)

    expect(answer.status).toBe(200)
    expect(answer.body).toBe('{"body":null}')
  })

  // The body is read to tell it from none, held to the route's limit: past it, the answer is a 413, not a 415.
  it("answers 413 to an HTTP/2 body that declares no length, names no Content-Type and outgrows the route's limit", async () => {
    const routes = new Router('/b')
      .post('/')
      .bodyLimit(8 * Byte)
      .handler(() => 'ok')

    expect((await http2Status(routes, '/b', {}, 'x'.repeat(64))).status).toBe(413)
  })

  describe('closing', () => {
    function closingRoutes(): {
      routes: Router<any, any, any, any, any>
      entered: PromiseWithResolvers<void>
      held: PromiseWithResolvers<void>
      hits: () => number
      body: () => unknown
    } {
      const entered = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      let hits = 0
      let body: unknown
      const routes = new Router('/c')
      routes.get('/slow').handler(async () => {
        entered.resolve()
        await held.promise
        return 'slow'
      })
      routes.post('/read').handler(async ctx => {
        body = ctx.req.body()
        entered.resolve()
        await held.promise
        return 'read'
      })
      routes
        .post('/upload')
        .body('stream')
        .handler(async () => {
          entered.resolve()
          await held.promise
          return 'uploaded'
        })
      routes.get('/hit').handler(() => {
        hits++
        return 'hit'
      })
      return { routes, entered, held, hits: () => hits, body: () => body }
    }

    // Once the server has stopped listening, the close only waits on what is in flight.
    async function notListening(app: App): Promise<void> {
      while ((app.instance as NetServer).listening) {
        await new Promise(resolve => setImmediate(resolve))
      }
    }

    // A request in flight holds the close while `request` arrives behind it, on the same connection.
    async function arrivingWhileClosing(request: string, fixture: ReturnType<typeof closingRoutes>) {
      const { app, port } = await serve(fixture.routes, { settings: { return503OnClosing: false } })
      let requests = 0
      const arrived = Promise.withResolvers<void>()
      ;(app.instance as NetServer).on('request', () => {
        if (++requests === 2) {
          arrived.resolve()
        }
      })
      const socket = await connected(port)
      socket.setEncoding('utf8')
      socket.write('GET /c/slow HTTP/1.1\r\nHost: x\r\n\r\n')
      await fixture.entered.promise
      const closing = app.close()
      await notListening(app)
      socket.write(request)
      await arrived.promise
      return { socket, closing }
    }

    it('answers a request arriving once closing with Connection: close, and the one in flight with keep-alive', async () => {
      const fixture = closingRoutes()
      const { socket, closing } = await arrivingWhileClosing('GET /c/hit HTTP/1.1\r\nHost: x\r\n\r\n', fixture)
      const closed = once(socket, 'close')
      try {
        const answered = receive(socket, /\r\n\r\nhit$/)
        fixture.held.resolve()
        const received = await answered
        // The server closes the connection: the client never does.
        await closed
        await closing

        const second = received.indexOf('HTTP/1.1 ', 1)
        expect(/\r\nconnection: keep-alive\r\n/i.test(received.slice(0, second))).toBe(true)
        expect(received.slice(second).startsWith('HTTP/1.1 200 ')).toBe(true)
        expect(/\r\nconnection: close\r\n/i.test(received.slice(second))).toBe(true)
      } finally {
        socket.destroy()
      }
    })

    it('answers a request with a body arriving once closing with keep-alive, after reading it whole', async () => {
      const fixture = closingRoutes()
      const { socket, closing } = await arrivingWhileClosing(
        'POST /c/read HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\nping',
        fixture,
      )
      try {
        const answered = receive(socket, /\r\n\r\nread$/)
        fixture.held.resolve()
        const received = await answered
        socket.end()
        await closing

        const second = received.indexOf('HTTP/1.1 ', 1)
        expect(received.slice(second).startsWith('HTTP/1.1 200 ')).toBe(true)
        expect(/\r\nconnection: keep-alive\r\n/i.test(received.slice(second))).toBe(true)
        expect(fixture.body()).toBe('ping')
      } finally {
        socket.destroy()
      }
    })

    // A body still arriving keeps its connection open past the answer, even for a request that arrived once closing.
    it('answers an upload that arrives once closing with keep-alive while its body is still arriving', async () => {
      const { routes, entered, held } = closingRoutes()
      const { app, port } = await serve(routes, { settings: { return503OnClosing: false } })
      let requests = 0
      const arrived = Promise.withResolvers<void>()
      ;(app.instance as NetServer).on('request', () => {
        if (++requests === 2) {
          arrived.resolve()
        }
      })
      const socket = await connected(port)
      const errors: Error[] = []
      socket.on('error', err => errors.push(err))
      try {
        socket.setEncoding('utf8')
        socket.write('GET /c/slow HTTP/1.1\r\nHost: x\r\n\r\n')
        await entered.promise
        const closing = app.close()
        await notListening(app)
        socket.write(
          'POST /c/upload HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 1028\r\n\r\nping',
        )
        await arrived.promise
        const answered = receive(socket, /\r\n\r\nuploaded$/)
        held.resolve()

        const received = await answered
        const second = received.indexOf('HTTP/1.1 ', 1)
        expect(received.slice(second).startsWith('HTTP/1.1 200 ')).toBe(true)
        expect(/\r\nconnection: keep-alive\r\n/i.test(received.slice(second))).toBe(true)
        await new Promise<void>(resolve => socket.write(Buffer.alloc(1024), () => resolve()))
        socket.end()
        await closing
        expect(errors).toEqual([])
      } finally {
        socket.destroy()
      }
    })

    // A body still arriving is left to the body handling of any answer: the close waits for it, and resets nothing.
    it('answers a client still uploading once closing, and takes the rest of its body without resetting it', async () => {
      const { routes, entered, held } = closingRoutes()
      const { app, port } = await serve(routes)
      const socket = await connected(port)
      const errors: Error[] = []
      socket.on('error', err => errors.push(err))
      try {
        socket.setEncoding('utf8')
        socket.write(
          // Within the default limit: past it the body is refused before the handler runs.
          'POST /c/upload HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 1028\r\n\r\nping',
        )
        await entered.promise
        const closing = app.close()
        await notListening(app)
        const answered = receive(socket, /\r\n\r\nuploaded$/)
        held.resolve()

        const received = await answered
        expect(received.startsWith('HTTP/1.1 200')).toBe(true)
        expect(/\r\nconnection: keep-alive\r\n/i.test(received)).toBe(true)
        await new Promise<void>(resolve => socket.write(Buffer.alloc(1024), () => resolve()))
        // The client ends its side: the server keeps such a connection open once the body is taken.
        socket.end()
        await closing
        expect(errors).toEqual([])
      } finally {
        socket.destroy()
      }
    })

    it('answers a request pipelined behind one in flight before closing, rather than dropping its answer', async () => {
      const { routes, entered, held, hits } = closingRoutes()
      const { app, port } = await serve(routes)
      let requests = 0
      const pipelined = Promise.withResolvers<void>()
      ;(app.instance as NetServer).on('request', () => {
        if (++requests === 2) {
          pipelined.resolve()
        }
      })
      const socket = await connected(port)
      socket.on('error', () => undefined)
      try {
        socket.setEncoding('utf8')
        socket.write('GET /c/slow HTTP/1.1\r\nHost: x\r\n\r\nGET /c/hit HTTP/1.1\r\nHost: x\r\n\r\n')
        await entered.promise
        await pipelined.promise
        const closing = app.close()
        await notListening(app)
        const answered = receive(socket, /\r\n\r\nhit$/)
        held.resolve()

        const received = await answered
        // Both answers keep the connection alive: the client closes it.
        socket.end()
        await closing
        expect(hits()).toBe(1)
        expect(received.match(/HTTP\/1\.1 200 /g)).toHaveLength(2)
        expect(received.match(/\r\nconnection: keep-alive\r\n/gi)).toHaveLength(2)
      } finally {
        socket.destroy()
      }
    })

    it('answers a request a native checkContinue listener queued behind one in flight as closing starts', async () => {
      const { routes, entered, held } = closingRoutes()
      const { app, port } = await serve(routes)
      const queued = Promise.withResolvers<void>()
      ;(app.instance as NetServer).on('checkContinue', (_req: IncomingMessage, res: ServerResponse) => {
        res.end('mine')
        queued.resolve()
      })
      const socket = await connected(port)
      socket.on('error', () => undefined)
      try {
        socket.setEncoding('utf8')
        socket.write(
          'GET /c/slow HTTP/1.1\r\nHost: x\r\n\r\n' +
            'POST /native HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 0\r\n\r\n',
        )
        await entered.promise
        await queued.promise
        const closing = app.close()
        await notListening(app)
        const answered = receive(socket, /\r\n\r\nmine$/)
        held.resolve()

        const received = await answered
        expect(received.match(/HTTP\/1\.1 200 /g)).toHaveLength(2)
        expect(received.indexOf('\r\n\r\nslow')).toBeLessThan(received.indexOf('\r\n\r\nmine'))
        socket.end()
        await closing
      } finally {
        socket.destroy()
      }
    })

    it('sends no 100 Continue before an answer that does not take the body once closing', async () => {
      const entered = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const routes = new Router('/c')
      routes
        .post('/upload')
        .body('stream')
        .handler(async () => {
          entered.resolve()
          await held.promise
          return 'uploaded'
        })
      const { app, port } = await serve(routes)
      const socket = await connected(port)
      socket.on('error', () => undefined)
      try {
        socket.setEncoding('utf8')
        socket.write(
          'POST /c/upload HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nExpect: 100-continue\r\n\r\n',
        )
        await entered.promise
        const closing = app.close()
        await notListening(app)
        const head = receive(socket, /\r\n\r\n/)
        held.resolve()

        expect((await head).startsWith('HTTP/1.1 200')).toBe(true)
        socket.end()
        await closing
      } finally {
        held.resolve()
        socket.destroy()
      }
    })

    it('answers an HTTP/2 stream in flight once closing', async () => {
      const { routes, entered, held } = closingRoutes()
      const { app, origin } = await serve(routes, { settings: { http2: true } })
      const session = http2Connect(origin)
      session.on('error', () => undefined)
      try {
        const stream = session.request({ ':path': '/c/slow' }, { endStream: true })
        const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
        stream.resume()
        await entered.promise
        const closing = app.close()
        await notListening(app)
        held.resolve()

        expect(await status).toBe(200)
        session.close()
        await closing
      } finally {
        session.close()
      }
    })
  })
})
