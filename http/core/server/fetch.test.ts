import { getEventListeners } from 'node:events'

import { Byte, type ByteSize } from '@caffeinejs/std/bytes'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { fetchPlatform } from './fetch.js'

// Any router and any fetch application, as `mount` takes them: the route types each carries are not under test here.
type AnyRouter = Router<any, any, any, any, any>
type FetchApp = WebApplication<any, any, any>

let app: FetchApp | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

async function serve(router: AnyRouter): Promise<FetchApp> {
  app = createWebApplication().mount(router)
  await app.bootstrap()
  return app
}

/** A stream of two chunks, the second held until `release` is called. */
function latched(): { stream: ReadableStream<Uint8Array>; release: () => void } {
  let release!: () => void
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  const encoder = new TextEncoder()

  return {
    release,
    stream: new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('a'))
        await held
        controller.enqueue(encoder.encode('b'))
        controller.close()
      },
    }),
  }
}

describe('fetchPlatform', () => {
  it("hands the runtime's extra arguments to ctx.platform.runtime", async () => {
    const served = await serve(new Router('/p').get('/').handler(ctx => ctx.platform as unknown as object))

    const res = await served.fetch(new Request('http://x/p'), 'env', 'exec')

    expect(await res.json()).toEqual({ name: 'fetch', runtime: ['env', 'exec'] })
  })

  it('reads the protocol off the request URL', async () => {
    const served = await serve(new Router('/p').get('/').handler(ctx => ctx.req.protocol))

    expect(await (await served.fetch(new Request('https://x/p'))).text()).toBe('https')
    expect(await (await served.fetch(new Request('http://x/p'))).text()).toBe('http')
  })

  // A request built in-process names its host in its URL alone, as `ctx.req.host` already reads it.
  it('reads the host off the URL when the request sends no Host header', () => {
    expect(fetchPlatform.header(new Request('http://api.example:8080/x'), 'host')).toBe('api.example:8080')
    expect(fetchPlatform.headers(new Request('http://api.example/x')).host).toBe('api.example')
  })

  // The request target is what a client puts on the wire: the path and query, never the fragment.
  it('leaves the fragment out of the request target', () => {
    expect(fetchPlatform.target(new Request('http://x/ok?k=v#part'))).toBe('/ok?k=v')
    expect(fetchPlatform.target(new Request('http://x#part'))).toBe('/')
  })

  // A URL with no path after its authority, such as a URN, still names the root.
  it('takes the root as the request target of a URL with no path', () => {
    expect(fetchPlatform.target(new Request('urn:x'))).toBe('/')
  })

  it('reads a Host header the request sends over its URL', () => {
    const request = new Request('http://a.example/x', { headers: { host: 'b.example' } })

    expect(fetchPlatform.header(request, 'Host')).toBe('b.example')
    expect(fetchPlatform.headers(request).host).toBe('b.example')
  })

  it('reads a name Headers refuses, such as :path, as no field', () => {
    const request = new Request('http://a.example/x')

    expect(fetchPlatform.header(request, ':path')).toBe(undefined)
  })

  // A field that repeats keeps every value, and the single-valued fields beside it still go out.
  it('sends every value of a repeated response header beside the single-valued ones', async () => {
    const served = await serve(
      new Router('/h').get('/').handler(ctx => {
        ctx.header('x-one', '1').header('vary', 'accept').header('vary', 'origin', { append: true })
        return 'ok'
      }),
    )

    const res = await served.fetch(new Request('http://x/h'))

    expect(res.headers.get('x-one')).toBe('1')
    expect(res.headers.get('vary')).toBe('accept, origin')
  })

  it('gives ctx.req.raw the very Request handed to fetch', async () => {
    let raw: unknown
    const served = await serve(
      new Router('/p').get('/').handler(ctx => {
        raw = ctx.req.raw
        return 'ok'
      }),
    )
    const request = new Request('http://x/p')

    await (await served.fetch(request)).text()

    expect(raw).toBe(request)
  })

  // Disposing the container under a body still being read would end what the body is made from.
  it('keeps close() waiting until a streamed body has been read', async () => {
    const body = latched()
    const served = await serve(new Router('/s').get('/').handler(() => body.stream))
    const res = await served.fetch(new Request('http://x/s'))
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let closed = false

    const first = await reader.read()
    const closing = served.close().then(() => {
      closed = true
    })
    await new Promise(resolve => setImmediate(resolve))

    expect(decoder.decode(first.value)).toBe('a')
    expect(closed).toBe(false)

    body.release()
    let rest = ''
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      rest += decoder.decode(chunk.value)
    }
    await closing

    expect(rest).toBe('b')
    expect(closed).toBe(true)
    app = undefined
  })

  it('lets close() finish when the client cancels a streamed body', async () => {
    const body = latched()
    const served = await serve(new Router('/s').get('/').handler(() => body.stream))
    const res = await served.fetch(new Request('http://x/s'))

    let closed = false
    await res.body!.cancel()
    const closing = served.close().then(() => {
      closed = true
    })
    await new Promise(resolve => setImmediate(resolve))

    // Before the source is released: the cancel alone ends the body, so close() needs nothing more.
    expect(closed).toBe(true)
    body.release()
    await closing
    app = undefined
  })

  /** An application answering `/s` with `stream`, recording how its request ends, and what settles once it has. */
  async function ending(trace: string[], stream: () => ReadableStream<Uint8Array>, watching = true) {
    const ended = Promise.withResolvers<IContext>()
    app = createWebApplication().onResponse(() => void trace.push('onResponse'))
    if (watching) {
      app.onRequestAborted(() => void trace.push('onRequestAborted'))
    }
    app = app
      .onRequestEnd(ctx => {
        trace.push('onRequestEnd')
        ended.resolve(ctx)
      })
      .mount(new Router('/s').get('/').handler(stream))
    await app.bootstrap()
    return { served: app, ended: ended.promise }
  }

  const twoChunks = (): ReadableStream<Uint8Array> => {
    const body = latched()
    body.release()
    return body.stream
  }

  it('runs onResponse for a body read whole', async () => {
    const trace: string[] = []
    const { served, ended } = await ending(trace, twoChunks)

    expect(await (await served.fetch(new Request('http://x/s'))).text()).toBe('ab')
    await ended

    expect(trace).toEqual(['onResponse', 'onRequestEnd'])
  })

  // A Blob goes to the runtime whole, as a string does: the answer is over once handed over, read or not.
  it('runs onResponse for a Blob answer once it is handed over, before its body is read', async () => {
    const trace: string[] = []
    const ended = Promise.withResolvers<void>()
    app = createWebApplication()
      .onResponse(() => void trace.push('onResponse'))
      .onRequestEnd(() => ended.resolve())
      .mount(new Router('/b').get('/').handler(() => new Blob(['ab'])))
    await app.bootstrap()

    const res = await app.fetch(new Request('http://x/b'))
    await ended.promise

    expect(trace).toEqual(['onResponse'])
    expect(res.headers.get('content-length')).toBe('2')
    expect(await res.text()).toBe('ab')
  })

  it('runs onRequestAborted for a cancelled body', async () => {
    const trace: string[] = []
    const { served, ended } = await ending(trace, twoChunks)

    await (await served.fetch(new Request('http://x/s'))).body!.cancel()
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  // Nothing removes a listener there: a caller that keeps its Request would keep one for each request it made.
  it("leaves no listener on the request's signal once a cancelled body ends the request", async () => {
    const trace: string[] = []
    const { served, ended } = await ending(trace, twoChunks, false)
    const request = new Request('http://x/s')

    await (await served.fetch(request)).body!.cancel()
    await ended

    expect(trace).toEqual(['onRequestEnd'])
    expect(getEventListeners(request.signal, 'abort')).toEqual([])
  })

  it('runs onRequestAborted for a body whose source fails', async () => {
    const trace: string[] = []
    const failure = new Error('the source failed')
    let pulled = false
    const { served, ended } = await ending(
      trace,
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled) {
              throw failure
            }
            pulled = true
            controller.enqueue(new TextEncoder().encode('first'))
          },
        }),
    )

    await expect((await served.fetch(new Request('http://x/s'))).text()).rejects.toBe(failure)
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  it.each([true, false])(
    'aborts ctx.signal with the failure of a body whose source fails (onRequestAborted: %s)',
    async watching => {
      const failure = new Error('the source failed')
      let pulled = false
      const { served, ended } = await ending(
        [],
        () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulled) {
                throw failure
              }
              pulled = true
              controller.enqueue(new TextEncoder().encode('first'))
            },
          }),
        watching,
      )

      await expect((await served.fetch(new Request('http://x/s'))).text()).rejects.toBe(failure)

      expect((await ended).signal.reason).toBe(failure)
    },
  )

  it('tells an onRequestAborted hook the failure of the body, not only the hooks after it', async () => {
    const failure = new Error('the source failed')
    let pulled = false
    const reasons: unknown[] = []
    app = createWebApplication()
      .onRequestAborted(ctx => void reasons.push(ctx.signal.reason))
      .mount(
        new Router('/s').get('/').handler(
          () =>
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (pulled) {
                  throw failure
                }
                pulled = true
                controller.enqueue(new TextEncoder().encode('first'))
              },
            }),
        ),
      )
    await app.bootstrap()

    await expect((await app.fetch(new Request('http://x/s'))).text()).rejects.toBe(failure)
    await new Promise(resolve => setImmediate(resolve))

    expect(reasons.length).toBe(1)
    expect(reasons[0]).toBe(failure)
  })

  it("runs onRequestAborted for an aborted request and fails its body with the caller's reason", async () => {
    const trace: string[] = []
    const { served, ended } = await ending(trace, twoChunks)
    const caller = new AbortController()
    const reason = new Error('no longer needed')

    const res = await served.fetch(new Request('http://x/s', { signal: caller.signal }))
    caller.abort(reason)
    await expect(res.text()).rejects.toBe(reason)
    const ctx = await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
    expect(ctx.signal.reason).toBe(reason)
  })

  // With no onRequestAborted hook only the body watches the caller: it fails as the request aborts.
  it('fails the body of an aborted request with no onRequestAborted hook, and skips onResponse', async () => {
    const trace: string[] = []
    const { served, ended } = await ending(trace, twoChunks, false)
    const caller = new AbortController()
    const reason = new Error('no longer needed')

    const res = await served.fetch(new Request('http://x/s', { signal: caller.signal }))
    caller.abort(reason)
    await expect(res.text()).rejects.toBe(reason)
    const ctx = await ended

    expect(trace).toEqual(['onRequestEnd'])
    expect(ctx.signal.reason).toBe(reason)
  })

  it('cancels a streamed body nobody reads when the client aborts, and ends the request', async () => {
    const trace: string[] = []
    const cancelled = Promise.withResolvers<void>()
    const { served, ended } = await ending(
      trace,
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('a'))
          },
          cancel() {
            cancelled.resolve()
          },
        }),
    )
    const caller = new AbortController()

    await served.fetch(new Request('http://x/s', { signal: caller.signal }))
    caller.abort(new Error('client left'))
    await cancelled.promise
    await ended

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  // The listener that cuts the body on abort goes once the body is read: a caller that keeps its Request would keep one
  // for each request it made.
  it("removes its listener from the request's signal once a streamed body is read whole", async () => {
    const trace: string[] = []
    const { served, ended } = await ending(trace, twoChunks, false)
    const request = new Request('http://x/s')

    expect(await (await served.fetch(request)).text()).toBe('ab')
    await ended

    expect(getEventListeners(request.signal, 'abort')).toEqual([])
  })
})

describe('the body on fetchPlatform', () => {
  const post = (body: RequestInit['body'], headers: Record<string, string> = {}) =>
    new Request('http://x/', { method: 'POST', body, headers })

  it('says a request declares a body only when it carries one of some length', () => {
    expect(fetchPlatform.hasBody(new Request('http://x/'))).toBe(false)
    expect(fetchPlatform.hasBody(post(null))).toBe(false)
    expect(fetchPlatform.hasBody(post('x', { 'content-length': '0' }))).toBe(false)
    expect(fetchPlatform.hasBody(post('x'))).toBe(true)
  })

  it('says a body is consumed once read, or once a reader holds it', async () => {
    const read = post('x')
    await read.text()
    const held = post('x')
    held.body?.getReader()

    expect(fetchPlatform.bodyConsumed(post('x'))).toBe(false)
    expect(fetchPlatform.bodyConsumed(read)).toBe(true)
    expect(fetchPlatform.bodyConsumed(held)).toBe(true)
  })

  // The body `readBody` calls back with, or a rejection with its failure.
  function bodyOf(request: Request, limit: ByteSize): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      fetchPlatform.readBody(request, limit, undefined, (err, bytes) =>
        err === undefined ? resolve(bytes) : reject(err),
      )
    })
  }

  it('reads a body whole', async () => {
    expect(new TextDecoder().decode(await bodyOf(post('ping'), 10 * Byte))).toBe('ping')
  })

  // The engine sets up what a waiting request needs once `readBody` has returned.
  it('calls back once, after it has returned, with the bytes of an empty body', async () => {
    const calls: unknown[] = []
    let returned = false

    fetchPlatform.readBody(new Request('http://localhost/', { method: 'POST' }), 10 * Byte, undefined, (err, bytes) => {
      calls.push({ returned, err, size: bytes?.byteLength })
    })
    returned = true
    await new Promise(resolve => setImmediate(resolve))

    expect(calls).toEqual([{ returned: true, err: undefined, size: 0 }])
  })

  it('refuses a body bringing more than the limit', async () => {
    await expect(bodyOf(post('x'.repeat(11)), 10 * Byte)).rejects.toMatchObject({
      statusCode: 413,
    })
  })

  it("hands the runtime's own Request as ctx.req.raw, whatever the limit, and never reads ctx.signal", () => {
    const request = post('x')
    const ctx = {
      get signal(): AbortSignal {
        throw new Error('ctx.signal was read')
      },
    }

    expect(fetchPlatform.request(request, 10 * Byte, ctx)).toBe(request)
  })
})
