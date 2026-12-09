import { Readable } from 'node:stream'

import { CaffeineIoC, Scopes } from '@caffeinejs/di'
import { Byte } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { on } from '../../platform/runtime.testkit.js'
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

/** The `detail` of a problem answer. */
async function detailOf(res: Response): Promise<string> {
  return ((await res.json()) as { detail: string }).detail
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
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

  it('rejects with the reason, and serves nothing, when the signal aborts while a body is measured', async () => {
    let reached = false
    const served = await serve(
      new Router('/a').post('/').handler(() => {
        reached = true
        return 'a'
      }),
    )
    const controller = new AbortController()
    const reason = new Error('client left')

    const pending = served.request('/a', { method: 'POST', body: 'x', signal: controller.signal })
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(reached).toBe(false)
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

  // The container is disposed after close(): a body nobody read must not keep its request scope past it.
  it('lets close() finish with an in-process body left unread, and releases its request scope', async () => {
    const destroyed: string[] = []
    class Session {}
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => void destroyed.push('session')),
    )
    const router = new Router('/s')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        deps.session.get()
        return new ReadableStream<Uint8Array>()
      })
    const served = await serve(router, container)

    await served.request('/s')
    await served.close()
    app = undefined

    expect(destroyed).toEqual(['session'])
  })

  it('refuses a Content-Length that is not a count of bytes, before the handler runs', async () => {
    let ran = 0
    const served = await serve(
      new Router('/e').post('/').handler(() => {
        ran++
        return 'ran'
      }),
    )

    const call = served.request('/e', { method: 'POST', body: 'abcd', headers: { 'content-length': '4x' } })

    await expect(call).rejects.toThrow(TypeError)
    await expect(call).rejects.toThrow('Cannot send the request: its Content-Length "4x" is not a count of bytes')
    expect(ran).toBe(0)
  })

  it('refuses a Content-Length beside Transfer-Encoding', async () => {
    let ran = 0
    const served = await serve(
      new Router('/e').post('/').handler(() => {
        ran++
        return 'ran'
      }),
    )

    const call = served.request('/e', {
      method: 'POST',
      body: streamOf('abcd'),
      headers: { 'content-length': '4', 'transfer-encoding': 'chunked' },
      duplex: 'half',
    } as RequestInit)

    await expect(call).rejects.toThrow(TypeError)
    await expect(call).rejects.toThrow('Cannot send the request: it carries both Transfer-Encoding and Content-Length')
    expect(ran).toBe(0)
  })

  it('answers 400 to a body longer than its Content-Length, and hands the server no byte past it', async () => {
    const chunks: number[] = []
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => {
          const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            chunks.push(chunk.value.byteLength)
          }
          return 'read'
        }),
    )

    const res = await served.request('/e', { method: 'POST', body: 'abcd', headers: { 'content-length': '2' } })

    expect(res.status).toBe(400)
    expect(await detailOf(res)).toBe('The request body does not match its Content-Length')
    expect(chunks.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(2)
  })

  it('answers 400 to a body shorter than its Content-Length', async () => {
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => new Response(ctx.req.body() as ReadableStream<Uint8Array>).text()),
    )

    const res = await served.request('/e', {
      method: 'POST',
      body: streamOf('ab'),
      headers: { 'content-length': '4' },
      duplex: 'half',
    } as RequestInit)

    expect(res.status).toBe(400)
    expect(await detailOf(res)).toBe('The request body does not match its Content-Length')
  })

  it('rejects with a TypeError a body whose stream yields a chunk that is not bytes, as fetch does', async () => {
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => new Response(ctx.req.body() as ReadableStream<Uint8Array>).text()),
    )
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue([112, 105, 110, 103])
        controller.close()
      },
    })

    const call = served.request('/e', { method: 'POST', body, duplex: 'half' } as RequestInit)

    await expect(call).rejects.toThrow(TypeError)
    await expect(call).rejects.toThrow(
      'Cannot send the request body: its stream yielded a chunk that is not a Uint8Array',
    )
  })

  it('rejects with a TypeError whose cause is the failure of the body stream', async () => {
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => new Response(ctx.req.body() as ReadableStream<Uint8Array>).text()),
    )
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'))
      },
      pull(controller) {
        controller.error(failure)
      },
    })
    const failure = new Error('source gone')

    const call = served.request('/e', { method: 'POST', body, duplex: 'half' } as RequestInit)

    await expect(call).rejects.toThrow(TypeError)
    await expect(call).rejects.toThrow('Cannot send the request body: its stream failed')
    const err = await call.catch((error: unknown) => error)
    expect((err as TypeError).cause).toBe(failure)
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

  it.each([
    ['no body', 'GET', undefined, {}],
    ['a body it measures', 'POST', 'abcd', {}],
    ['a body under its own length', 'POST', streamOf('abcd'), { 'content-length': '4' }],
  ] as const)(
    'hands the route the fetch options the caller set, with %s',
    { fails: on('bun') },
    async (_, method, body, headers) => {
      const options = (ctx: { req: { raw: Request } }) => ({
        redirect: ctx.req.raw.redirect,
        credentials: ctx.req.raw.credentials,
        cache: ctx.req.raw.cache,
        referrer: ctx.req.raw.referrer,
        referrerPolicy: ctx.req.raw.referrerPolicy,
      })
      const served = await serve(new Router('/o').get('/').handler(options).post('/').body('stream').handler(options))

      const res = await served.request('/o', {
        method,
        body,
        headers,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        referrer: 'http://localhost/from',
        referrerPolicy: 'no-referrer',
        duplex: 'half',
      } as RequestInit)

      expect(await res.json()).toEqual({
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        referrer: 'http://localhost/from',
        referrerPolicy: 'no-referrer',
      })
    },
  )

  // A request a socket brought carries neither, and the body reaches the server as a stream, which they refuse.
  const OWN_LENGTH = 'sends a body under its own length with %s, which takes no stream, and leaves it off ctx.req.raw'

  async function sendsUnderOwnLength(
    _: string,
    option: RequestInit,
    field: 'keepalive' | 'mode',
    value: boolean | string,
  ): Promise<void> {
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => ({
          text: await new Response(ctx.req.body() as ReadableStream<Uint8Array>).text(),
          option: ctx.req.raw[field],
        })),
    )

    const res = await served.request(
      new Request('http://localhost/e', {
        method: 'POST',
        body: 'abc',
        headers: { 'content-length': '3' },
        ...option,
      }),
    )

    expect(await res.json()).toEqual({ text: 'abc', option: value })
  }

  it.each([['keepalive', { keepalive: true }, 'keepalive', false]] as const)(
    OWN_LENGTH,
    { fails: on('bun') },
    sendsUnderOwnLength,
  )
  it.each([['no-cors', { mode: 'no-cors' }, 'mode', 'cors']] as const)(OWN_LENGTH, sendsUnderOwnLength)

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

  it('releases an upload the route never read once its answer has been sent, and not before', async () => {
    let cancelled = false
    let onCancel!: () => void
    const released = new Promise<void>(resolve => (onCancel = resolve))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'))
      },
      cancel: () => {
        cancelled = true
        onCancel()
      },
    })
    const answer = latched('first', 'rest')
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(() => answer.stream),
    )

    const res = await served.request('/e', { method: 'POST', body, duplex: 'half' } as RequestInit)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = decoder.decode((await reader.read()).value)

    // The answer is still being sent: a socket would still carry the upload.
    expect(cancelled).toBe(false)
    answer.release()
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      text += decoder.decode(chunk.value)
    }

    expect(text).toBe('firstrest')
    await released
    expect(body.locked).toBe(false)
  })

  it('leaves the request signal alone when it releases an upload that declared more than it sent', async () => {
    let signal: AbortSignal | undefined
    let onCancel!: () => void
    const released = new Promise<void>(resolve => (onCancel = resolve))
    // Open, and silent: nothing of its ten declared bytes has come yet.
    const body = new ReadableStream<Uint8Array>({ cancel: () => onCancel() })
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(ctx => {
          signal = ctx.signal
          return 'ok'
        }),
    )

    const res = await served.request('/e', {
      method: 'POST',
      body,
      headers: { 'content-length': '10' },
      duplex: 'half',
    } as RequestInit)

    expect(await res.text()).toBe('ok')
    await released
    expect(signal!.aborted).toBe(false)
  })

  it('ends the answer of a route that timed out reading a stalled upload at its timeout, and releases the upload', async () => {
    let reading!: () => void
    const started = new Promise<void>(resolve => (reading = resolve))
    let onCancel!: () => void
    const released = new Promise<void>(resolve => (onCancel = resolve))
    // One of its four declared bytes, then silence.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'))
      },
      cancel: () => onCancel(),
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
    await released
  })

  it('releases the upload of a request the server cannot serve at all', async () => {
    let onCancel!: () => void
    const released = new Promise<void>(resolve => (onCancel = resolve))
    const body = new ReadableStream<Uint8Array>({ cancel: () => onCancel() })
    const served = await serve(new Router('/e').post('/').handler(() => 'never'))

    // A request scope is already open around the call, so the server cannot open the request's own.
    const call = served.container.requestScopeManager.run(() =>
      served.request('/e', { method: 'POST', body, duplex: 'half' } as RequestInit),
    )

    await expect(call).rejects.toThrow()
    await released
  })

  it('hands over an answer a BYOB reader can read', { fails: on('bun') }, async () => {
    const served = await serve(new Router('/e').post('/').handler(() => 'ok'))

    const res = await served.request('/e', { method: 'POST', body: 'abcd' })
    const reader = res.body!.getReader({ mode: 'byob' })
    const { value } = await reader.read(new Uint8Array(16))

    expect(new TextDecoder().decode(value)).toBe('ok')
  })

  it(
    'sends a bodiless POST under Content-Length 0 and a bodiless GET under none, whatever they declare',
    { fails: on('bun') },
    async () => {
      const served = await serve(
        new Router('/len')
          .post('/')
          .handler(ctx => ctx.req.header('content-length') ?? 'none')
          .get('/')
          .handler(ctx => ctx.req.header('content-length') ?? 'none'),
      )

      const post = await served.request('/len', { method: 'POST', headers: { 'content-length': '7' } })
      const get = await served.request('/len', { method: 'GET', headers: { 'content-length': '7' } })

      expect(await post.text()).toBe('0')
      expect(await get.text()).toBe('none')
    },
  )

  it('streams a body handed over as a stream with no length, before the stream ends, as fetch sends it chunked', async () => {
    const { stream, release } = latched('a', 'b')
    const served = await serve(new Router('/e').post('/').body('stream').handler(readAll(release)))

    const res = await served.request('/e', { method: 'POST', body: stream, duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('ab')
  })

  it('sends a body with no declared length under the length it measured', { fails: on('bun') }, async () => {
    const served = await serve(new Router('/len').post('/').handler(ctx => ctx.req.header('content-length') ?? 'none'))

    const res = await served.request('/len', { method: 'POST', body: 'abcd' })

    expect(await res.text()).toBe('4')
  })
})

describe('ctx.req.raw under request()', () => {
  /** A route held to 10 bytes, whose `onRequest` hook answers with what it read of `ctx.req.raw`. */
  function readsRaw(read: (raw: Request) => Promise<string> = raw => raw.text()): AnyRouter {
    return new Router('/r')
      .onRequest(async ctx => {
        ctx.status(200).body(`raw: ${await read(ctx.req.raw)}`)
      })
      .post('/')
      .bodyLimit(10 * Byte)
      .handler(() => 'route')
  }

  /** `count` chunks of ten bytes, with no length: `request()` streams it. */
  function chunks(count: number): ReadableStream<Uint8Array> {
    let sent = 0
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ === count) {
          controller.close()
        } else {
          controller.enqueue(new TextEncoder().encode('x'.repeat(10)))
        }
      },
    })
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

  it("holds ctx.req.raw to the route's body limit, failing a read past it with a 413 as a socket's does", async () => {
    const served = await serve(readsRaw())

    const res = await served.request('/r', { method: 'POST', body: chunks(10), duplex: 'half' } as RequestInit)

    expect(res.status).toBe(413)
    expect(await detailOf(res)).toBe('The request body is larger than 10b')
  })

  it('refuses a read of ctx.req.raw declaring more than the limit before reading what it declares', async () => {
    const served = await serve(readsRaw())

    // One byte of the hundred declared: counted alone, it would end short of its length, a 400.
    const res = await served.request('/r', {
      method: 'POST',
      body: streamOf('x'),
      headers: { 'content-length': '100' },
      duplex: 'half',
    } as RequestInit)

    expect(res.status).toBe(413)
    expect(await detailOf(res)).toBe('The request body is larger than 10b')
  })

  it.each([
    ['keepalive', { keepalive: true }],
    ['no-cors', { mode: 'no-cors' }],
  ] as const)('holds ctx.req.raw of a request sent with %s to the limit too', async (_, option) => {
    const served = await serve(readsRaw())

    const over = await served.request('/r', { method: 'POST', body: 'x'.repeat(100), ...option })
    const within = await served.request('/r', { method: 'POST', body: 'hello', ...option })

    expect(over.status).toBe(413)
    expect(await within.text()).toBe('raw: hello')
  })

  it('hands ctx.req.raw a body within the limit whole', async () => {
    const served = await serve(readsRaw())

    const res = await served.request('/r', { method: 'POST', body: chunks(1), duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('raw: xxxxxxxxxx')
  })

  it('reads ctx.req.raw with a BYOB reader, to its end', async () => {
    const served = await serve(
      readsRaw(async raw => {
        const reader = raw.body!.getReader({ mode: 'byob' })
        const { value } = await reader.read(new Uint8Array(16))
        const last = await reader.read(new Uint8Array(16))
        return `${new TextDecoder().decode(value)} ${String(last.done)}`
      }),
    )

    const res = await served.request('/r', { method: 'POST', body: 'ping' })

    expect(await res.text()).toBe('raw: ping true')
  })

  it('reads past an empty chunk of the upload', async () => {
    const served = await serve(readsRaw())
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0))
        controller.enqueue(new TextEncoder().encode('ping'))
        controller.close()
      },
    })

    const res = await served.request('/r', { method: 'POST', body, duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('raw: ping')
  })

  it("cancels the caller's upload as soon as ctx.req.raw passes the limit, as a socket closes", async () => {
    let onCancel!: () => void
    const released = new Promise<void>(resolve => (onCancel = resolve))
    // Open past its ten bytes: only a cancel ends it.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(11)))
      },
      cancel: () => onCancel(),
    })
    // The hook answers only once the upload has been cancelled: sending the answer would release it anyway.
    const served = await serve(
      readsRaw(async raw => {
        const failure = await raw.text().then(
          () => 'read',
          (err: unknown) => (err as Error).message,
        )
        await released
        return failure
      }),
    )

    const res = await served.request('/r', { method: 'POST', body, duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('raw: The request body is larger than 10b')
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
    // The hook answers only once the upload has been cancelled: sending the answer would release it anyway.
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
