import { afterEach, describe, expect, it, jest, mock, spyOn } from 'bun:test'
import { connect, type Socket } from 'node:net'

import { newNoopLogger } from '@caffeinejs/application/logger'
import {
  Catch,
  createWebApplication,
  ErrConfiguration,
  type ErrorHandler,
  type IContext,
  Router,
} from '@caffeinejs/http'
import { decompression } from '@caffeinejs/http/compress'
import { Byte } from '@caffeinejs/std/bytes'
import { Millisecond } from '@caffeinejs/std/duration'

import { bun } from './bun.js'
import type { BunServeOptions, BunServer } from './runtime.js'

/** What a test closes once it is over: the applications it started and the sockets it opened. */
const apps: Array<{ close(): Promise<void> }> = []
const sockets: Socket[] = []

afterEach(async () => {
  jest.useRealTimers()
  mock.restore()
  for (const socket of sockets.splice(0)) {
    socket.destroy()
  }
  await Promise.all(apps.splice(0).map(app => app.close().catch(() => undefined)))
})

/** An application on `bun()` on a port the OS assigns, answering `GET /hi`. */
function application(settings: object = {}) {
  return createWebApplication({ adapter: bun() })
    .server(() => ({ listen: { host: '127.0.0.1', port: 0 }, ...settings }))
    .mount(new Router('/hi').get('/').handler(() => 'hi'))
}

/** Runs `app` on Bun's server, closed once the test is over. */
async function listening<A extends { run(): Promise<unknown>; close(): Promise<void> }>(app: A): Promise<A> {
  apps.push(app)
  await app.run()
  return app
}

// Bun's fake clock advances synchronously: each 10 ms step lets the promises a fired timer started settle, and so start
// the timers they set, before the next.
async function step(): Promise<void> {
  jest.advanceTimersByTime(10 * Millisecond)
  await new Promise(resolve => setImmediate(resolve))
}

/** Drives Bun's fake clock until `settled` settles. */
async function driveUntil(settled: Promise<unknown>): Promise<void> {
  let done = false
  void settled.then(
    () => (done = true),
    () => (done = true),
  )
  while (!done) {
    await step()
  }
}

/** Drives Bun's fake clock `ms` ahead. */
async function driveFor(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 10 * Millisecond) {
    await step()
  }
}

/** A socket to `origin`, destroyed once the test is over. */
function rawSocket(origin: string): Socket {
  const { hostname, port } = new URL(origin)
  const socket = connect(Number(port), hostname)
  sockets.push(socket)
  // The test cuts the request short on purpose: the server resetting the socket then is expected, not a failure.
  socket.on('error', () => undefined)
  return socket
}

describe('BunHostedServer', () => {
  // A connection whose request is being answered must not be cut, however long it is silent; one idle after its answer
  // must be, or every client that goes quiet holds its socket for good.
  it('lifts the idle cut while a request is answered, and puts it back as the answer is handed over', async () => {
    const serve = spyOn(Bun, 'serve')
    const timeouts: number[] = []
    const app = await listening(
      application().serverCallback((_, server) => {
        const timeout = server.timeout.bind(server)
        server.timeout = (request, seconds) => {
          timeouts.push(seconds)
          timeout(request, seconds)
        }
      }),
    )

    const res = await fetch(`${app.address!.origin}/hi`)
    await res.text()

    expect(res.status).toBe(200)
    expect(serve.mock.calls[0]![0].idleTimeout).toBe(72)
    expect(timeouts).toEqual([0, 72])
  })

  it('puts the idle cut back with the first chunk of a stream, not as the stream is returned', async () => {
    const timeouts: number[] = []
    const started = Promise.withResolvers<void>()
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    let sent = 0
    const app = await listening(
      application()
        .mount(
          new Router('/slow').get('/').handler(() => {
            started.resolve()
            return new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (sent++ === 0) {
                  await first.promise
                  controller.enqueue(new TextEncoder().encode('a'))
                  return
                }
                await second.promise
                controller.close()
              },
            })
          }),
        )
        .serverCallback((_, server) => {
          const timeout = server.timeout.bind(server)
          server.timeout = (request, seconds) => {
            timeouts.push(seconds)
            timeout(request, seconds)
          }
        }),
    )

    const pending = fetch(`${app.address!.origin}/slow`)
    await started.promise
    await new Promise(resolve => setImmediate(resolve))
    expect(timeouts).toEqual([0])
    first.resolve()
    const res = await pending
    expect(timeouts).toEqual([0, 72])
    second.resolve()

    expect(await res.text()).toBe('a')
    expect(timeouts).toEqual([0, 72])
  })

  it('reports no address once closed, even when Bun fails to stop', async () => {
    const app = await listening(
      application().serverCallback((_, server) => {
        const stop = server.stop.bind(server)
        server.stop = async () => {
          await stop(true)
          throw new Error('stop failed')
        }
      }),
    )

    await app.close().catch(() => undefined)

    expect(app.address).toBe(undefined)
  })

  it('reports why Bun failed to stop to the caller of close()', async () => {
    const failure = new Error('Cannot stop Bun')
    const app = await listening(
      application().serverCallback((_, server) => {
        const stop = server.stop.bind(server)
        server.stop = async () => {
          await stop(true)
          throw failure
        }
      }),
    )

    const closing = await app.close().catch((err: unknown) => err)

    expect(closing).toBeInstanceOf(AggregateError)
    expect((closing as AggregateError).errors).toHaveLength(1)
    expect((closing as AggregateError).errors[0]).toBe(failure)
  })

  // Bun answers a failed handler with a page of its own, which outside production shows the error to the client.
  it("answers the 500 problem, not Bun's error page, when a header value cannot be sent", async () => {
    const app = await listening(
      application().mount(
        new Router('/bad-header').get('/').handler(ctx => {
          ctx.header('x-bad', 'a\r\nb')
          return 'never'
        }),
      ),
    )

    const res = await fetch(`${app.address!.origin}/bad-header`)

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(res.headers.has('x-bad')).toBe(false)
  })

  it('sends what an error handler answers when a header value cannot be sent', async () => {
    @Catch(TypeError)
    class Removing implements ErrorHandler<TypeError> {
      handle(ctx: IContext): object {
        ctx.removeHeader('x-bad')
        ctx.status(422)
        return { handled: true }
      }
    }
    const app = await listening(
      application().mount(
        new Router('/bad-header')
          .catchBy([Removing])
          .get('/')
          .handler(async ctx => {
            ctx.header('x-bad', 'a\r\nb')
            return 'never'
          }),
      ),
    )

    const res = await fetch(`${app.address!.origin}/bad-header`)

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ handled: true })
  })

  for (const kind of ['sync', 'async'] as const) {
    it(`answers an empty 500, not Bun's error page, when the engine has no answer left for a ${kind} route`, async () => {
      // A log transport that fails takes the engine's last answer with it.
      const failing = (): never => {
        throw new Error('log transport')
      }
      const app = await listening(
        application()
          .logger(b => b.use({ ...newNoopLogger(), error: failing }))
          .mount(
            new Router('/boom').get('/').handler(ctx => {
              const boom = (): never => {
                throw new Error('secret')
              }
              return kind === 'async' ? Promise.resolve().then(boom) : boom()
            }),
          ),
      )

      const res = await fetch(`${app.address!.origin}/boom`)

      expect(res.status).toBe(500)
      expect(await res.text()).toBe('')
    })
  }

  it('passes http2 and http1 to Bun.serve', async () => {
    const serve = spyOn(Bun, 'serve')

    await listening(application({ http2: true, http1: false }))

    expect(serve.mock.calls[0]![0]).toMatchObject({ http2: true, http1: false })
  })

  it('passes neither when unset', async () => {
    const serve = spyOn(Bun, 'serve')

    await listening(application())

    expect('http2' in serve.mock.calls[0]![0]).toBe(false)
    expect('http1' in serve.mock.calls[0]![0]).toBe(false)
  })

  it('refuses http2 on a Unix socket', async () => {
    const failure = await listening(application({ http2: true, listen: { path: '/tmp/x.sock' } })).then(
      () => undefined,
      (err: unknown) => err,
    )

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as Error).message).toBe(
      'Cannot serve HTTP/2 on a Unix socket: Bun serves it on a TCP port only\nPossible Solutions:\n' +
        '  - Listen on a host and port\n  - Leave http2 out',
    )
  })

  it('counts a body that declares no length to bodyLimit as it streams', async () => {
    const app = await listening(
      application({ bodyLimit: 8 * Byte }).mount(
        new Router('/up')
          .post('/')
          .body('buffer')
          .handler(ctx => String((ctx.req.body() as Uint8Array).byteLength)),
      ),
    )

    // One chunk per read. With `onCancel`, the source never ends: only a read cut at the limit settles it.
    const post = (sizes: number[], onCancel?: () => void): Request => {
      const queue = [...sizes]
      const request = new Request(`${app.address!.origin}/up`, {
        method: 'POST',
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const size = queue.shift()
              if (size !== undefined) {
                controller.enqueue(new Uint8Array(size))
              } else if (onCancel === undefined) {
                controller.close()
              }
            },
            cancel: onCancel,
          },
          { highWaterMark: 0 },
        ),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })
      expect(request.headers.get('content-length')).toBe(null)
      return request
    }

    const within = await fetch(post([4, 4]))
    expect(within.status).toBe(200)
    expect(await within.text()).toBe('8')

    const cancelled = Promise.withResolvers<void>()
    const over = await fetch(post([5, 5], () => cancelled.resolve()))
    expect(over.status).toBe(413)
    await cancelled.promise
  })

  // Bun answers a handler that fails while its connection is open with its own 500: the connection must go first, and
  // Bun then gets an answer rather than a failed handler.
  it('cuts the connections of the requests still in flight on a forced close, and hands Bun a 503 for each', async () => {
    const reached = Promise.withResolvers<void>()
    const events: unknown[] = []
    // What the adapter's fetch callback hands Bun, through Bun's real server.
    const answers: Array<Promise<Response>> = []
    const serve = Bun.serve.bind(Bun) as unknown as (options: BunServeOptions) => BunServer
    spyOn(Bun, 'serve').mockImplementation(((options: BunServeOptions) =>
      serve({
        ...options,
        fetch: (request, server) => {
          const answer = Promise.resolve(options.fetch(request, server))
          answers.push(answer)
          return answer
        },
      })) as unknown as typeof Bun.serve)
    const app = await listening(
      application()
        .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
        .serverCallback((_, server) => {
          const stop = server.stop.bind(server)
          server.stop = closeActiveConnections => {
            events.push(['stop', closeActiveConnections])
            return stop(closeActiveConnections)
          }
        })
        .mount(
          new Router('/slow').get('/').handler(() => {
            reached.resolve()
            return new Promise<never>(() => undefined)
          }),
        ),
    )
    const outcome = fetch(`${app.address!.origin}/slow`).then(
      res => `answered ${res.status}`,
      () => 'cut',
    )
    await reached.promise
    jest.useFakeTimers()

    // The budget starts once the drain delay's own timer has fired.
    await driveUntil(app.close().catch(() => undefined))

    expect(await outcome).toBe('cut')
    expect(events).toEqual([
      ['stop', false],
      ['stop', true],
    ])
    expect(answers).toHaveLength(1)
    const answer = await answers[0]!
    expect(answer.status).toBe(503)
  })

  it('cuts the connections Bun still waits on at the budget when an onClose hook failed before it, and logs the hook', async () => {
    const failure = new Error('Cannot close the pool')
    const logged: Array<{ err: unknown }> = []
    const events: unknown[] = []
    const cut = Promise.withResolvers<void>()
    const app = await listening(
      application()
        .logger(l =>
          l.use({ ...newNoopLogger(), error: (fields: unknown) => void logged.push(fields as { err: unknown }) }),
        )
        .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
        .onClose(() => {
          events.push('onClose')
          throw failure
        })
        .serverCallback((_, server) => {
          const stop = server.stop.bind(server)
          // Bun's graceful stop settles once its last connection is gone: here, when the forced stop cuts it.
          server.stop = async closeActiveConnections => {
            events.push(['stop', closeActiveConnections])
            await stop(closeActiveConnections)
            if (closeActiveConnections === true) {
              cut.resolve()
            } else {
              await cut.promise
            }
          }
        }),
    )
    jest.useFakeTimers()

    const closing = app.close()
    await driveFor(190 * Millisecond)
    expect(events).not.toContainEqual(['stop', true])
    // The budget starts once the drain delay's own timer, one step in, has fired.
    await driveFor(30 * Millisecond)
    expect(events).toContainEqual(['stop', true])
    await driveUntil(closing)

    await expect(closing).resolves.toBeUndefined()
    expect(logged[0]?.err).toBe(failure)
    expect(events).toEqual([['stop', false], 'onClose', ['stop', true]])
  })

  describe('a refused body', () => {
    function uploads() {
      return application().mount(
        new Router('/up')
          .post('/')
          .bodyLimit(10 * Byte)
          .handler(ctx => String(ctx.req.body())),
      )
    }

    const streamed = (origin: string, size: number): Request =>
      new Request(`${origin}/up`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              controller.enqueue(new Uint8Array(size))
              controller.close()
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })

    it('closes the connection after refusing a body declared over the limit', async () => {
      const app = await listening(uploads())

      const res = await fetch(`${app.address!.origin}/up`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-length': '100' },
        body: 'x'.repeat(100),
      })

      expect(res.status).toBe(413)
      expect(res.headers.get('connection')).toBe('close')
    })

    it('reads a body of exactly the limit', async () => {
      const app = await listening(uploads())

      const res = await fetch(`${app.address!.origin}/up`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-length': '10' },
        body: 'x'.repeat(10),
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('connection')).toBe(null)
      expect(await res.text()).toBe('x'.repeat(10))
    })

    it('closes the connection after cutting a body of no declared length at the limit', async () => {
      const app = await listening(uploads())

      const res = await fetch(streamed(app.address!.origin, 100))

      expect(res.status).toBe(413)
      expect(res.headers.get('connection')).toBe('close')
    })

    // Only a body the server refused closes the connection: one the client cut short is a failed read, not a refusal.
    it.each<[string, string, string]>([
      ['a body of no declared length', 'transfer-encoding: chunked', '3\r\nabc\r\n'],
      ['a body that declares its length', 'content-length: 6', 'abc'],
    ])('answers 400 to %s that the client cuts short', async (_name, framing, part) => {
      const arrived = Promise.withResolvers<void>()
      const ended = Promise.withResolvers<number>()
      const app = await listening(
        uploads()
          .onRequest(() => arrived.resolve())
          .onRequestEnd(ctx => ended.resolve(ctx.statusCode)),
      )
      const socket = rawSocket(app.address!.origin)

      socket.write(`POST /up HTTP/1.1\r\nhost: localhost\r\ncontent-type: text/plain\r\n${framing}\r\n\r\n${part}`)
      await arrived.promise
      socket.destroy()

      expect(await ended.promise).toBe(400)
    })

    // The route's cancel has not travelled through the body's streams when it answers: the body is refused by then.
    it('closes the connection after a route cancels its body and answers at once', async () => {
      const app = await listening(
        application().mount(
          new Router('/up')
            .post('/')
            .body('stream')
            .handler(ctx => {
              void (ctx.req.body() as ReadableStream<Uint8Array>).cancel()
              return 'ok'
            }),
        ),
      )

      const res = await fetch(streamed(app.address!.origin, 5))

      expect(res.status).toBe(200)
      expect(res.headers.get('connection')).toBe('close')
    })

    it('closes the connection after a route reads a body whose coding is malformed', async () => {
      const app = await listening(
        application()
          .use(decompression())
          .mount(
            new Router('/up')
              .post('/')
              .body('stream')
              .handler(async ctx => new Uint8Array(await new Response(ctx.req.body() as ReadableStream).arrayBuffer())),
          ),
      )

      const res = await fetch(
        new Request(`${app.address!.origin}/up`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' },
          body: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(new TextEncoder().encode('not gzip at all'))
                controller.close()
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: 'half',
        } as RequestInit & { duplex: 'half' }),
      )

      expect(res.status).toBe(400)
      expect(res.headers.get('connection')).toBe('close')
    })

    it('keeps the connection after a body read whole', async () => {
      const app = await listening(uploads())

      const res = await fetch(`${app.address!.origin}/up`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'x'.repeat(5),
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('connection')).toBe(null)
    })
  })
})
