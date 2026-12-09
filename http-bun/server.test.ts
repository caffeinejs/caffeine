import { createWebApplication, ErrConfiguration, Router, type WebApplication } from '@caffeinejs/http'
import { Byte } from '@caffeinejs/std/bytes'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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
})
