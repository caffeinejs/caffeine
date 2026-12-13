import { newNoopLogger } from '@caffeinejs/application/logger'
import {
  createWebApplication,
  ErrConfiguration,
  ErrHTTPServiceUnavailable,
  Router,
  type WebApplication,
} from '@caffeinejs/http'
import { decompression } from '@caffeinejs/http/compress'
import { Byte } from '@caffeinejs/std/bytes'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bun } from './bun.js'
import type { BunServeOptions, BunServer } from './runtime.js'

/** `Bun.serve` as the adapter calls it, under Node: what it was handed, and a server that records what it is told. */
interface FakeBun {
  readonly server: BunServer
  /** Each `timeout(request, seconds)` call's seconds, in order. */
  readonly timeouts: number[]
  options(): BunServeOptions
}

let fake: FakeBun
let stop: (closeActiveConnections?: boolean) => Promise<void>

beforeEach(() => {
  const timeouts: number[] = []
  let handed: BunServeOptions | undefined
  stop = () => Promise.resolve()

  const server: BunServer = {
    address: { address: '127.0.0.1', port: 4000 },
    hostname: '127.0.0.1',
    port: 4000,
    url: new URL('http://127.0.0.1:4000/'),
    requestIP: () => ({ address: '127.0.0.1' }),
    timeout: (_request, seconds) => void timeouts.push(seconds),
    stop: closeActiveConnections => stop(closeActiveConnections),
  }

  fake = { server, timeouts, options: () => handed! }
  ;(globalThis as { Bun?: unknown }).Bun = {
    serve: (options: BunServeOptions) => {
      handed = options
      return server
    },
  }
})

afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as { Bun?: unknown }).Bun
})

async function running(settings: object = {}): Promise<WebApplication<unknown, unknown>> {
  const fixed = { listen: { host: '127.0.0.1', port: 0 } }
  const app = createWebApplication({ adapter: bun() })
    .server(() => ({ ...fixed, ...settings }))
    .mount(new Router('/hi').get('/').handler(() => 'hi'))
  await app.run()
  return app
}

describe('BunHostedServer', () => {
  // A connection whose request is being answered must not be cut, however long it is silent; one idle after its answer
  // must be, or every client that goes quiet holds its socket for good.
  it('lifts the idle cut while a request is answered, and puts it back as the answer is handed over', async () => {
    const app = await running()

    try {
      const res = await fake.options().fetch(new Request('http://127.0.0.1:4000/hi'), fake.server)

      expect(res.status).toBe(200)
      expect(fake.options().idleTimeout).toBe(72)
      expect(fake.timeouts).toEqual([0, 72])
    } finally {
      await app.close()
    }
  })

  it('reports no address once closed, even when Bun fails to stop', async () => {
    const app = await running()
    stop = () => Promise.reject(new Error('stop failed'))

    await app.close().catch(() => undefined)

    expect(app.address).toBe(undefined)
  })

  it('reports why Bun failed to stop to the caller of close()', async () => {
    const failure = new Error('Cannot stop Bun')
    const app = await running()
    stop = () => Promise.reject(failure)

    const closing = await app.close().catch((err: unknown) => err)

    expect(closing).toBeInstanceOf(AggregateError)
    expect((closing as AggregateError).errors).toHaveLength(1)
    expect((closing as AggregateError).errors[0]).toBe(failure)
  })

  it('passes http2 and http1 to Bun.serve', async () => {
    const app = await running({ http2: true, http1: false })

    try {
      expect(fake.options()).toMatchObject({ http2: true, http1: false })
    } finally {
      await app.close()
    }
  })

  it('passes neither when unset', async () => {
    const app = await running()

    try {
      expect('http2' in fake.options()).toBe(false)
      expect('http1' in fake.options()).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('refuses http2 on a Unix socket', async () => {
    const failure = await running({ http2: true, listen: { path: '/tmp/x.sock' } }).then(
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
    const app = createWebApplication({ adapter: bun() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 }, bodyLimit: 8 * Byte }))
      .mount(
        new Router('/up')
          .post('/')
          .body('buffer')
          .handler(ctx => String((ctx.req.body() as Uint8Array).byteLength)),
      )
    await app.run()

    // One chunk per read. With `onCancel`, the source never ends: only a read cut at the limit settles it.
    const post = (sizes: number[], onCancel?: () => void): Request => {
      const queue = [...sizes]
      const request = new Request('http://127.0.0.1:4000/up', {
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

    try {
      const within = await fake.options().fetch(post([4, 4]), fake.server)
      expect(within.status).toBe(200)
      expect(await within.text()).toBe('8')

      let cancelled = false
      const over = await fake.options().fetch(
        post([5, 5], () => {
          cancelled = true
        }),
        fake.server,
      )
      expect(over.status).toBe(413)
      expect(cancelled).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('stops Bun with its connections cut before it fails the requests still in flight', async () => {
    const started = Promise.withResolvers<void>()
    const held = new Promise<never>(() => undefined)
    const app = createWebApplication({ adapter: bun() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
      .mount(
        new Router('/slow').get('/').handler(() => {
          started.resolve()
          return held
        }),
      )
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const events: unknown[] = []
    stop = closeActiveConnections => {
      events.push(['stop', closeActiveConnections])
      return Promise.resolve()
    }
    const outcome = Promise.resolve(fake.options().fetch(new Request('http://127.0.0.1:4000/slow'), fake.server)).then(
      () => void events.push('fulfilled'),
      (err: unknown) => {
        events.push('rejected')
        return err
      },
    )
    await started.promise

    const closing = app.close().catch(() => undefined)
    await vi.advanceTimersByTimeAsync(200 * Millisecond)
    await closing

    expect(await outcome).toBeInstanceOf(ErrHTTPServiceUnavailable)
    const stopped = events.findIndex(event => Array.isArray(event) && event[0] === 'stop' && event[1] === true)
    expect(stopped).not.toBe(-1)
    expect(stopped).toBeLessThan(events.indexOf('rejected'))
    expect(events).not.toContain('fulfilled')
  })

  it('cuts the connections Bun still waits on at the budget when an onClose hook failed before it, and logs the hook', async () => {
    const failure = new Error('Cannot close the pool')
    const logged: Array<{ err: unknown }> = []
    const app = createWebApplication({ adapter: bun() })
      .logger(l =>
        l.use({ ...newNoopLogger(), error: (fields: unknown) => void logged.push(fields as { err: unknown }) }),
      )
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
      .onClose(() => {
        throw failure
      })
    await app.run()
    // Bun's graceful stop settles once the last connection is gone: here, when the forced one cuts it.
    const cut = Promise.withResolvers<void>()
    let forced = false
    stop = closeActiveConnections => {
      if (closeActiveConnections === true) {
        forced = true
        cut.resolve()
      }
      return cut.promise
    }

    await expect(app.close()).resolves.toBeUndefined()

    expect(logged[0]?.err).toBe(failure)
    expect(forced).toBe(true)
  })

  it('answers a request arriving while closing 503, and leaves its connection to Bun', async () => {
    const held = Promise.withResolvers<void>()
    const stopping = Promise.withResolvers<void>()
    const router = new Router('/c')
    router.get('/held').handler(async () => {
      await held.promise
      return 'held'
    })
    router.get('/hi').handler(() => 'hi')
    const app = createWebApplication({ adapter: bun() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .shutdown(s => s.drainDelay(0))
      .mount(router)
    await app.run()
    stop = () => {
      stopping.resolve()
      return Promise.resolve()
    }

    const pending = fake.options().fetch(new Request('http://127.0.0.1:4000/c/held'), fake.server)
    const closing = app.close()
    try {
      await stopping.promise

      const refused = await fake.options().fetch(new Request('http://127.0.0.1:4000/c/hi'), fake.server)
      expect(refused.status).toBe(503)
      expect(refused.headers.get('connection')).toBe(null)
    } finally {
      held.resolve()
      await pending
      await closing
    }
  })

  describe('a refused body', () => {
    async function serving(): Promise<WebApplication<unknown, unknown>> {
      const app = createWebApplication({ adapter: bun() })
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
        .mount(
          new Router('/up')
            .post('/')
            .bodyLimit(10 * Byte)
            .handler(ctx => String(ctx.req.body())),
        )
      await app.run()
      return app
    }

    const streamed = (size: number): Request =>
      new Request('http://127.0.0.1:4000/up', {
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
      const app = await serving()

      try {
        const res = await fake.options().fetch(
          new Request('http://127.0.0.1:4000/up', {
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-length': '100' },
            body: 'x'.repeat(100),
          }),
          fake.server,
        )

        expect(res.status).toBe(413)
        expect(res.headers.get('connection')).toBe('close')
      } finally {
        await app.close()
      }
    })

    // The declared length is the client's word: what arrives is held to the limit all the same.
    it.each([
      ['refuses a body that brings more than the limit under a smaller declared length', 11, 413, 'close'],
      ['reads a body of exactly the limit', 10, 200, null],
    ])('%s', async (_name, size, status, connection) => {
      const app = await serving()

      try {
        const res = await fake.options().fetch(
          new Request('http://127.0.0.1:4000/up', {
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-length': '10' },
            body: 'x'.repeat(size),
          }),
          fake.server,
        )

        expect(res.status).toBe(status)
        expect(res.headers.get('connection')).toBe(connection)
        if (status === 200) {
          expect(await res.text()).toBe('x'.repeat(size))
        }
      } finally {
        await app.close()
      }
    })

    it('closes the connection after cutting a body of no declared length at the limit', async () => {
      const app = await serving()

      try {
        const res = await fake.options().fetch(streamed(100), fake.server)

        expect(res.status).toBe(413)
        expect(res.headers.get('connection')).toBe('close')
      } finally {
        await app.close()
      }
    })

    // Only a body the server refused closes the connection: one the client cut short is a failed read, not a refusal.
    it.each<[string, Record<string, string>]>([
      ['a body of no declared length', {}],
      ['a body that declares its length', { 'content-length': '6' }],
    ])('answers 400 to %s that fails part-way, and leaves the connection open', async (_name, declared) => {
      const app = await serving()
      let sent = false

      try {
        const res = await fake.options().fetch(
          new Request('http://127.0.0.1:4000/up', {
            method: 'POST',
            headers: { 'content-type': 'text/plain', ...declared },
            body: new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (sent) {
                    controller.error(new Error('the client went away'))
                  } else {
                    sent = true
                    controller.enqueue(new Uint8Array(3))
                  }
                },
              },
              { highWaterMark: 0 },
            ),
            duplex: 'half',
          } as RequestInit & { duplex: 'half' }),
          fake.server,
        )

        expect(res.status).toBe(400)
        expect(res.headers.get('connection')).toBe(null)
      } finally {
        await app.close()
      }
    })

    // The route's cancel has not travelled through the body's streams when it answers: the body is refused by then.
    it('closes the connection after a route cancels its body and answers at once', async () => {
      const app = createWebApplication({ adapter: bun() })
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
        .mount(
          new Router('/up')
            .post('/')
            .body('stream')
            .handler(ctx => {
              void (ctx.req.body() as ReadableStream<Uint8Array>).cancel()
              return 'ok'
            }),
        )
      await app.run()

      try {
        const res = await fake.options().fetch(streamed(5), fake.server)

        expect(res.status).toBe(200)
        expect(res.headers.get('connection')).toBe('close')
      } finally {
        await app.close()
      }
    })

    it('closes the connection after a route reads a body whose coding is malformed', async () => {
      const app = createWebApplication({ adapter: bun() })
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
        .use(decompression())
        .mount(
          new Router('/up')
            .post('/')
            .body('stream')
            .handler(async ctx => new Uint8Array(await new Response(ctx.req.body() as ReadableStream).arrayBuffer())),
        )
      await app.run()

      try {
        const res = await fake.options().fetch(
          new Request('http://127.0.0.1:4000/up', {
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
          fake.server,
        )

        expect(res.status).toBe(400)
        expect(res.headers.get('connection')).toBe('close')
      } finally {
        await app.close()
      }
    })

    it('keeps the connection after a body read whole', async () => {
      const app = await serving()

      try {
        const res = await fake.options().fetch(
          new Request('http://127.0.0.1:4000/up', {
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'x'.repeat(5),
          }),
          fake.server,
        )

        expect(res.status).toBe(200)
        expect(res.headers.get('connection')).toBe(null)
      } finally {
        await app.close()
      }
    })
  })
})
