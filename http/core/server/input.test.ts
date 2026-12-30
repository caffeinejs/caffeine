import { once } from 'node:events'
import { connect } from 'node:net'
import { gzipSync } from 'node:zlib'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { Byte } from '@caffeinejs/std/bytes'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { decompression } from '../compress/decompression.js'
import { multipart } from '../multipart/multipart.js'
import { encode, field } from '../multipart/multipart.testkit.js'
import { Router } from '../routing/programmatic/programmatic.js'
import type { ServerSettings } from './settings.js'

// Any router and any fetch application, as `mount` takes them: the route types each carries are not under test here.
type AnyRouter = Router<any, any, any, any, any>
type FetchApp = WebApplication<any, any, any>

let app: FetchApp | undefined
let listening: WebApplication<any, any, any, any> | undefined

afterEach(async () => {
  vi.useRealTimers()
  await app?.close()
  app = undefined
  await listening?.close()
  listening = undefined
})

async function serve(router: AnyRouter, settings: ServerSettings = {}): Promise<FetchApp> {
  app = createWebApplication()
    .server(() => settings)
    .mount(router)
  await app.bootstrap()
  return app
}

function post(served: FetchApp, path: string, body: RequestInit['body'], headers: Record<string, string> = {}) {
  return served.fetch(new Request(`http://localhost${path}`, { method: 'POST', body, headers }))
}

function json(served: FetchApp, path: string, value: unknown) {
  return post(served, path, JSON.stringify(value), { 'content-type': 'application/json' })
}

async function problem(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>
}

/** A body of `size` bytes, its stream pulled only when read: `pulled` says whether anything read it. */
function counted(size: number): { stream: ReadableStream<Uint8Array>; pulled: () => boolean } {
  let pulled = false
  return {
    pulled: () => pulled,
    // No high-water mark: a stream fills its queue as soon as it is built otherwise.
    stream: new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true
          controller.enqueue(new Uint8Array(size))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    ),
  }
}

function streamed(served: FetchApp, path: string, stream: ReadableStream<Uint8Array>, headers: Record<string, string>) {
  return served.fetch(
    new Request(`http://localhost${path}`, { method: 'POST', body: stream, headers, duplex: 'half' } as RequestInit),
  )
}

/** A logger that resolves `late` once the server logs a request that settled after its timeout: no `err` among the fields. */
function lateLogger() {
  const late = Promise.withResolvers<void>()
  const logger = {
    ...newNoopLogger(),
    error: (fields: unknown) => {
      if (typeof fields === 'object' && fields !== null && !('err' in fields)) {
        late.resolve()
      }
    },
  }
  return { late, logger }
}

describe('reading the body', () => {
  it('hands the handler the parsed JSON body', async () => {
    const served = await serve(new Router('/b').post('/').handler(ctx => ({ got: ctx.req.body() })))

    expect(await (await json(served, '/b', { a: 1 })).json()).toEqual({ got: { a: 1 } })
  })

  it('holds a body to the server bodyLimit, answering 413 past it', async () => {
    const served = await serve(
      new Router('/b').post('/').handler(() => 'ok'),
      { bodyLimit: 10 * Byte },
    )

    const res = await post(served, '/b', 'x'.repeat(11), { 'content-type': 'text/plain' })

    expect(res.status).toBe(413)
    expect((await problem(res)).code).toBe('ERR_HTTP_CONTENT_TOO_LARGE')
  })

  it("lets a route's bodyLimit win over the server's", async () => {
    const router = new Router('/b')
      .post('/')
      .bodyLimit(100 * Byte)
      .handler(ctx => ctx.req.body())
    const served = await serve(router, { bodyLimit: 10 * Byte })

    const res = await post(served, '/b', 'x'.repeat(50), { 'content-type': 'text/plain' })

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('x'.repeat(50))
  })

  // Refused from the header: a client cannot make the server read what it already said is too much.
  it('answers 413 to a declared Content-Length over the limit without reading the body', async () => {
    const served = await serve(
      new Router('/b').post('/').handler(() => 'ok'),
      { bodyLimit: 10 * Byte },
    )
    const body = counted(11)

    const res = await streamed(served, '/b', body.stream, { 'content-type': 'text/plain', 'content-length': '11' })

    expect(res.status).toBe(413)
    expect(body.pulled()).toBe(false)
  })

  it.each([1.5, 0, -1, Number.NaN, '1kb'])('fails bootstrap() for a route bodyLimit of %o', async limit => {
    const router = new Router('/bad')
      .post('/')
      .bodyLimit(limit as number)
      .handler(() => 'ok')
    app = createWebApplication().mount(router)

    await expect(app.bootstrap()).rejects.toThrow('is not a whole number of bytes above 0')
  })

  // A GET or HEAD body is never read, so a schema for it would refuse every request: refused at bootstrap.
  it('fails bootstrap() for a body schema on a route whose method carries no body', async () => {
    const router = new Router('/g')
      .get('/')
      .schema({ body: $t.Object({ a: $t.String() }) })
      .handler(() => 'ok')
    app = createWebApplication().mount(router)

    await expect(app.bootstrap()).rejects.toThrow('its method GET carries no body')
  })

  it('answers 415 to a media type no parser reads', async () => {
    const served = await serve(new Router('/b').post('/').handler(() => 'ok'))

    const res = await post(served, '/b', '<a/>', { 'content-type': 'application/xml' })

    expect(res.status).toBe(415)
    expect((await problem(res)).code).toBe('ERR_HTTP_UNSUPPORTED_MEDIA_TYPE')
  })

  // A media type is case-insensitive and its parameters never pick the parser (RFC 9110 §8.3.1).
  it('parses a JSON body sent as Application/JSON with parameters', async () => {
    const served = await serve(new Router('/b').post('/').handler(ctx => ({ body: ctx.req.body() })))

    const res = await post(served, '/b', '{"a":1}', { 'content-type': 'Application/JSON ; Charset=UTF-8' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body: { a: 1 } })
  })

  it('answers 415 naming the type without its parameters, lower-cased', async () => {
    const served = await serve(new Router('/b').post('/').handler(() => 'ok'))

    const res = await post(served, '/b', '<a/>', { 'content-type': 'Application/XML; charset=utf-8' })

    expect(res.status).toBe(415)
    expect((await problem(res)).detail).toBe('Unsupported media type "application/xml"')
  })

  it('answers 415 to a body that names no Content-Type', async () => {
    const served = await serve(new Router('/b').post('/').handler(() => 'ok'))

    const res = await post(served, '/b', new Uint8Array([1, 2, 3]))

    expect(res.status).toBe(415)
  })

  it('reads no body when the request names no Content-Type and carries none', async () => {
    const served = await serve(new Router('/b').post('/').handler(ctx => ({ body: ctx.req.body() ?? null })))

    const res = await post(served, '/b', null)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body: null })
  })

  it('answers 400 to a QUERY request without a Content-Type', async () => {
    const served = await serve(new Router('/q').query('/', {}, () => 'ok'))

    // Bytes, as a string body would be given a text/plain type.
    const res = await served.fetch(
      new Request('http://localhost/q', { method: 'QUERY', body: new Uint8Array([123, 125]) }),
    )

    expect(res.status).toBe(400)
  })

  it.each([
    ['of its own', 'GET'],
    ['that takes a POST too', ['GET', 'POST']],
  ])('never reads the body of a GET on a route %s', async (_name, methods) => {
    const served = await serve(new Router('/b').route(methods, '/').handler(ctx => ({ body: ctx.req.body() ?? null })))

    const res = await served.fetch(
      new Request('http://localhost/b', { headers: { 'content-type': 'application/json' } }),
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body: null })
  })
})

describe("@Body('buffer') and @Body('stream')", () => {
  it("hands a @Body('buffer') route the bytes, whatever their type", async () => {
    const router = new Router('/raw')
      .post('/')
      .body('buffer')
      .handler(ctx => Array.from(ctx.req.body() as Uint8Array))
    const served = await serve(router)

    const res = await post(served, '/raw', new Uint8Array([7, 8, 9]), { 'content-type': 'application/octet-stream' })

    expect(await res.json()).toEqual([7, 8, 9])
  })

  it("holds a @Body('buffer') body to the limit", async () => {
    const router = new Router('/raw')
      .post('/')
      .body('buffer')
      .handler(() => 'ok')
    const served = await serve(router, { bodyLimit: 2 * Byte })

    const res = await post(served, '/raw', new Uint8Array([1, 2, 3]), { 'content-type': 'application/octet-stream' })

    expect(res.status).toBe(413)
  })

  it("hands a @Body('stream') route a stream that fails with a 413 past the limit", async () => {
    const outcome = Promise.withResolvers<number>()
    const router = new Router('/raw')
      .post('/')
      .body('stream')
      .handler(async ctx => {
        try {
          await new Response(ctx.req.body() as ReadableStream<Uint8Array>).arrayBuffer()
          outcome.resolve(200)
        } catch (err) {
          outcome.resolve((err as { statusCode: number }).statusCode)
        }
        return 'done'
      })
    const served = await serve(router, { bodyLimit: 2 * Byte })

    await streamed(served, '/raw', counted(3).stream, { 'content-type': 'application/octet-stream' })

    expect(await outcome.promise).toBe(413)
  })

  it("answers 413 to a @Body('stream') request declaring too much, before its handler", async () => {
    const handled = vi.fn(() => 'ok')
    const router = new Router('/raw').post('/').body('stream').handler(handled)
    const served = await serve(router, { bodyLimit: 2 * Byte })

    const res = await streamed(served, '/raw', counted(3).stream, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    })

    expect(res.status).toBe(413)
    expect(handled).toHaveBeenCalledTimes(0)
  })

  it('fails bootstrap() for a body schema on a route that reads its own body', async () => {
    const router = new Router('/raw')
      .post('/')
      .body('stream')
      .schema({ body: $t.Object({ a: $t.String() }) })
      .handler(() => 'ok')
    app = createWebApplication().mount(router)

    await expect(app.bootstrap()).rejects.toThrow('its body schema needs a parsed body')
  })

  it("boots a @Body('stream') route whose $t.File() body documents the upload", async () => {
    const router = new Router('/raw')
      .post('/')
      .body('stream')
      .schema({ body: $t.File() })
      .handler(() => 'ok')
    const served = await serve(router)

    const res = await post(served, '/raw', 'abc', { 'content-type': 'application/octet-stream' })

    expect(res.status).toBe(200)
  })
})

describe('body parsers and how a route reads its body', () => {
  const xml = { 'content-type': 'application/xml' }
  const echo = () => new Router('/x').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))

  async function serveWith(
    router: AnyRouter,
    configure: (a: FetchApp) => FetchApp,
    settings: ServerSettings = {},
  ): Promise<FetchApp> {
    const served = (app = configure(createWebApplication().server(() => settings)).mount(router))
    await served.bootstrap()
    return served
  }

  it('hands a parser the whole body, held to the limit', async () => {
    const parser = vi.fn((_ctx: IContext, _body: Uint8Array) => 'parsed')
    const served = await serveWith(echo(), a => a.bodyParser('application/xml', parser), { bodyLimit: 4 * Byte })

    const over = await post(served, '/x', '12345', xml)

    expect(over.status).toBe(413)
    expect(parser).toHaveBeenCalledTimes(0)

    const within = await post(served, '/x', '1234', xml)

    expect(within.status).toBe(200)
    expect(parser).toHaveBeenCalledTimes(1)
    const body = parser.mock.calls[0][1]
    expect(body).toBeInstanceOf(Uint8Array)
    expect(body.byteLength).toBe(4)
  })

  it("hands a { body: 'stream' } parser the body as a stream", async () => {
    const router = new Router('/x').post('/').handler(async ctx => ({
      stream: ctx.req.body() instanceof ReadableStream,
      text: await new Response(ctx.req.body() as ReadableStream<Uint8Array>).text(),
    }))
    const served = await serveWith(router, a =>
      a.bodyParser('application/xml', (_ctx, body) => body, { body: 'stream' }),
    )

    const res = await streamed(served, '/x', counted(3).stream, xml)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ stream: true, text: '\0\0\0' })
  })

  it("holds a stream parser's read to the limit", async () => {
    const served = await serveWith(
      echo(),
      a => a.bodyParser('application/xml', async (_ctx, body) => new Response(body).text(), { body: 'stream' }),
      { bodyLimit: 4 * Byte },
    )

    const res = await streamed(served, '/x', counted(8).stream, xml)

    expect(res.status).toBe(413)
  })

  it('hands a parser the decoded bytes of a coded body', async () => {
    const served = await serveWith(echo(), a =>
      a.use(decompression()).bodyParser('application/xml', (_ctx, body) => new TextDecoder().decode(body)),
    )

    const res = await post(served, '/x', gzipSync('<a/>'), { ...xml, 'content-encoding': 'gzip' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body: '<a/>' })
  })

  it('runs no parser on a route that reads its body raw', async () => {
    const parser = vi.fn()
    const router = new Router('/x')
      .post('/')
      .body('buffer')
      .handler(ctx => Array.from(ctx.req.body() as Uint8Array))
    const served = await serveWith(router, a => a.bodyParser('*', parser))

    const res = await post(served, '/x', 'abc', xml)

    expect(await res.json()).toEqual([97, 98, 99])
    expect(parser).toHaveBeenCalledTimes(0)
  })

  it('leaves a form multipart() covers unread, whatever parser is added', async () => {
    const parser = vi.fn()
    const served = await serveWith(echo(), a => a.use(multipart()).bodyParser('*', parser))
    const boundary = 'XyZ-boundary'

    const res = await post(served, '/x', encode([field('a', '1')], boundary), {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    })

    expect(await res.json()).toEqual({ body: null })
    expect(parser).toHaveBeenCalledTimes(0)
  })

  it('hands "*" a body with no Content-Type and no declared length, unless it has no bytes', async () => {
    const parser = vi.fn((_ctx: IContext, _body: Uint8Array) => 'any')
    const served = await serveWith(echo(), a => a.bodyParser('*', parser))

    const full = await streamed(served, '/x', counted(3).stream, {})

    expect(parser).toHaveBeenCalledTimes(1)
    expect(await full.json()).toEqual({ body: 'any' })

    const empty = await streamed(served, '/x', counted(0).stream, {})

    expect(parser).toHaveBeenCalledTimes(1)
    expect(await empty.json()).toEqual({ body: null })
  })

  // The body's bytes come only once the parser has started: a body read before it is called never arrives.
  it('hands a "*" stream parser a body with no Content-Type unread', async () => {
    const opened = Promise.withResolvers<void>()
    const parser = vi.fn(async (_ctx: IContext, body: ReadableStream<Uint8Array>) => {
      opened.resolve()
      return new Response(body).text()
    })
    const served = await serveWith(echo(), a => a.bodyParser('*', parser, { body: 'stream' }))
    const held = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await opened.promise
          controller.enqueue(new TextEncoder().encode('abc'))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )

    const full = await streamed(served, '/x', held, {})

    expect(parser).toHaveBeenCalledTimes(1)
    expect(await full.json()).toEqual({ body: 'abc' })

    const empty = await streamed(served, '/x', counted(0).stream, {})

    expect(parser).toHaveBeenCalledTimes(2)
    expect(await empty.json()).toEqual({ body: '' })
  })
})

describe('validating the request', () => {
  const pets = new Router('/pets')
    .post('/:id')
    .schema({
      params: $t.Object({ id: $t.Integer() }),
      querystring: $t.Object({ page: $t.Integer({ default: 1 }) }),
      body: $t.Object({ name: $t.String({ minLength: 1 }) }),
    })
    .handler(ctx => ({
      id: ctx.req.param('id') as unknown,
      page: ctx.req.query().page,
      body: ctx.req.body(),
    }))

  it('hands the handler what validation produced: converted, defaulted, undeclared body keys dropped', async () => {
    const served = await serve(pets)

    const res = await json(served, '/pets/7', { name: 'rex', owner: 'x' })

    expect(await res.json()).toEqual({ id: 7, page: 1, body: { name: 'rex' } })
  })

  it('answers 422 to a body that fails its schema, naming the rule and where', async () => {
    const served = await serve(pets)

    const res = await json(served, '/pets/7', { name: '' })
    const body = await problem(res)

    expect(res.status).toBe(422)
    expect((body.errors as unknown[])[0]).toMatchObject({
      code: 'ERR_VALIDATION_MIN_LENGTH',
      source: { in: 'body', pointer: '/name' },
    })
  })

  it('answers 400 to a query that fails its schema', async () => {
    const served = await serve(pets)

    const res = await json(served, '/pets/7?page=x', { name: 'rex' })

    expect(res.status).toBe(400)
    expect((await problem(res)).detail).toBe('Invalid query string')
  })

  // The order: params, body, querystring, headers.
  it('names the path parameters when both they and the body fail', async () => {
    const served = await serve(pets)

    const res = await json(served, '/pets/x', { name: '' })

    expect(res.status).toBe(400)
    expect((await problem(res)).detail).toBe('Invalid path parameters')
  })

  // A failure leaves the request as it came: what an onError hook or a catch handler reads is what the client sent.
  it('leaves the query as sent when it fails its schema', async () => {
    let seen: unknown
    const router = new Router('/q')
      .get('/')
      .schema({
        querystring: {
          ...$t.Object({ page: $t.Integer(), q: $t.String({ minLength: 3 }) }),
          additionalProperties: false,
        },
      })
      .onError(ctx => void (seen = { ...ctx.req.query() }))
      .handler(() => 'ok')
    const served = await serve(router)

    const res = await served.fetch(new Request('http://localhost/q?page=2&extra=x&q=a'))

    expect(res.status).toBe(400)
    expect(seen).toEqual({ page: '2', extra: 'x', q: 'a' })
  })

  // A guard or a plugin may look up a name the client chose: validation must not make Object.prototype answer it.
  it('answers no header and no parameter for a name only Object.prototype holds', async () => {
    const router = new Router('/h')
      .get('/:id')
      .schema({ params: $t.Object({ id: $t.Integer() }), headers: $t.Object({ 'x-a': $t.String() }) })
      .handler(ctx => ({
        hasToString: ctx.req.hasHeader('toString'),
        header: typeof ctx.req.header('constructor'),
        param: typeof ctx.req.param('constructor'),
      }))
    const served = await serve(router)

    const res = await served.fetch(new Request('http://localhost/h/1', { headers: { 'x-a': '1' } }))

    expect(await res.json()).toEqual({ hasToString: false, header: 'undefined', param: 'undefined' })
  })

  it("hands the handler a Zod slot's transformed value", async () => {
    const router = new Router('/z')
      .get('/')
      .schema({ querystring: z.object({ n: z.string().transform(s => s.length) }) })
      .handler(ctx => ({ n: ctx.req.query().n }))
    const served = await serve(router)

    expect(await (await served.fetch(new Request('http://localhost/z?n=abc'))).json()).toEqual({ n: 3 })
  })

  it('waits for a Standard Schema that validates asynchronously', async () => {
    const later: StandardSchemaV1<unknown, { ok: boolean }> = {
      '~standard': { version: 1, vendor: 'test', validate: () => Promise.resolve({ value: { ok: true } }) },
    }
    const router = new Router('/a')
      .post('/')
      .schema({ body: later })
      .handler(ctx => ctx.req.body())
    const served = await serve(router)

    expect(await (await json(served, '/a', {})).json()).toEqual({ ok: true })
  })

  // The timeout expires the request while a validator is still out: no slot after it runs on a request whose 503 is
  // still on its way.
  it('runs no later validator once the route timeout expired the request', async () => {
    let releaseParams!: () => void
    const paramsHeld = new Promise<void>(resolve => {
      releaseParams = resolve
    })
    let releaseError!: () => void
    const errorHeld = new Promise<void>(resolve => {
      releaseError = resolve
    })
    let erring!: () => void
    const errored = new Promise<void>(resolve => {
      erring = resolve
    })
    const headersValidate = vi.fn(() => ({ value: {} }))
    const params: StandardSchemaV1<unknown, unknown> = {
      '~standard': { version: 1, vendor: 'test', validate: value => paramsHeld.then(() => ({ value })) },
    }
    const headers: StandardSchemaV1<unknown, unknown> = {
      '~standard': { version: 1, vendor: 'test', validate: headersValidate },
    }
    const router = new Router('/v')
      .get('/:id')
      .timeout(1 * Second)
      .schema({ params, headers })
      .handler(() => 'late')
    app = createWebApplication()
      .onError(async () => {
        erring()
        await errorHeld
      })
      .mount(router)
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = app.fetch(new Request('http://localhost/v/1'))
    await vi.advanceTimersByTimeAsync(1 * Second)
    await errored
    releaseParams()
    await vi.advanceTimersByTimeAsync(0)
    releaseError()
    const res = await pending

    expect(res.status).toBe(503)
    expect(headersValidate).toHaveBeenCalledTimes(0)
  })

  it('keeps the headers a Zod headers slot does not declare', async () => {
    const router = new Router('/h')
      .get('/')
      .schema({ headers: z.object({ 'x-a': z.string() }) })
      .handler(ctx => ({ host: ctx.req.header('host') ?? null, a: ctx.req.header('x-a') }))
    const served = await serve(router)

    const res = await served.fetch(new Request('http://localhost/h', { headers: { host: 'example.test', 'x-a': '1' } }))

    expect(await res.json()).toEqual({ host: 'example.test', a: '1' })
  })

  it('matches a TypeBox header named in any case, converted to its type', async () => {
    const router = new Router('/h')
      .get('/')
      .schema({ headers: $t.Object({ 'X-Page': $t.Number() }) })
      .handler(ctx => ({ page: ctx.req.header('x-page') as unknown }))
    const served = await serve(router)

    const res = await served.fetch(new Request('http://localhost/h', { headers: { 'x-page': '2' } }))

    expect(await res.json()).toEqual({ page: 2 })
  })

  it('matches a TypeBox header named in a union member', async () => {
    const router = new Router('/h')
      .get('/')
      .schema({ headers: $t.Union([$t.Object({ 'X-Page': $t.Number() }), $t.Object({ 'X-Id': $t.String() })]) })
      .handler(ctx => ({ page: ctx.req.header('x-page') as unknown }))
    const served = await serve(router)

    const res = await served.fetch(new Request('http://localhost/h', { headers: { 'x-page': '2' } }))

    expect(await res.json()).toEqual({ page: 2 })
  })

  it('decodes a codec: a $t.Duration() query of "5s" reaches the handler as 5000', async () => {
    const router = new Router('/d')
      .get('/')
      .schema({ querystring: $t.Object({ ttl: $t.Duration() }) })
      .handler(ctx => ({ ttl: ctx.req.query().ttl }))
    const served = await serve(router)

    expect(await (await served.fetch(new Request('http://localhost/d?ttl=5s'))).json()).toEqual({ ttl: 5000 })
  })

  // A slow body counts toward the timeout: reading it is part of serving the request.
  it('answers 503 when the body has not arrived within the handler timeout', async () => {
    const served = await serve(
      new Router('/b').post('/').handler(() => 'ok'),
      { handlerTimeout: 1 * Second },
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const held = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) })

    const answer = streamed(served, '/b', held, { 'content-type': 'text/plain' })
    await vi.advanceTimersByTimeAsync(1 * Second)
    const res = await answer

    expect(res.status).toBe(503)
    expect((await problem(res)).code).toBe('ERR_HTTP_SERVICE_UNAVAILABLE')
  })

  it('answers 503 when a parser has not settled within the handler timeout, and runs no handler once it does', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const { late, logger } = lateLogger()
    const handler = vi.fn(() => 'ok')
    app = createWebApplication()
      .server(() => ({ handlerTimeout: 50 * Millisecond }))
      .logger(b => b.use(logger))
      .bodyParser('application/xml', () => {
        started.resolve()
        return held.promise.then(() => 'late')
      })
      .mount(new Router('/x').post('/').handler(handler))
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = post(app, '/x', '<a/>', { 'content-type': 'application/xml' })
    await started.promise
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending
    held.resolve()
    await late.promise
    vi.useRealTimers()

    expect(res.status).toBe(503)
    expect(handler).toHaveBeenCalledTimes(0)
  })

  // The request is expired but not yet answered, as in the validator test above: an onError hook holds it.
  it('runs no parser on a body that arrives after the handler timeout', async () => {
    const release = Promise.withResolvers<void>()
    const erring = Promise.withResolvers<void>()
    const errorHeld = Promise.withResolvers<void>()
    const { late, logger } = lateLogger()
    const parser = vi.fn(() => 'parsed')
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await release.promise
        controller.enqueue(new TextEncoder().encode('<a/>'))
        controller.close()
      },
    })
    app = createWebApplication()
      .server(() => ({ handlerTimeout: 50 * Millisecond }))
      .logger(b => b.use(logger))
      .bodyParser('application/xml', parser)
      .onError(async () => {
        erring.resolve()
        await errorHeld.promise
      })
      .mount(new Router('/x').post('/').handler(() => 'ok'))
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = streamed(app, '/x', body, { 'content-type': 'application/xml' })
    await vi.advanceTimersByTimeAsync(50)
    await erring.promise
    release.resolve()
    await late.promise
    errorHeld.resolve()
    const res = await pending
    vi.useRealTimers()

    expect(res.status).toBe(503)
    expect(parser).toHaveBeenCalledTimes(0)
  })

  it('keeps the body a parser settles with after the handler timeout off the request', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const erring = Promise.withResolvers<void>()
    const errorHeld = Promise.withResolvers<void>()
    const { late, logger } = lateLogger()
    const seen: unknown[] = []
    app = createWebApplication()
      .server(() => ({ handlerTimeout: 50 * Millisecond }))
      .logger(b => b.use(logger))
      .bodyParser('application/xml', () => {
        started.resolve()
        return held.promise.then(() => 'late')
      })
      .onError(async ctx => {
        erring.resolve()
        await errorHeld.promise
        seen.push(ctx.req.body())
      })
      .mount(new Router('/x').post('/').handler(() => 'ok'))
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = post(app, '/x', '<a/>', { 'content-type': 'application/xml' })
    await started.promise
    await vi.advanceTimersByTimeAsync(50)
    await erring.promise
    held.resolve()
    await late.promise
    errorHeld.resolve()
    const res = await pending
    vi.useRealTimers()

    expect(res.status).toBe(503)
    expect(seen).toEqual([undefined])
  })
})

// A Zod schema reports an issue for each field each item leaves out, so a list of empty objects costs far more to report
// than to send.
describe('an invalid body for a schema that reports every issue', () => {
  const fields = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, z.string()]))
  const list = z.array(z.object(fields))
  const contact = z.object({ name: z.string(), age: z.number(), active: z.boolean(), note: z.string().optional() })
  const padding = 'x'.repeat(5000)

  function route(body: StandardSchemaV1) {
    return new Router('/b')
      .post('/')
      .schema({ body })
      .handler(ctx => ctx.req.body())
  }

  // The place in the body each error names.
  async function pointersOf(res: Response): Promise<string[]> {
    expect(res.status).toBe(422)
    return ((await problem(res)).errors as { source: { pointer: string } }[]).map(error => error.source.pointer)
  }

  it('answers a large list of empty objects with its first error', async () => {
    const served = await serve(route(list))

    expect(await pointersOf(await json(served, '/b', Array(2000).fill({})))).toEqual(['/0/f0'])
  })

  it('counts the decoded bytes of a compressed body', async () => {
    app = createWebApplication().use(decompression()).mount(route(list))
    await app.bootstrap()
    const sent = gzipSync(JSON.stringify(Array(2000).fill({})))
    const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' }

    expect(sent.byteLength).toBeLessThan(1000)
    expect(await pointersOf(await post(app, '/b', sent, headers))).toEqual(['/0/f0'])
  })

  it('answers with the first error when a parser took the body as a stream, whose size is not known', async () => {
    app = createWebApplication()
      .bodyParser('application/x-list', async (_ctx, body) => new Response(body).json(), { body: 'stream' })
      .mount(route(list))
    await app.bootstrap()

    expect(await pointersOf(await post(app, '/b', '[{},{}]', { 'content-type': 'application/x-list' }))).toEqual([
      '/0/f0',
    ])
  })

  it('reports every error of a body a hook supplied where the client sent none', async () => {
    app = createWebApplication()
      .onBeforeValidation(() => ({ name: 1, age: 'x', active: 'x' }))
      .mount(route(contact))
    await app.bootstrap()

    const res = await app.fetch(new Request('http://localhost/b', { method: 'POST' }))

    expect(await pointersOf(res)).toEqual(['/name', '/age', '/active'])
  })

  it('hands the handler what the schema makes of a large valid body', async () => {
    const schema = z.object({ note: z.string().transform(text => text.length), page: z.number().default(1) })
    const served = await serve(route(schema))

    const res = await json(served, '/b', { note: padding, extra: true })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ note: 5000, page: 1 })
  })

  it('waits for an asynchronous rule on a large body', async () => {
    const schema = z.object({ name: z.string().refine(async name => name === 'free'), note: z.string() })
    const served = await serve(route(schema))

    expect((await json(served, '/b', { name: 'free', note: padding })).status).toBe(200)
    expect(await pointersOf(await json(served, '/b', { name: 'taken', note: padding }))).toEqual(['/name'])
  })

  it('leaves a schema of another library to report what it finds', async () => {
    const other: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ issues: [{ message: 'a' }, { message: 'b' }] }),
      },
    }
    const served = await serve(route(other))

    expect(await pointersOf(await json(served, '/b', { note: padding }))).toHaveLength(2)
  })

  it.each([
    [4096, ['/name', '/age', '/active']],
    [4097, ['/name']],
  ])('answers a body of %i bytes that breaks 3 fields with the errors %j', async (size, reported) => {
    const served = await serve(route(contact))
    const broken = { name: 1, age: 'x', active: 'x', note: '' }
    const body = JSON.stringify({ ...broken, note: 'x'.repeat(size - JSON.stringify(broken).length) })

    expect(body).toHaveLength(size)
    expect(await pointersOf(await post(served, '/b', body, { 'content-type': 'application/json' }))).toEqual(reported)
  })

  it('answers a large body with its first error when another of its fields has an asynchronous rule', async () => {
    const schema = z.object({ name: z.string().refine(async name => name === 'free'), items: list })
    const served = await serve(route(schema))

    const res = await json(served, '/b', { name: 'free', items: Array(2000).fill({}) })

    expect(await pointersOf(res)).toEqual(['/items/0/f0'])
  })

  it('reports every error of the query string sent with a large body', async () => {
    const querystring = z.object({ page: z.string(), size: z.string() })
    const router = new Router('/b')
      .post('/')
      .schema({ body: z.object({ note: z.string() }), querystring })
      .handler(() => 'ok')
    const served = await serve(router)

    const res = await json(served, '/b', { note: padding })

    expect(res.status).toBe(400)
    expect((await problem(res)).errors).toHaveLength(2)
  })

  it('hands the error handlers what a transform throws on a large body', async () => {
    const thrown = new Error('transform failed')
    const failures: unknown[] = []
    const schema = z.object({
      note: z.string().transform((): string => {
        throw thrown
      }),
    })
    app = createWebApplication()
      .onError((_ctx, err) => void failures.push(err))
      .mount(route(schema))
    await app.bootstrap()

    const res = await json(app, '/b', { note: padding })

    expect(res.status).toBe(500)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toBe(thrown)
  })
})

describe('a body that names no Content-Type', () => {
  /** A chunked POST to `/b` on a listening app, its head written by hand to a socket: `answered` resolves with the status code. */
  async function openPost(
    router: AnyRouter,
    headers: string,
    configure: (a: WebApplication<any, any, any, any>) => WebApplication<any, any, any, any> = a => a,
  ) {
    listening = configure(
      createWebApplication({ adapter: adapter() })
        .use(decompression())
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } })),
    ).mount(router)
    await listening.run()

    const socket = connect(Number(listening.address!.port), '127.0.0.1')
    await once(socket, 'connect')
    socket.setEncoding('utf8')
    socket.on('error', () => undefined)
    let answer = ''
    const statusLine = Promise.withResolvers<string>()
    socket.on('data', (chunk: string) => {
      answer += chunk
      if (answer.includes('\r\n')) {
        statusLine.resolve(answer.slice(0, answer.indexOf('\r\n')))
      }
    })
    // Not `once`, which rejects on an error: a body that reaches a connection the answer closed resets it, after the answer.
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    socket.write(`POST /b HTTP/1.1\r\nHost: x\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n${headers}\r\n`)
    return { socket, answered: statusLine.promise.then(line => line.split(' ')[1]), closed, answer: () => answer }
  }

  /** The status code and the body of the answer to a chunked POST whose chunks are `chunks`, written by hand to a socket. */
  async function answerTo(
    chunks: string | Buffer,
    headers = '',
    configure: (a: WebApplication<any, any, any, any>) => WebApplication<any, any, any, any> = a => a,
  ): Promise<{ status: string; body: string }> {
    const echo = new Router('/b').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))
    const post = await openPost(echo, headers, configure)
    post.socket.write(chunks)
    await post.closed
    const [head, body = ''] = post.answer().split('\r\n\r\n')
    return { status: head.split(' ')[1], body }
  }

  // Transfer-Encoding says the request has a body (RFC 9112 §6.3), whatever its chunks hold.
  it('answers 415 to a chunked body that names no Content-Type, even one that ends at once', async () => {
    const answer = await answerTo('0\r\n\r\n')

    expect(answer.status).toBe('415')
  })

  it('answers 415 to a chunked body that names no Content-Type', async () => {
    const answer = await answerTo('4\r\nabcd\r\n0\r\n\r\n')

    expect(answer.status).toBe('415')
  })

  it('hands a chunked body that names no Content-Type to "*", even one that ends at once', async () => {
    const parser = vi.fn((_ctx: IContext, _body: Uint8Array) => 'any')

    const answer = await answerTo('0\r\n\r\n', '', a => a.bodyParser('*', parser))

    expect(answer.status).toBe('200')
    expect(parser).toHaveBeenCalledTimes(1)
    expect(parser.mock.calls[0][1].byteLength).toBe(0)
  })

  // A coded body carries bytes whatever it decodes to: the check measures what was sent, not what it decodes to.
  it('answers 415 to a coded chunked body that names no Content-Type, though it decodes to nothing', async () => {
    const coded = gzipSync('')
    const answer = await answerTo(
      Buffer.concat([Buffer.from(`${coded.length.toString(16)}\r\n`), coded, Buffer.from('\r\n0\r\n\r\n')]),
      'Content-Encoding: gzip\r\n',
    )

    expect(answer.status).toBe('415')
  })
})

describe('onBeforeValidation', () => {
  it('validates the body a hook returns, and hands it to the handler', async () => {
    const router = new Router('/v')
      .post('/')
      .schema({ body: $t.Object({ name: $t.String() }) })
      .onBeforeValidation((_ctx, body) => (body as { data: unknown }).data)
      .handler(ctx => ctx.req.body())
    const served = await serve(router)

    const res = await json(served, '/v', { data: { name: 'Rex' } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: 'Rex' })
  })

  it('answers 422 when the body a hook returns fails the schema', async () => {
    const handler = vi.fn()
    const router = new Router('/v')
      .post('/')
      .schema({ body: $t.Object({ name: $t.String() }) })
      .onBeforeValidation(() => ({}))
      .handler(handler)
    const served = await serve(router)

    const res = await json(served, '/v', { name: 'Rex' })

    expect(res.status).toBe(422)
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it('keeps the body when a hook returns nothing', async () => {
    const router = new Router('/v')
      .post('/')
      .onBeforeValidation(() => undefined)
      .handler(ctx => ctx.req.body())
    const served = await serve(router)

    expect(await (await json(served, '/v', { a: 1 })).json()).toEqual({ a: 1 })
  })

  it.each([
    ['sync', () => ({ step: 1 })],
    ['async', async () => ({ step: 1 })],
  ])('hands each hook the body the one before it returned, a %s first hook', async (_name, first) => {
    const router = new Router('/v')
      .post('/')
      .onBeforeValidation(first)
      .onBeforeValidation((ctx, body) => ({ ...(body as object), same: ctx.req.body() === body }))
      .handler(ctx => ctx.req.body())
    const served = await serve(router)

    expect(await (await json(served, '/v', { a: 1 })).json()).toEqual({ step: 1, same: true })
  })

  it('takes null as a body', async () => {
    const router = new Router('/v')
      .post('/')
      .onBeforeValidation(() => null)
      .handler(ctx => ({ body: ctx.req.body() }))
    const served = await serve(router)

    expect(await (await json(served, '/v', { a: 1 })).json()).toEqual({ body: null })
  })

  it('keeps the body when a hook returns the context', async () => {
    const router = new Router('/v')
      .post('/')
      .onBeforeValidation(ctx => ctx.header('x-seen', '1'))
      .handler(ctx => ctx.req.body())
    const served = await serve(router)

    const res = await json(served, '/v', { a: 1 })

    expect(await res.json()).toEqual({ a: 1 })
    expect(res.headers.get('x-seen')).toBe('1')
  })

  it('hands a hook undefined for a request with no body', async () => {
    const seen: unknown[] = []
    const router = new Router('/v')
      .get('/')
      .onBeforeValidation((_ctx, body) => void seen.push(body))
      .handler(() => 'ok')
    const served = await serve(router)

    await served.fetch(new Request('http://localhost/v'))

    expect(seen).toEqual([undefined])
  })

  it('hands a hook the bytes of a route that reads its body raw', async () => {
    const seen: number[][] = []
    const router = new Router('/v')
      .post('/')
      .body('buffer')
      .onBeforeValidation((_ctx, body) => void seen.push(Array.from(body as Uint8Array)))
      .handler(() => 'ok')
    const served = await serve(router)

    await post(served, '/v', 'abc', { 'content-type': 'text/plain' })

    expect(seen).toEqual([[97, 98, 99]])
  })

  it('leaves a form multipart() left unread without a body, whatever a hook returns', async () => {
    const seen: unknown[] = []
    const router = new Router('/v')
      .use(multipart())
      .post('/')
      .onBeforeValidation((_ctx, body) => {
        seen.push(body)
        return {}
      })
      .handler(ctx => ({ unread: ctx.req.body() === undefined }))
    const served = await serve(router)
    const boundary = 'XyZ-boundary'

    const res = await post(served, '/v', encode([field('a', '1')], boundary), {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    })

    expect(await res.json()).toEqual({ unread: true })
    expect(seen).toEqual([undefined])
  })

  it('runs no later hook once a hook answered', async () => {
    const second = vi.fn()
    const router = new Router('/v')
      .post('/')
      .onBeforeValidation(ctx => void ctx.status(403).body('refused'))
      .onBeforeValidation(second)
      .handler(() => 'ok')
    const served = await serve(router)

    const res = await json(served, '/v', { a: 1 })

    expect(res.status).toBe(403)
    expect(second).toHaveBeenCalledTimes(0)
  })
})
