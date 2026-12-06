import { Readable } from 'node:stream'

import { CaffeineIoC, Scopes } from '@caffeinejs/di'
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

  it('refuses a body longer than its Content-Length, and hands the server no byte past it', async () => {
    const chunks: number[] = []
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => {
          try {
            const reader = (ctx.req.body() as ReadableStream<Uint8Array>).getReader()
            for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
              chunks.push(chunk.value.byteLength)
            }
          } catch {
            // The read fails once the call is refused: what it got before is what the test counts.
          }
          return 'read'
        }),
    )

    const call = served.request('/e', { method: 'POST', body: 'abcd', headers: { 'content-length': '2' } })

    await expect(call).rejects.toThrow(TypeError)
    await expect(call).rejects.toThrow('Cannot send the request body: it is longer than its Content-Length of 2 bytes')
    expect(chunks.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(2)
  })

  it('refuses a body shorter than its Content-Length', async () => {
    const served = await serve(
      new Router('/e')
        .post('/')
        .body('stream')
        .handler(async ctx => new Response(ctx.req.body() as ReadableStream<Uint8Array>).text()),
    )

    const call = served.request('/e', {
      method: 'POST',
      body: streamOf('ab'),
      headers: { 'content-length': '4' },
      duplex: 'half',
    } as RequestInit)

    await expect(call).rejects.toThrow(TypeError)
    await expect(call).rejects.toThrow(
      'Cannot send the request body: it ended at 2 bytes, short of its Content-Length of 4 bytes',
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
  ] as const)('hands the route the fetch options the caller set, with %s', async (_, method, body, headers) => {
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
  })

  it.each([
    ['keepalive', { keepalive: true }, 'keepalive', true],
    ['no-cors', { mode: 'no-cors' }, 'mode', 'no-cors'],
  ] as const)('sends a body under its own length with %s, which takes no stream', async (_, option, field, value) => {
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
      new Request('http://localhost/e', { method: 'POST', body: 'abc', headers: { 'content-length': '3' }, ...option }),
    )

    expect(await res.json()).toEqual({ text: 'abc', option: value })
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

  it('hands over an answer a BYOB reader can read', async () => {
    const served = await serve(new Router('/e').post('/').handler(() => 'ok'))

    const res = await served.request('/e', { method: 'POST', body: 'abcd' })
    const reader = res.body!.getReader({ mode: 'byob' })
    const { value } = await reader.read(new Uint8Array(16))

    expect(new TextDecoder().decode(value)).toBe('ok')
  })

  it('sends a bodiless POST under Content-Length 0 and a bodiless GET under none, whatever they declare', async () => {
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
  })

  it('streams a body handed over as a stream with no length, before the stream ends, as fetch sends it chunked', async () => {
    const { stream, release } = latched('a', 'b')
    const served = await serve(new Router('/e').post('/').body('stream').handler(readAll(release)))

    const res = await served.request('/e', { method: 'POST', body: stream, duplex: 'half' } as RequestInit)

    expect(await res.text()).toBe('ab')
  })

  it('sends a body with no declared length under the length it measured', async () => {
    const served = await serve(new Router('/len').post('/').handler(ctx => ctx.req.header('content-length') ?? 'none'))

    const res = await served.request('/len', { method: 'POST', body: 'abcd' })

    expect(await res.text()).toBe('4')
  })
})
