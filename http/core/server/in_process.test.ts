import { Readable } from 'node:stream'

import { CaffeineIoC, Scopes } from '@caffeinejs/di'
import { Byte } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { Router } from '../routing/programmatic/programmatic.js'

// Any router and any fetch application, as `mount` takes them: the route types each carries are not under test here.
type AnyRouter = Router<any, any, any, any, any>
type FetchApp = WebApplication<any, any, any>

let app: FetchApp | undefined

afterEach(async () => {
  vi.useRealTimers()
  await app?.close()
  app = undefined
})

async function serve(router: AnyRouter, container = new CaffeineIoC()): Promise<FetchApp> {
  app = createWebApplication({ container }).mount(router)
  await app.bootstrap()
  return app
}

/** A stream of `first`, then `rest` once `release` is called, then its end. */
function latched(first: string, rest: string): { stream: ReadableStream<Uint8Array>; release: () => void } {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  let sent = false
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(new TextEncoder().encode(first))
        return
      }
      await held
      controller.enqueue(new TextEncoder().encode(rest))
      controller.close()
    },
  })
  return { stream, release }
}

/** A handler that reads its streamed body to the end, calling `release` once it has read the first chunk. */
function readAll(release: () => void) {
  return async (ctx: { req: { body(): unknown } }): Promise<string> => {
    const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    let text = decoder.decode((await reader.read()).value)
    release()
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      text += decoder.decode(chunk.value)
    }
    return text
  }
}

describe('requestInProcess', () => {
  it('resolves a path against http://localhost', async () => {
    const served = await serve(new Router('/h').get('/').handler(ctx => ctx.req.host))

    expect(await (await served.request('/h')).text()).toBe('localhost')
  })

  it('takes a Request and a URL as fetch does', async () => {
    const served = await serve(new Router('/a').get('/').handler(ctx => ctx.req.host))

    for (const input of [new Request('http://x/a'), new URL('http://x/a')]) {
      const res = await served.request(input)

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('x')
    }
  })

  it('rejects at once with the reason of an aborted signal', async () => {
    const served = await serve(new Router('/a').get('/').handler(() => 'a'))
    const reason = new Error('gone')

    await expect(served.request('/a', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  })

  it('rejects with the reason when the signal aborts while the handler runs, and aborts ctx.signal', async () => {
    let started!: () => void
    const running = new Promise<void>(resolve => (started = resolve))
    let signal: AbortSignal | undefined
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const served = await serve(
      new Router('/a').get('/').handler(async ctx => {
        signal = ctx.signal
        started()
        await held
        return 'late'
      }),
    )
    const controller = new AbortController()
    const reason = new Error('client left')

    const pending = served.request('/a', { signal: controller.signal })
    await running
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(signal?.aborted).toBe(true)
    release()
  })

  it('lets go of an upload the server is reading whole when the signal aborts', async () => {
    let pulled!: () => void
    const reading = new Promise<void>(resolve => (pulled = resolve))
    let cancelled!: (reason: unknown) => void
    const released = new Promise<unknown>(resolve => (cancelled = resolve))
    // Open and silent once read: only a cancel ends it.
    const body = new ReadableStream<Uint8Array>({ pull: () => pulled(), cancel: cancelled }, { highWaterMark: 0 })
    const served = await serve(
      new Router('/a')
        .post('/')
        .body('buffer')
        .handler(() => 'read'),
    )
    const controller = new AbortController()
    const reason = new Error('client left')

    const pending = served.request('/a', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/octet-stream' },
      signal: controller.signal,
      duplex: 'half',
    } as RequestInit)
    await reading
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(await released).toBe(reason)
  })

  // The answer is the caller's once handed over, but the caller can still hang up: the body it is reading fails, as a
  // client's body does when its connection drops, and the server lets the request go.
  it('fails the body being read with the reason when the signal aborts after the answer was handed over', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(
        () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('a'))
            },
          }),
      ),
    )
    const controller = new AbortController()
    const reason = new Error('client left')

    const response = await served.request('/s', { signal: controller.signal })
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
    controller.abort(reason)

    await expect(reader.read()).rejects.toBe(reason)
    await served.close()
  })

  // Every chunk is produced after the handler returned, re-resolving the request-scoped binding: a scope torn down
  // at hand-off would show up as a destroyed or a different instance.
  it('keeps the request scope alive while the response streams', async () => {
    let created = 0
    const teardowns: number[] = []
    let notify: () => void = () => undefined
    class Session {
      readonly id = ++created
      destroyed = false
    }
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(session => {
          session.destroyed = true
          teardowns.push(session.id)
          notify()
        }),
    )
    const router = new Router('/scope-stream')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        const handlerSession = deps.session.get()
        let pushed = 0

        return new Readable({
          read() {
            if (pushed === 3) {
              this.push(null)
              return
            }

            pushed++
            setTimeout(() => {
              const session = deps.session.get()
              this.push(`${session.id}:${session.destroyed}:${session === handlerSession}\n`)
            }, 5)
          },
        })
      })
    const served = await serve(router, container)
    const teardown = new Promise<void>(resolve => (notify = resolve))

    const res = await served.request('/scope-stream')

    expect(await res.text()).toBe('1:false:true\n1:false:true\n1:false:true\n')
    await teardown
    expect(teardowns).toEqual([1])
  })

  it('lets close() finish with an in-process body left unread, which stays readable and then releases its request scope', async () => {
    const destroyed: string[] = []
    const released = Promise.withResolvers<void>()
    class Session {}
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          destroyed.push('session')
          released.resolve()
        }),
    )
    const { stream, release } = latched('pi', 'ng')
    const router = new Router('/s')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        deps.session.get()
        return stream
      })
    const served = await serve(router, container)

    const res = await served.request('/s')
    await served.close()
    app = undefined
    expect(destroyed).toEqual([])

    release()
    expect(await res.text()).toBe('ping')
    await released.promise
    expect(destroyed).toEqual(['session'])
  })

  it('streams a body under its own Content-Length to a route that streams it, before the body ends', async () => {
    const { stream, release } = latched('pi', 'ng')
    const served = await serve(new Router('/echo').post('/').body('stream').handler(readAll(release)))

    const res = await served.request('/echo', {
      method: 'POST',
      body: stream,
      headers: { 'content-length': '4', 'content-type': 'text/plain' },
      duplex: 'half',
    } as RequestInit)

    expect(await res.text()).toBe('ping')
  })

  it('streams the body of a Request handed over whole, before the body ends', async () => {
    const { stream, release } = latched('a', 'b')
    const served = await serve(new Router('/e').post('/').body('stream').handler(readAll(release)))

    const res = await served.request(
      new Request('http://localhost/e', { method: 'POST', body: stream, duplex: 'half' } as RequestInit),
    )

    expect(await res.text()).toBe('ab')
  })

  it('streams a body handed over as an async iterable, before it ends', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    async function* body(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode('a')
      await held
      yield new TextEncoder().encode('b')
    }
    const served = await serve(new Router('/e').post('/').body('stream').handler(readAll(release)))

    const res = await served.request('/e', { method: 'POST', body: body(), duplex: 'half' } as unknown as RequestInit)

    expect(await res.text()).toBe('ab')
  })

  it('ends the answer of a route that timed out reading a stalled upload at its timeout', async () => {
    let reading!: () => void
    const started = new Promise<void>(resolve => (reading = resolve))
    // One of its four declared bytes, then silence.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'))
      },
    })
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .timeout(1 * Second)
        .handler(readAll(reading)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const call = served.request('/e', {
      method: 'POST',
      body,
      headers: { 'content-length': '4' },
      duplex: 'half',
    } as RequestInit)
    await started
    await vi.advanceTimersByTimeAsync(1 * Second)
    const res = await call

    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({
      status: 503,
      code: 'ERR_HTTP_SERVICE_UNAVAILABLE',
      detail: 'The request was not answered within 1s',
    })
  })

  it('streams a body handed over as a stream with no length, before the stream ends, as fetch sends it chunked', async () => {
    const { stream, release } = latched('a', 'b')
    const served = await serve(new Router('/e').post('/').body('stream').handler(readAll(release)))

    const res = await served.request('/e', { method: 'POST', body: stream, duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('ab')
  })
})

describe('ctx.req.raw under request()', () => {
  /** A route whose `onRequest` hook answers with what it read of `ctx.req.raw`. */
  function readsRaw(read: (raw: Request) => Promise<string> = raw => raw.text()): AnyRouter {
    return new Router('/r')
      .onRequest(async ctx => {
        ctx.status(200).body(`raw: ${await read(ctx.req.raw)}`)
      })
      .post('/')
      .handler(() => 'route')
  }

  /** A route that reads its text body and answers with it, after `hook` has run on `ctx.req.raw`. */
  function afterHook(hook: (raw: Request) => unknown): AnyRouter {
    return new Router('/r')
      .onRequest(async ctx => {
        await hook(ctx.req.raw)
      })
      .post('/')
      .handler(ctx => ({
        body: ctx.req.body() as unknown,
        used: ctx.req.raw.bodyUsed,
        user: ctx.req.header('x-user') ?? null,
      }))
  }

  const ping = { method: 'POST', body: 'ping', headers: { 'content-type': 'text/plain', 'x-user': 'client' } }

  // `ctx.req.raw` is the request the caller built, which no limit holds: the route's own reads are held to its limit.
  it("hands ctx.req.raw the whole body past the route's limit, where the route's own read answers 413", async () => {
    const raws = new Router('/raw')
      .onRequest(async ctx => {
        ctx.status(200).body(`raw: ${(await ctx.req.raw.text()).length}`)
      })
      .post('/')
      .bodyLimit(10 * Byte)
      .handler(() => 'route')
    const reads = new Router('/read')
      .post('/')
      .bodyLimit(10 * Byte)
      .body('buffer')
      .handler(() => 'read')
    const served = createWebApplication({ container: new CaffeineIoC() }).mount(raws, reads)
    app = served
    await served.bootstrap()
    const upload = { method: 'POST', body: 'x'.repeat(100), headers: { 'content-type': 'application/octet-stream' } }

    const raw = await served.request('/raw', upload)
    const read = await served.request('/read', upload)

    expect(await raw.text()).toBe('raw: 100')
    expect(read.status).toBe(413)
  })

  it('leaves the body to the route when a hook reads only the headers of ctx.req.raw, then waits', async () => {
    const served = await serve(
      afterHook(async raw => {
        void raw.headers
        await Promise.resolve()
        await Promise.resolve()
      }),
    )

    const res = await served.request('/r', ping)

    expect(await res.json()).toEqual({ body: 'ping', used: true, user: 'client' })
  })

  it('leaves the body to the route when a hook reads a clone of ctx.req.raw', async () => {
    let seen: string | undefined
    const served = await serve(afterHook(async raw => (seen = await raw.clone().text())))

    const res = await served.request('/r', ping)

    expect(await res.json()).toEqual({ body: 'ping', used: true, user: 'client' })
    expect(seen).toBe('ping')
  })

  it('shows the route a header a hook removed through ctx.req.raw as gone', async () => {
    const served = await serve(afterHook(raw => raw.headers.delete('x-user')))

    const res = await served.request('/r', ping)

    expect(await res.json()).toEqual({ body: 'ping', used: true, user: null })
  })

  it("cancels the caller's upload when a hook cancels the body of ctx.req.raw", async () => {
    let onCancel!: () => void
    const released = new Promise<void>(resolve => (onCancel = resolve))
    const body = new ReadableStream<Uint8Array>({ cancel: () => onCancel() })
    // The hook answers only once the upload has been cancelled.
    const served = await serve(
      readsRaw(async raw => {
        await raw.body!.cancel()
        await released
        return 'cancelled'
      }),
    )

    const res = await served.request('/r', { method: 'POST', body, duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('raw: cancelled')
  })
})
