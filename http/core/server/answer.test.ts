import { createServer, type Server } from 'node:http'
import { PassThrough, Readable, Stream } from 'node:stream'
import { finished } from 'node:stream/promises'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { Second } from '@caffeinejs/std/duration'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { IContext } from '../../context.js'
import { Catch } from '../../decorators/index.js'
import { Attachment, ErrResponseBodyConsumed, NDJSON } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { type ActionResult, Responder } from '../../response.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrHTTPServiceUnavailable, ErrHTTPUnprocessableContent } from '../error/http.js'
import type { OnBeforeSerializationHook } from '../lifecycle/lifecycle.js'
import { type AnyRouter, Router } from '../routing/programmatic/programmatic.js'
import type { IRoute } from '../routing/route.js'
import type { SchemaCompiler } from '../validation/validation.js'
import { compileSerializers, ErrInvalidPayloadType, NO_SERIALIZER } from './answer.js'
import { Context } from './context.js'

const PLAIN = 'region,total\nnorth,12\n'.repeat(40)

const textGen = async function* () {
  yield 'a'
  yield 'b'
}

const routes = new Router('/a')
routes.get('/text').handler(() => 'hello')
routes.get('/object').handler(() => ({ a: 1 }))
routes.get('/to-json').handler(() => ({ toJSON: () => ({ shown: true }) }))
routes.get('/unserializable').handler(ctx => {
  try {
    ctx.body({ n: 1n })
    return { sent: ctx.sent, error: null }
  } catch (err) {
    return { sent: ctx.sent, error: (err as Error).name }
  }
})
routes.get('/number').handler(() => 3)
routes.get('/true').handler(() => true)
routes.get('/null').handler(() => null)
routes
  .get('/hal')
  .produces('application/hal+json')
  .handler(() => ({ a: 1 }))
routes
  .get('/object-as-csv')
  .produces('text/csv')
  .handler(() => ({ a: 1 }))
routes
  .get('/null-as-csv')
  .produces('text/csv')
  .handler(() => null)
routes.get('/bytes').handler(() => new Uint8Array([1, 2, 3]))
routes.get('/buffer').handler(() => new Uint8Array([1, 2, 3]).buffer)
routes.get('/blob').handler(() => new Blob(['abc'], { type: 'text/csv' }))
routes.get('/web-stream').handler(
  () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'))
        controller.enqueue(new TextEncoder().encode('b'))
        controller.close()
      },
    }),
)
routes.get('/node-stream').handler(() => Readable.from(['a', 'b']))
routes.get('/response').handler(
  () =>
    new Response('made', {
      status: 201,
      headers: { 'content-type': 'text/x-made', 'x-made': '1', connection: 'x-hop', 'x-hop': '1' },
    }),
)
routes.get('/upstream').handler(() => fetch(`${upstreamOrigin}/gzip`))
routes.get('/read-response').handler(async () => {
  const res = new Response('once')
  await res.text()
  return res
})
routes.get('/responder').handler(
  () =>
    new (class extends Responder {
      respond() {
        return { from: 'responder' }
      }
    })(),
)
// A Responder whose respond() returns another: a plain one, and one that could also be read as rows.
routes.get('/responder-nested').handler(
  () =>
    new (class extends Responder {
      respond() {
        return new (class extends Responder {
          respond() {
            return 'inner'
          }
        })()
      }
    })(),
)
routes.get('/responder-nested-rows').handler(
  () =>
    new (class extends Responder {
      respond() {
        return new (class extends Responder {
          respond() {
            return 'inner'
          }

          async *[Symbol.asyncIterator]() {
            yield 'row'
          }
        })()
      }
    })(),
)
routes.get('/stream-number').handler(
  () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue('ok')
        controller.enqueue(1)
        controller.close()
      },
    }),
)
routes.get('/body-then-value').handler(ctx => {
  ctx.body('from ctx')
  return 'from return'
})

// A response that lists only a text type: a text body takes no serializer, so none is asked for under JSON.
routes
  .get('/sse-only')
  .schema({ response: { 200: { content: { 'text/event-stream': { schema: $t.String() } } } } })
  .produces('text/event-stream')
  .handler(() =>
    (async function* () {
      yield 'data: a\n\n'
    })(),
  )

routes
  .get('/sse-only-empty')
  .schema({ response: { 200: { content: { 'text/event-stream': { schema: $t.String() } } } } })
  .produces('text/event-stream')
  .handler(async function* () {})

routes.get('/gen-text').handler(textGen)
routes.get('/gen-bytes').handler(async function* () {
  yield new Uint8Array([1, 2])
  yield new Uint8Array([3, 4])
})
routes.get('/gen-json').handler(async function* () {
  yield { n: 1 }
  yield { n: 2 }
})
routes.get('/gen-undefined').handler(async function* () {
  yield undefined
  yield { n: 1 }
})
routes.get('/gen-empty').handler(async function* () {})
routes.get('/sync-gen').handler(function* () {
  yield 'a'
  yield Promise.resolve('b')
})
routes.get('/iterable').handler(() => ({
  async *[Symbol.asyncIterator]() {
    yield 'a'
  },
}))
routes.get('/promised-gen').handler(async () => textGen())
routes.get('/array').handler(() => ['a', 'b'])
routes.get('/thenable-iterable').handler(() => ({
  then: (resolve: (v: unknown) => void) => resolve([1, 2]),
  async *[Symbol.asyncIterator]() {
    yield 'x'
  },
}))
routes
  .get('/gen-csv')
  .produces('text/csv')
  .handler(async function* () {
    yield 'a,b\n'
  })
routes
  .get('/gen-schema')
  .schema({ response: { 200: $t.Object({ n: $t.Number() }) } })
  .handler(async function* () {
    yield { n: 1, secret: 's' }
  })
// Not a generator: one with no `yield` trips `require-yield`.
routes.get('/gen-throws-first').handler(() => ({
  [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new ErrHTTPUnprocessableContent()) }),
}))
routes.get('/gen-blob').handler(async function* () {
  yield new Blob(['ab'])
  yield 'c'
})
routes.get('/gen-nested').handler(async function* () {
  yield { n: 0 }
  yield (async function* () {
    yield { n: 1 }
  })()
  yield { n: 2 }
})
routes.get('/gen-web-stream').handler(async function* () {
  yield new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('xy'))
      controller.close()
    },
  })
})
routes.get('/gen-node-stream').handler(async function* () {
  yield Readable.from([{ n: 1 }, { n: 2 }])
})
routes.get('/gen-shared').handler(async function* () {
  const bytes = new SharedArrayBuffer(2)
  new Uint8Array(bytes).set([1, 2])
  yield bytes
})
routes.get('/gen-response').handler(async function* () {
  yield new Response('x')
})
routes.get('/gen-function').handler(async function* () {
  yield () => 1
})
routes
  .get('/gen-object-as-csv')
  .produces('text/csv')
  .handler(async function* () {
    yield { n: 1 }
  })
routes.get('/gen-empty-then-object').handler(async function* () {
  yield ''
  yield { n: 1 }
})
routes.get('/gen-object-then-string').handler(async function* () {
  yield { n: 1 }
  yield 'x'
})
routes
  .get('/gen-ndjson-string')
  .produces('application/x-ndjson')
  .handler(async function* () {
    yield 'x'
  })
routes
  .get('/gen-ndjson-bytes')
  .produces('application/x-ndjson')
  .handler(async function* () {
    yield new TextEncoder().encode('{"n":1}\n')
  })
routes.get('/ctx-body-gen').handler(ctx => {
  ctx.body(textGen())
})
routes.get('/ctx-body-iterable').handler(ctx => {
  ctx.body({
    async *[Symbol.asyncIterator]() {
      yield 'a'
    },
  })
})
// The status is set inside the source, before its first chunk: every row is written with that status's schema.
routes
  .get('/gen-status-schema')
  .schema({ response: { 200: $t.Object({ first: $t.Number() }), 201: $t.Object({ second: $t.Number() }) } })
  .handler(async function* (ctx) {
    ctx.status(201)
    yield { first: 1, second: 2 }
    yield { first: 1, second: 2 }
  })

// Writing its first row sets the status: every row is still written with the one schema the first was.
routes
  .get('/gen-status-getter')
  .schema({ response: { 200: $t.Object({ first: $t.Number() }), 201: $t.Object({ second: $t.Number() }) } })
  .handler(async function* (ctx) {
    const row = {
      get first() {
        ctx.status(201)
        return 1
      },
      second: 2,
    }
    yield row
    yield row
  })
// A body of JSON lines that opens with bytes already encoded: the rows after them still go through the schema.
routes
  .get('/lines-bytes-first')
  .produces('application/x-ndjson')
  .schema({ response: { 200: $t.Object({ n: $t.Number() }) } })
  .handler(async function* () {
    yield new TextEncoder().encode('{"raw":1}\n')
    yield { n: 1, secret: 's' }
  })
// A stream of the old kind: `pipe` and `data` events, no async iterator.
routes.get('/gen-legacy-stream').handler(async function* () {
  const legacy = new Stream()
  setImmediate(() => {
    legacy.emit('data', 'x')
    legacy.emit('end')
  })
  yield legacy
})
routes.get('/array-async-iterable').handler(() =>
  Object.assign(['a', 'b'], {
    async *[Symbol.asyncIterator]() {
      yield 'x'
    },
  }),
)
routes.get('/responder-gen').handler(
  () =>
    new (class extends Responder {
      respond() {
        return textGen()
      }
    })(),
)

class ErrFeedFallback extends Error {}

@Catch(ErrFeedFallback)
class FeedFallback implements ErrorHandler<ErrFeedFallback> {
  handle() {
    return textGen()
  }
}

const caught = new Router('/caught').catchBy([FeedFallback])
caught.get('/gen').handler(() => {
  throw new ErrFeedFallback()
})

const logged = vi.fn()
const app = createWebApplication()
  .logger(b => b.use({ ...newNoopLogger(), error: logged }))
  .mount(routes, caught)

let upstream: Server
let upstreamOrigin: string

beforeAll(async () => {
  upstream = createServer((_req, res) => {
    const body = gzipSync(Buffer.from(PLAIN))
    res.writeHead(200, { 'content-type': 'text/csv', 'content-encoding': 'gzip', 'content-length': body.length })
    res.end(body)
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
  await app.bootstrap()
})

afterAll(async () => {
  await app.close()
  await new Promise(resolve => upstream.close(resolve))
})

async function get(path: string): Promise<Response> {
  return app.fetch(new Request(`http://localhost/a${path}`))
}

describe('answer shaping', () => {
  it('logs a refused stream chunk under a fixed message', async () => {
    logged.mockClear()

    const res = await get('/stream-number')

    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ code: 'ERR_INVALID_PAYLOAD_TYPE' }) }),
      'Cannot finish the response body: a chunk was refused',
    )
  })

  it('sends a generator of text for a route whose response lists only a text type with a schema', async () => {
    const res = await get('/sse-only')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('data: a\n\n')
  })

  it('answers an empty source on a route whose response lists only a text type with a schema as an empty 200', async () => {
    const res = await get('/sse-only-empty')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(await res.text()).toBe('')
  })

  it('sends a string as text/plain', async () => {
    const res = await get('/text')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('hello')
  })

  it.each([
    ['/object', '{"a":1}'],
    ['/number', '3'],
    ['/true', 'true'],
    ['/null', 'null'],
  ])('sends %s as JSON', async (path, body) => {
    const res = await get(path)

    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res.text()).toBe(body)
  })

  it("sends a plain object's toJSON form", async () => {
    const res = await get('/to-json')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"shown":true}')
  })

  // Serialized before ctx is marked answered: the handler can still answer once ctx.body throws.
  it('leaves ctx unanswered when a plain object cannot be serialized, so the handler can still answer', async () => {
    const res = await get('/unserializable')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ sent: false, error: 'TypeError' })
  })

  it('adds the charset to a JSON type the route named', async () => {
    expect((await get('/hal')).headers.get('content-type')).toBe('application/hal+json; charset=utf-8')
  })

  // How an object goes out as CSV is not guessed: the handler's bug, answered as a 500.
  it('refuses an object under a type that is not JSON', async () => {
    const res = await get('/object-as-csv')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
  })

  it('sends null under a type that is not JSON as an empty body', async () => {
    const res = await get('/null-as-csv')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  it.each(['/bytes', '/buffer'])('sends %s as octet-stream with its length', async path => {
    const res = await get(path)

    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-length')).toBe('3')
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3])
  })

  it('streams a Blob under its type and size', async () => {
    const res = await get('/blob')

    expect(res.headers.get('content-type')).toBe('text/csv')
    expect(res.headers.get('content-length')).toBe('3')
    expect(await res.text()).toBe('abc')
  })

  // A Response reads only bytes, and a Node stream of strings is what `Readable.from` makes.
  it.each(['/web-stream', '/node-stream'])('streams %s as bytes', async path => {
    const res = await get(path)

    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-length')).toBe(null)
    expect(await res.text()).toBe('ab')
  })

  it('takes a Response apart: status, headers and body, less the fields that describe its connection', async () => {
    const res = await get('/response')

    expect(res.status).toBe(201)
    expect(res.headers.get('content-type')).toBe('text/x-made')
    expect(res.headers.get('x-made')).toBe('1')
    expect(res.headers.get('x-hop')).toBe(null)
    expect(await res.text()).toBe('made')
  })

  // `fetch` decoded the body: its coding and its encoded length no longer describe it.
  it('drops content-encoding from a body fetch decoded', async () => {
    const res = await get('/upstream')

    expect(res.headers.get('content-encoding')).toBe(null)
    expect(await res.text()).toBe(PLAIN)
  })

  it.each([['/responder-nested'], ['/responder-nested-rows']])(
    'refuses the Responder a respond() returns, answering %s with a 500',
    async path => {
      logged.mockClear()

      const res = await get(path)

      expect(res.status).toBe(500)
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({
          err: expect.objectContaining({
            code: 'ERR_CONFIGURATION',
            message: expect.stringMatching(/^Cannot send a Responder as a body/),
          }),
        }),
        expect.any(String),
      )
    },
  )

  // The class is the package's, so an application can catch it by name.
  it('answers 500 for a Response whose body was read, failing with ErrResponseBodyConsumed', async () => {
    logged.mockClear()

    expect((await get('/read-response')).status).toBe(500)
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(ErrResponseBodyConsumed) }),
      expect.any(String),
    )
  })

  it('unwraps a Responder once and sends what it returned', async () => {
    expect(await (await get('/responder')).json()).toEqual({ from: 'responder' })
  })

  it('sends nothing more once the handler answered through ctx and returned a value', async () => {
    expect(await (await get('/body-then-value')).text()).toBe('from ctx')
  })
})

describe('compileSerializers', () => {
  // Each serializer writes the key it was compiled for, so a lookup names the schema it picked.
  const compiler: SchemaCompiler = {
    validator: () => {
      throw new Error('not used')
    },
    serializer:
      ({ context }) =>
      () =>
        context,
  }
  const route = (response: Record<string, unknown> | undefined) =>
    ({ schema: response === undefined ? undefined : { response } }) as unknown as IRoute<Context>

  it('picks the exact status, then its class in any case, then default', () => {
    const lookup = compileSerializers(
      route({ 201: $t.Object({}), '4XX': $t.Object({}), default: $t.Object({}) }),
      'GET /x',
      compiler,
    )

    expect(lookup(201)?.(null)).toBe('GET /x response 201')
    expect(lookup(404)?.(null)).toBe('GET /x response 4xx')
    expect(lookup(500)?.(null)).toBe('GET /x response default')
  })

  it('has no serializer for a status no key covers', () => {
    expect(compileSerializers(route({ 200: $t.Object({}) }), 'GET /x', compiler)(500)).toBe(undefined)
  })

  it('compiles nothing for a route without response schemas', () => {
    expect(compileSerializers(route(undefined), 'GET /x', compiler)).toBe(NO_SERIALIZER)
  })

  it("picks a response object's schema by the answer's type, ignoring parameters", () => {
    const lookup = compileSerializers(
      route({
        200: {
          content: {
            'application/json': { schema: $t.Object({}) },
            'application/vnd.v1+json': { schema: $t.Object({}) },
          },
        },
      }),
      'GET /x',
      compiler,
    )

    expect(lookup(200, 'application/vnd.v1+json; charset=utf-8')?.(null)).toBe(
      'GET /x response 200 application/vnd.v1+json',
    )
    expect(lookup(200)?.(null)).toBe('GET /x response 200 application/json')
  })

  it('falls back to */*', () => {
    const lookup = compileSerializers(
      route({ 200: { content: { '*/*': { schema: $t.Object({}) } } } }),
      'GET /x',
      compiler,
    )

    expect(lookup(200, 'application/hal+json')?.(null)).toBe('GET /x response 200 */*')
  })

  it('prefers a listed type without a schema to */*', () => {
    const lookup = compileSerializers(
      route({ 200: { content: { 'application/json': {}, '*/*': { schema: $t.Object({}) } } } }),
      'GET /x',
      compiler,
    )

    expect(lookup(200, 'application/json')).toBe(undefined)
  })

  it('fails closed on an unlisted type where a schema would be bypassed', () => {
    const lookup = compileSerializers(
      route({ '2XX': { content: { 'application/json': { schema: $t.Object({}) } } } }),
      'GET /x',
      compiler,
    )
    const answer = () => lookup(201, 'application/hal+json')

    expect(answer).toThrow(ErrInvalidPayloadType)
    expect(answer).toThrow(
      'Cannot send the 201 answer as "application/hal+json": the route\'s response for 2XX does not list it',
    )
  })

  it('writes an unlisted type with JSON.stringify where no schema is declared', () => {
    const lookup = compileSerializers(route({ 200: { content: { 'text/html': {} } } }), 'GET /x', compiler)

    expect(lookup(200, 'application/json')).toBe(undefined)
  })

  it('checks nothing for a response object without content', () => {
    expect(compileSerializers(route({ 304: { description: 'x' } }), 'GET /x', compiler)(304)).toBe(undefined)
    expect(
      compileSerializers(route({ 200: { description: 'x' }, '2xx': $t.Object({}) }), 'GET /x', compiler)(200),
    ).toBe(undefined)
  })

  it('hands an entry not shaped as a response object to the compiler', () => {
    const lookup = compileSerializers(route({ 200: { type: 'object' } }), 'GET /x', compiler)

    expect(lookup(200)?.(null)).toBe('GET /x response 200')
  })

  it('refuses a malformed response object at start-up', () => {
    const compile = () => compileSerializers(route({ 200: { description: 7 } }), 'GET /x', compiler)

    expect(compile).toThrow(ErrConfiguration)
    expect(compile).toThrow('Cannot compile "GET /x response 200": its description is not a string')
  })
})

// A fetch application of its own per route, closed once the test has read its answer.
async function answerOf(router: Router<any, any, any, any, any>): Promise<Response> {
  const served = createWebApplication().mount(router)
  await served.bootstrap()
  try {
    const res = await served.fetch(new Request('http://localhost/r'))
    return new Response(await res.text(), { status: res.status, headers: res.headers })
  } finally {
    await served.close()
  }
}

describe('onBeforeSerialization', () => {
  const secretive = (): object => ({ a: 1, secret: 'x' })
  const withoutSecret: OnBeforeSerializationHook = (_ctx, value) => {
    const { secret: _secret, ...rest } = value as { secret?: string }
    return rest
  }

  describe.each<[string, (hook: OnBeforeSerializationHook) => OnBeforeSerializationHook]>([
    ['a synchronous', hook => hook],
    [
      'an asynchronous',
      hook => async (ctx, value) => {
        await Promise.resolve()
        return hook(ctx, value)
      },
    ],
  ])('with %s hook', (_kind, as) => {
    it.each<[string, (ctx: IContext) => ActionResult, number]>([
      ['the handler returned', () => secretive(), 200],
      ['given to ctx.body', ctx => ctx.body(secretive()), 200],
      ['given to ctx.body under a status', ctx => ctx.status(201).body(secretive()), 201],
      ['given to ctx.badRequest', ctx => ctx.badRequest(secretive()), 400],
      ['given to ctx.notFound', ctx => ctx.notFound(secretive()), 404],
      ['given to ctx.unprocessableContent', ctx => ctx.unprocessableContent(secretive()), 422],
      ['given to ctx.internalServerError', ctx => ctx.internalServerError(secretive()), 500],
    ])('writes what the hook leaves of an object %s', async (_name, handler, status) => {
      const res = await answerOf(new Router('/r').get('/').onBeforeSerialization(as(withoutSecret)).handler(handler))

      expect(res.status).toBe(status)
      expect(await res.json()).toEqual({ a: 1 })
    })

    it.each<[string, OnBeforeSerializationHook]>([
      ['nothing', () => undefined],
      ['the context', ctx => ctx.header('x-seen', '1')],
    ])('keeps the value when the hook returns %s', async (_name, hook) => {
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .onBeforeSerialization(as(hook))
          .handler(() => ({ a: 1 })),
      )

      expect(await res.json()).toEqual({ a: 1 })
    })

    it('hands each hook the value the one before it left', async () => {
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .onBeforeSerialization(as(() => ({ step: 1 })))
          .onBeforeSerialization(as(() => undefined))
          .onBeforeSerialization(as((_ctx, value) => ({ ...(value as object), next: true })))
          .handler(() => ({ a: 1 })),
      )

      expect(await res.json()).toEqual({ step: 1, next: true })
    })

    it.each<[string, unknown, string]>([
      ['text', 'kept', '"kept"'],
      ['null', null, 'null'],
    ])('writes %s the hook returns as JSON', async (_name, left, written) => {
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .onBeforeSerialization(as(() => left))
          .handler(() => ({ a: 1 })),
      )

      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect(await res.text()).toBe(written)
    })

    it('writes under the status, the headers and the schema of the status the hook leaves', async () => {
      const seen: unknown[] = []
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .schema({ response: { 400: $t.Object({ a: $t.Number() }), 422: $t.Object({ b: $t.Number() }) } })
          .onBeforeSerialization(
            as(ctx => {
              seen.push(ctx.statusCode, ctx.getHeader('content-type'))
              ctx.status(422).header('x-h', '1')
            }),
          )
          .handler(ctx => ctx.badRequest({ a: 1, b: 2 })),
      )

      expect(seen).toEqual([400, 'application/json; charset=utf-8'])
      expect(res.status).toBe(422)
      expect(res.headers.get('x-h')).toBe('1')
      expect(await res.text()).toBe('{"b":2}')
    })

    it('writes with the schema of the media type the hook leaves', async () => {
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .schema({
            response: {
              200: {
                description: 'By version',
                content: {
                  'application/json': { schema: $t.Object({ a: $t.Number() }) },
                  'application/vnd.v1+json': { schema: $t.Object({ b: $t.Number() }) },
                },
              },
            },
          })
          .onBeforeSerialization(as(ctx => void ctx.header('content-type', 'application/vnd.v1+json')))
          .handler(() => ({ a: 1, b: 2 })),
      )

      expect(res.headers.get('content-type')).toBe('application/vnd.v1+json')
      expect(await res.text()).toBe('{"b":2}')
    })

    it('writes with the schema of application/json when the hook removes the media type', async () => {
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .schema({
            response: {
              200: {
                description: 'By version',
                content: {
                  'application/json': { schema: $t.Object({ a: $t.Number() }) },
                  'application/vnd.v1+json': { schema: $t.Object({ b: $t.Number() }) },
                },
              },
            },
          })
          .onBeforeSerialization(as(ctx => void ctx.removeHeader('content-type')))
          .handler(ctx => ctx.header('content-type', 'application/vnd.v1+json').body({ a: 1, b: 2 })),
      )

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('{"a":1}')
    })

    // A second answer would go out without the hooks.
    it('drops an answer the hook gives through the context, and runs the hooks after it', async () => {
      const second = vi.fn()
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .onBeforeSerialization(as(ctx => void ctx.body('hook')))
          .onBeforeSerialization(second)
          .handler(() => ({ a: 1 })),
      )

      expect(await res.json()).toEqual({ a: 1 })
      expect(second).toHaveBeenCalledTimes(1)
    })

    it("answers its failure with the error handlers, never the handler's own catch", async () => {
      let caught = false
      const res = await answerOf(
        new Router('/r')
          .get('/')
          .onBeforeSerialization(
            as(() => {
              throw new Error('boom')
            }),
          )
          .handler(ctx => {
            try {
              return ctx.body({ a: 1 })
            } catch {
              caught = true
              return 'caught'
            }
          }),
      )

      expect(res.status).toBe(500)
      expect(caught).toBe(false)
    })
  })

  class Rendered extends Responder {
    constructor(private readonly value: ActionResult) {
      super()
    }

    respond(): ActionResult {
      return this.value
    }
  }

  const object = { a: 1 }
  const array = [1]

  it.each<[string, (ctx: IContext) => ActionResult, unknown]>([
    ['the object', () => object, object],
    ['the object ctx.body was given, which', ctx => ctx.body(object), object],
    ['the array', () => array, array],
    ['the number', () => 3, 3],
    ['the boolean', () => true, true],
    ['the null', () => null, null],
    ['what respond() of the Responder', () => new Rendered(object), object],
  ])('hands a hook %s the handler answered with, once', async (_name, handler, expected) => {
    const seen: unknown[] = []

    await answerOf(
      new Router('/r')
        .get('/')
        .onBeforeSerialization((_ctx, value) => void seen.push(value))
        .handler(handler),
    )

    expect(seen.length).toBe(1)
    expect(seen[0]).toBe(expected)
  })

  it.each<[string, (ctx: IContext) => ActionResult, number]>([
    ['text', () => 'ok', 200],
    ['text under a JSON type', ctx => ctx.header('content-type', 'application/json').body('{}'), 200],
    ['bytes', () => new Uint8Array([104, 105]), 200],
    ['an ArrayBuffer', () => new Uint8Array([104, 105]).buffer, 200],
    ['a Blob', () => new Blob(['b']), 200],
    ['a stream', () => new ReadableStream<Uint8Array>({ start: controller => controller.close() }), 200],
    ['a Response', () => new Response('r'), 200],
    [
      'a generator',
      function* () {
        yield { a: 1 }
      },
      200,
    ],
    ['nothing', () => undefined, 200],
    ['ctx.body() with no value', ctx => ctx.status(202).body(), 202],
    ['a redirect', ctx => ctx.redirect('/x'), 302],
    ['an error helper with no value', ctx => ctx.badRequest(), 400],
    ['an object under a type that is not JSON', ctx => ctx.header('content-type', 'text/csv').body({ a: 1 }), 500],
  ])('runs no hook for %s', async (_name, handler, status) => {
    const hook = vi.fn()

    const res = await answerOf(new Router('/r').get('/').onBeforeSerialization(hook).handler(handler))

    expect(res.status).toBe(status)
    expect(hook).toHaveBeenCalledTimes(0)
  })

  // The call has returned by the time a hook runs, so the handler cannot catch the failure.
  it.each([
    ['a synchronous', () => undefined],
    ['an asynchronous', async () => undefined],
  ])('answers a value that cannot be written with the error handlers after %s hook', async (_name, hook) => {
    let caught = false
    const res = await answerOf(
      new Router('/r')
        .get('/')
        .onBeforeSerialization(hook)
        .handler(ctx => {
          try {
            return ctx.body({ n: 1n })
          } catch {
            caught = true
            return 'caught'
          }
        }),
    )

    expect(res.status).toBe(500)
    expect(caught).toBe(false)
  })

  it("writes the value a hook returns with the route's response schema", async () => {
    const res = await answerOf(
      new Router('/r')
        .get('/')
        .schema({ response: { 200: $t.Object({ a: $t.Number() }) } })
        .onBeforeSerialization(() => ({ a: 2, secret: 'x' }))
        .handler(() => ({ a: 1 })),
    )

    expect(await res.text()).toBe('{"a":2}')
  })
})

describe("writing an answer with the route's response schema", () => {
  async function statusAndText(router: Router<any, any, any, any, any>): Promise<{ status: number; text: string }> {
    const served = createWebApplication().mount(router)
    await served.bootstrap()
    try {
      const res = await served.fetch(new Request('http://localhost/r'))
      return { status: res.status, text: await res.text() }
    } finally {
      await served.close()
    }
  }

  it('sends declared members only, with codecs encoded', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 200: $t.Object({ ttl: $t.Duration() }) } })
      .handler(() => ({ ttl: 5000, secret: 'x' }))

    expect(await (await answerOf(router)).text()).toBe('{"ttl":"5s"}')
  })

  it('writes an answer of 201 with the schema of its class, 2xx', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { '2xx': $t.Object({ a: $t.Number() }) } })
      .handler(ctx => {
        ctx.status(201)
        return { a: 1, b: 2 }
      })
    const res = await answerOf(router)

    expect(res.status).toBe(201)
    expect(await res.text()).toBe('{"a":1}')
  })

  it("writes an ErrHTTP's body with the schema of its status", async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 422: $t.Object({ a: $t.Number() }) } })
      .handler(() => {
        throw new ErrHTTPUnprocessableContent('no', { body: { a: 1, extra: 2 } })
      })
    const res = await answerOf(router)

    expect(res.status).toBe(422)
    expect(await res.text()).toBe('{"a":1}')
  })

  it('writes an answer with the default schema when no status names one', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { default: $t.Object({ a: $t.Number() }) } })
      .handler(ctx => {
        ctx.status(500)
        return { a: 1, b: 2 }
      })
    expect(await (await answerOf(router)).text()).toBe('{"a":1}')
  })

  it('sends a string the handler returns as it is', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 200: $t.Object({ a: $t.Number() }) } })
      .handler(() => 'plain')
    expect(await (await answerOf(router)).text()).toBe('plain')
  })

  it('writes a JSON answer with the schema its type names', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({
        response: {
          200: {
            content: {
              'application/json': { schema: $t.Object({ a: $t.Number() }) },
              'application/vnd.v1+json': { schema: $t.Object({ b: $t.Number() }) },
            },
          },
        },
      })
      .handler(ctx => {
        ctx.header('content-type', 'application/vnd.v1+json')
        return { a: 1, b: 2 }
      })

    expect(await (await answerOf(router)).text()).toBe('{"b":2}')
  })

  it('answers 500 for a JSON answer that would bypass a schema', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 200: { content: { 'application/json': { schema: $t.Object({ a: $t.Number() }) } } } } })
      .handler(ctx => {
        ctx.header('content-type', 'application/hal+json')
        return { a: 1, b: 2 }
      })

    expect((await answerOf(router)).status).toBe(500)
  })

  it('writes an unlisted JSON answer whole where no schema is declared', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 200: { content: { 'text/html': {} } } } })
      .handler(() => ({ a: 1 }))
    const res = await answerOf(router)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"a":1}')
  })

  it("writes an ErrHTTP's body with its response object's schema", async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 422: { content: { 'application/json': { schema: $t.Object({ a: $t.Number() }) } } } } })
      .handler(() => {
        throw new ErrHTTPUnprocessableContent('no', { body: { a: 1, extra: 2 } })
      })
    const res = await answerOf(router)

    expect(res.status).toBe(422)
    expect(await res.text()).toBe('{"a":1}')
  })

  it('takes a JSON type in any case', async () => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { 200: $t.Object({ a: $t.Number() }) } })
      .handler(ctx => {
        ctx.header('content-type', 'Application/JSON')
        return { a: 1, b: 2 }
      })
    const res = await answerOf(router)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"a":1}')
  })

  it.each([204, 205, 304])('sends no body for %i', async status => {
    const router = new Router('/r')
      .get('/')
      .schema({ response: { [status]: { content: { 'application/json': { schema: $t.Object({}) } } } } })
      .handler(ctx => {
        ctx.status(status)
        return { a: 1 }
      })

    expect(await statusAndText(router)).toEqual({ status, text: '' })
  })
})

/** A Node stream dropped after an `onSend` hook was handed it as web bytes still lets go of its source. */
describe('a Node stream answer read as web bytes', () => {
  const sources: Readable[] = []
  const source = (): Readable => {
    const stream = new Readable({ read() {} })
    stream.push('first')
    sources.push(stream)
    return stream
  }

  const streams = new Router('/n')
  streams
    .get('/replaced')
    .onSend(async (_ctx, payload) => {
      await (payload as ReadableStream).cancel()
      return 'replaced'
    })
    .handler(() => source())
  streams
    .get('/head')
    .onSend(() => {})
    .handler(() => source())

  const served = createWebApplication()
    .logger(b => b.use(newNoopLogger()))
    .mount(streams)

  beforeAll(async () => {
    await served.bootstrap()
  })

  afterAll(async () => {
    await served.close()
  })

  it('destroys the stream when a hook cancels the body it answers in place of', async () => {
    sources.length = 0

    expect(await (await served.request('/n/replaced')).text()).toBe('replaced')
    expect(sources[0].destroyed).toBe(true)
  })

  it('destroys the stream when the server drops the body of a HEAD', async () => {
    sources.length = 0

    expect((await served.request('/n/head', { method: 'HEAD' })).status).toBe(200)
    // Settles once the stream is destroyed, at once when it already is.
    await finished(sources[0]).catch(() => undefined)
    expect(sources[0].destroyed).toBe(true)
  })
})

/** An `onSend` hook that leaves the web bytes of a Node stream alone leaves the stream for the application to pipe. */
// Its chunks are text, which the queue of bytes behind a web stream cannot measure: it threw where nothing caught it,
// and the process ended.
describe('a Node stream answer read with an encoding', () => {
  it('goes out whole when it is read as web bytes', async () => {
    const app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/encoded').get('/').handler(() => {
        const text = new PassThrough({ encoding: 'utf8' })
        text.write('caf')
        text.write('é, ')
        text.write('again')
        text.end()
        return text
      }),
    )
    await app.bootstrap()

    expect(await (await app.request('/encoded')).text()).toBe('café, again')

    await app.close()
  })
})

describe('a Node stream answer an onSend hook is handed', () => {
  const streams = new Router('/k')
  streams
    .get('/kept')
    .onSend(() => {})
    .handler(() => Readable.from(['a', 'b', 'c']))
  streams
    .get('/partly-read')
    .onSend(async (_ctx, payload) => {
      const reader = (payload as ReadableStream<Uint8Array>).getReader()
      await reader.read()
      reader.releaseLock()
    })
    .handler(() => Readable.from(['a', 'b', 'c']))

  const served = createWebApplication({ adapter: adapter() })
    .logger(b => b.use(newNoopLogger()))
    .mount(streams)

  beforeAll(async () => {
    await served.bootstrap()
  })

  afterAll(async () => {
    await served.close()
  })

  it('sends the whole stream when the hook left it alone', async () => {
    expect(await (await served.request('/k/kept')).text()).toBe('abc')
  })

  it('sends what the hook did not read when it read part of it', async () => {
    expect(await (await served.request('/k/partly-read')).text()).toBe('bc')
  })
})

/** A cursor that is its own iterator: open from the moment the handler holds it, whether or not it is read. */
interface SelfCursor extends AsyncIterableIterator<string> {
  reads: number
}

function selfCursor(released: PromiseWithResolvers<void>): SelfCursor {
  const cursor: SelfCursor = {
    reads: 0,
    [Symbol.asyncIterator]: () => cursor,
    next: () => {
      cursor.reads++
      return Promise.resolve({ done: false, value: 'row' })
    },
    return: () => {
      released.resolve()
      return Promise.resolve({ done: true, value: undefined })
    },
  }
  return cursor
}

/** A cursor whose `return()` fails the read it was waiting on, as a driver closing its socket does. */
interface ClosingCursor extends AsyncIterableIterator<string> {
  returns: number
}

function closingCursor(waiting: PromiseWithResolvers<void>): ClosingCursor {
  let reads = 0
  let fail: ((err: Error) => void) | undefined
  const cursor: ClosingCursor = {
    returns: 0,
    [Symbol.asyncIterator]: () => cursor,
    next: () => {
      reads++
      if (reads === 1) {
        return Promise.resolve({ done: false, value: 'first' })
      }

      waiting.resolve()
      return new Promise((_resolve, reject) => (fail = reject))
    },
    return: () => {
      cursor.returns++
      fail?.(new Error('The cursor was closed'))
      return Promise.resolve({ done: true, value: undefined })
    },
  }
  return cursor
}

describe('an iterable answer, sent chunk by chunk', () => {
  const OCTET = 'application/octet-stream'
  const TEXT = 'text/plain; charset=utf-8'
  const NDJSON = 'application/x-ndjson'

  // An application of the test's own, for a route that holds a latch or whose log the test reads.
  let served: WebApplication<any, any, any> | undefined

  afterEach(async () => {
    await served?.close()
    served = undefined
  })

  async function serve(router: AnyRouter) {
    const logged = vi.fn()
    const application = createWebApplication()
      .logger(b => b.use({ ...newNoopLogger(), error: logged }))
      .mount(router)
    await application.bootstrap()
    served = application

    return {
      logged,
      container: application.container,
      request: (path: string, init?: RequestInit) => application.fetch(new Request(`http://localhost${path}`, init)),
    }
  }

  it('sends an async generator of strings as text, without a length', async () => {
    const res = await get('/gen-text')

    expect(res.headers.get('content-type')).toBe(TEXT)
    expect(res.headers.get('content-length')).toBe(null)
    expect(await res.text()).toBe('ab')
  })

  it('sends the bytes an async generator yields as they are', async () => {
    const res = await get('/gen-bytes')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3, 4])
  })

  it('sends any other value as a line of JSON', async () => {
    const res = await get('/gen-json')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":1}\n{"n":2}\n')
  })

  it('sends undefined as nothing and lets the next chunk name the type', async () => {
    const res = await get('/gen-undefined')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":1}\n')
  })

  it('cuts a text body at a chunk that is not text or bytes', async () => {
    const router = new Router('/s')
    router.get('/gen-mixed').handler(async function* () {
      yield 'x'
      yield { n: 1 }
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/gen-mixed')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(TEXT)
    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          code: 'ERR_INVALID_PAYLOAD_TYPE',
          message: expect.stringContaining('under "text/plain; charset=utf-8"'),
        }),
      }),
      expect.any(String),
    )
  })

  it('answers a source that ends without a chunk as an empty octet-stream', async () => {
    const res = await get('/gen-empty')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('')
  })

  it('streams a sync generator, awaiting the promises it yields', async () => {
    const res = await get('/sync-gen')

    expect(res.headers.get('content-type')).toBe(TEXT)
    expect(await res.text()).toBe('ab')
  })

  it('streams any object with Symbol.asyncIterator', async () => {
    expect(await (await get('/iterable')).text()).toBe('a')
  })

  it('streams the generator a promise settles with', async () => {
    expect(await (await get('/promised-gen')).text()).toBe('ab')
  })

  it('keeps an array as JSON', async () => {
    const res = await get('/array')

    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res.text()).toBe('["a","b"]')
  })

  it('awaits a thenable that is also async-iterable and sends what it settles with', async () => {
    expect(await (await get('/thenable-iterable')).text()).toBe('[1,2]')
  })

  it('keeps the type the route declared and writes a chunk under it', async () => {
    const res = await get('/gen-csv')

    expect(res.headers.get('content-type')).toMatch(/^text\/csv/)
    expect(await res.text()).toBe('a,b\n')
  })

  it("writes each object chunk with the route's response schema", async () => {
    expect(await (await get('/gen-schema')).text()).toBe('{"n":1}\n')
  })

  it('answers a throw before the first chunk like any handler error', async () => {
    expect((await get('/gen-throws-first')).status).toBe(422)
  })

  it('answers a first chunk that has no JSON form as a 500 and releases the source', async () => {
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/gen-bigint').handler(async function* () {
      try {
        yield 10n
      } finally {
        released.resolve()
      }
    })
    const { request } = await serve(router)

    const res = await request('/s/gen-bigint')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    await released.promise
  })

  it('answers a first chunk that has no JSON form without waiting for the source to finish releasing', async () => {
    // Its `finally` waits on a pool that the test frees only once the error has been answered.
    const pool = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/gen-bigint-slow-release').handler(async function* () {
      try {
        yield 10n
      } finally {
        await pool.promise
      }
    })
    const { request } = await serve(router)

    try {
      const res = await request('/s/gen-bigint-slow-release')

      expect(res.status).toBe(500)
    } finally {
      pool.resolve()
    }
  })

  it('cuts the body and logs a later chunk that has no JSON form, releasing the source', async () => {
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/gen-bigint-later').handler(async function* () {
      try {
        yield 'a'
        yield 10n
      } finally {
        released.resolve()
      }
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/gen-bigint-later')

    expect(res.status).toBe(200)
    await expect(res.text()).rejects.toThrow()
    await released.promise
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ code: 'ERR_INVALID_PAYLOAD_TYPE' }) }),
      expect.any(String),
    )
  })

  it('cuts the body when the source throws after the first chunk', async () => {
    const router = new Router('/s')
    router.get('/gen-throws-later').handler(async function* () {
      yield 'a'
      throw new Error('upstream gone')
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/gen-throws-later')

    expect(res.status).toBe(200)
    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: 'upstream gone' }) }),
      'Cannot finish the response body: its source failed',
    )
  })

  it('cuts the body and releases the source when a sync generator yields a rejected promise', async () => {
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/sync-gen-rejects-later').handler(function* () {
      try {
        yield 'a'
        yield Promise.reject(new Error('x'))
      } finally {
        released.resolve()
      }
    })
    const { request } = await serve(router)

    const res = await request('/s/sync-gen-rejects-later')

    expect(res.status).toBe(200)
    await expect(res.text()).rejects.toThrow()
    await released.promise
  })

  it('answers a HEAD under the type its GET has, reading the first chunk and releasing the source', async () => {
    let started = false
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/gen-head').handler(async function* () {
      started = true
      try {
        yield 'a'
      } finally {
        released.resolve()
      }
    })
    const { request } = await serve(router)

    const res = await request('/s/gen-head', { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(TEXT)
    expect(await res.text()).toBe('')
    expect(started).toBe(true)
    await released.promise
  })

  it('releases the source of an answer with status 204', async () => {
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/gen-204').handler(ctx => {
      ctx.status(204)
      return (async function* () {
        try {
          yield 'a'
        } finally {
          released.resolve()
        }
      })()
    })
    const { request } = await serve(router)

    const res = await request('/s/gen-204')

    expect(res.status).toBe(204)
    await released.promise
  })

  it('releases the source when an onSend hook answers with a value in its place', async () => {
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router
      .get('/gen-replaced')
      .onSend(() => 'replaced')
      .handler(async function* () {
        try {
          yield 'a'
        } finally {
          released.resolve()
        }
      })
    const { request } = await serve(router)

    const res = await request('/s/gen-replaced')

    expect(await res.text()).toBe('replaced')
    await released.promise
  })

  it('sends a generator given to ctx.body under the declared type, or octet-stream', async () => {
    const res = await get('/ctx-body-gen')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('ab')
  })

  it('sends an async iterable given to ctx.body', async () => {
    const res = await get('/ctx-body-iterable')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('a')
  })

  it('streams the generator a Responder returns', async () => {
    const res = await get('/responder-gen')

    expect(res.headers.get('content-type')).toBe(TEXT)
    expect(await res.text()).toBe('ab')
  })

  it('streams the generator a catch handler returns', async () => {
    const res = await app.fetch(new Request('http://localhost/caught/gen'))

    expect(res.headers.get('content-type')).toBe(TEXT)
    expect(await res.text()).toBe('ab')
  })

  it('waits for the first chunk of a source given to ctx.body, and takes no content type from it', async () => {
    const reading = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/ctx-body-held').handler(ctx => {
      ctx.body(
        (async function* () {
          reading.resolve()
          await held.promise
          yield 'a'
        })(),
      )
    })
    const { request } = await serve(router)
    let answered = false

    const pending = Promise.resolve(request('/s/ctx-body-held')).finally(() => (answered = true))
    await reading.promise
    await new Promise(resolve => setImmediate(resolve))
    expect(answered).toBe(false)
    held.resolve()
    const res = await pending

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('a')
  })

  it('writes every row with the schema of the status the source set before its first chunk', async () => {
    const res = await get('/gen-status-schema')

    expect(res.status).toBe(201)
    expect(await res.text()).toBe('{"second":2}\n{"second":2}\n')
  })

  it('releases a cursor that is its own iterator after a HEAD read its first chunk', async () => {
    const released = Promise.withResolvers<void>()
    let cursor: SelfCursor | undefined
    const router = new Router('/s')
    router.get('/self-cursor-head').handler(() => (cursor = selfCursor(released)))
    const { request } = await serve(router)

    const res = await request('/s/self-cursor-head', { method: 'HEAD' })

    expect(res.status).toBe(200)
    await released.promise
    expect(cursor!.reads).toBe(1)
  })

  it('releases a cursor given to ctx.body when an onSend hook answers in its place, read to its first chunk', async () => {
    const released = Promise.withResolvers<void>()
    let cursor: SelfCursor | undefined
    const router = new Router('/s')
    router
      .get('/ctx-body-cursor-replaced')
      .onSend(() => 'replaced')
      .handler(ctx => {
        ctx.body((cursor = selfCursor(released)))
      })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-cursor-replaced')

    expect(await res.text()).toBe('replaced')
    await released.promise
    expect(cursor!.reads).toBe(1)
  })

  it('opens an iterable given to ctx.body once, though an onSend hook answers in its place', async () => {
    let opened = 0
    const router = new Router('/s')
    router
      .get('/ctx-body-iterable-replaced')
      .onSend(() => 'replaced')
      .handler(ctx => {
        ctx.body({
          [Symbol.asyncIterator]() {
            opened++
            return { next: () => Promise.resolve({ done: true, value: undefined }) }
          },
        })
      })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-iterable-replaced')

    expect(await res.text()).toBe('replaced')
    expect(opened).toBe(1)
  })

  // Nothing of it is sent, so nothing reads it: only the release tells the cursor that it is done with.
  it('releases a cursor given to ctx.body, unread, when the answer has no body', async () => {
    const released = Promise.withResolvers<void>()
    let cursor: SelfCursor | undefined
    const router = new Router('/s')
    router.get('/ctx-body-cursor-head').handler(ctx => {
      ctx.body((cursor = selfCursor(released)))
    })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-cursor-head', { method: 'HEAD' })

    expect(res.status).toBe(200)
    await released.promise
    expect(cursor!.reads).toBe(0)
  })

  it('never opens an iterable given to ctx.body when the answer has no body', async () => {
    const open = vi.fn()
    const left = Promise.withResolvers<void>()
    const router = new Router('/s')
    router
      .get('/ctx-body-iterable-head')
      .onResponse(() => left.resolve())
      .handler(ctx => {
        ctx.body({ [Symbol.asyncIterator]: open })
      })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-iterable-head', { method: 'HEAD' })
    await left.promise

    expect(res.status).toBe(200)
    expect(open).toHaveBeenCalledTimes(0)
  })

  it('closes a stream it waits on for the first chunk when the client leaves', async () => {
    const reading = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/idle-stream').handler(async function* () {
      const idle = new Readable({ objectMode: true, read: () => reading.resolve() })
      idle.on('close', () => closed.resolve())
      yield idle
    })
    const { request } = await serve(router)
    const client = new AbortController()

    const answered = Promise.resolve(request('/s/idle-stream', { signal: client.signal }))
    await reading.promise
    client.abort()

    await closed.promise
    await answered.catch(() => undefined)
  })

  it('releases the source once when the client cancels while a read is pending', async () => {
    const waiting = Promise.withResolvers<void>()
    let cursor: ClosingCursor | undefined
    const router = new Router('/s')
    router.get('/closing-cursor').handler(() => (cursor = closingCursor(waiting)))
    const { request, logged } = await serve(router)

    const res = await request('/s/closing-cursor')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
    await waiting.promise
    await reader.cancel()
    expect(cursor!.returns).toBe(1)

    // What must not follow has no event to latch on: one turn drains every reaction the failed read sets off, all of
    // them microtasks of this in-process request.
    await new Promise(resolve => setImmediate(resolve))

    expect(cursor!.returns).toBe(1)
    expect(logged).not.toHaveBeenCalled()
  })

  it('writes every row with one schema even when writing the first sets the status', async () => {
    const res = await get('/gen-status-getter')

    expect(await res.text()).toBe('{"first":1}\n{"first":1}\n')
  })

  it("writes the rows after a first chunk of bytes with the route's response schema", async () => {
    const res = await get('/lines-bytes-first')

    expect(await res.text()).toBe('{"raw":1}\n{"n":1}\n')
  })

  it('destroys a stream the source yields after the body was let go', async () => {
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const destroyed = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/late-stream').handler(async function* () {
      yield 'a'
      waiting.resolve()
      await held.promise
      yield new Readable({
        read() {},
        destroy(err, callback) {
          destroyed.resolve()
          callback(err)
        },
      })
    })
    const { request } = await serve(router)

    const res = await request('/s/late-stream')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
    await waiting.promise
    await reader.cancel()
    held.resolve()

    await destroyed.promise
  })

  it.each([
    [
      'web stream',
      (released: PromiseWithResolvers<void>) =>
        new ReadableStream({
          cancel() {
            released.resolve()
          },
        }),
    ],
    [
      'Response',
      (released: PromiseWithResolvers<void>) =>
        new Response(
          new ReadableStream({
            cancel() {
              released.resolve()
            },
          }),
        ),
    ],
    ['cursor that is its own iterator', (released: PromiseWithResolvers<void>) => selfCursor(released)],
  ])('lets go of a %s the source yields after the body was let go', async (_name, make) => {
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/late-chunk').handler(async function* () {
      yield 'a'
      waiting.resolve()
      await held.promise
      yield make(released)
    })
    const { request } = await serve(router)

    const res = await request('/s/late-chunk')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
    await waiting.promise
    await reader.cancel()
    held.resolve()

    await released.promise
  })

  it('splices a stream of the old kind, with no async iterator', async () => {
    const res = await get('/gen-legacy-stream')

    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('x')
  })

  it('keeps an array as JSON even when it is also async-iterable', async () => {
    const res = await get('/array-async-iterable')

    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res.text()).toBe('["a","b"]')
  })

  it('sends the bytes of a Blob and goes on with the chunks after it', async () => {
    const res = await get('/gen-blob')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('abc')
  })

  it('splices a nested async iterable in place, as its own chunks', async () => {
    const res = await get('/gen-nested')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":0}\n{"n":1}\n{"n":2}\n')
  })

  it('splices a web stream in place, as bytes', async () => {
    const res = await get('/gen-web-stream')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('xy')
  })

  it('splices a Node stream in place, as its own chunks', async () => {
    const res = await get('/gen-node-stream')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":1}\n{"n":2}\n')
  })

  it('sends the bytes of a SharedArrayBuffer', async () => {
    const res = await get('/gen-shared')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2])
  })

  it('refuses a Response as the first chunk, answering a 500', async () => {
    const res = await get('/gen-response')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
  })

  it('refuses a Response without a body as a chunk, answering a 500', async () => {
    const router = new Router('/s')
    router.get('/bodiless-response').handler(async function* () {
      yield new Response(null)
    })
    const { request } = await serve(router)

    expect((await request('/s/bodiless-response')).status).toBe(500)
  })

  it('cuts the body at a Response chunk and logs why', async () => {
    const router = new Router('/s')
    router.get('/gen-response-later').handler(async function* () {
      yield 'a'
      yield new Response('x')
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/gen-response-later')

    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ message: expect.stringContaining('Cannot send a Response as a chunk') }),
      }),
      expect.any(String),
    )
  })

  it('refuses a function as a chunk, answering a 500', async () => {
    expect((await get('/gen-function')).status).toBe(500)
  })

  it('releases every source spliced into the body when the client cancels', async () => {
    const inner = Promise.withResolvers<void>()
    const outer = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/nested-cancel').handler(async function* () {
      try {
        yield 'first'
        yield (async function* () {
          try {
            for (;;) {
              await new Promise(resolve => setImmediate(resolve))
              yield 'more'
            }
          } finally {
            inner.resolve()
          }
        })()
      } finally {
        outer.resolve()
      }
    })
    const { request } = await serve(router)

    const res = await request('/s/nested-cancel')
    const reader = res.body!.getReader()
    // The second chunk is the nested source's first: a stream pulls only what is read.
    await reader.read()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('more')
    await reader.cancel()

    await inner.promise
    await outer.promise
  })

  it("names the route's response schema when it fails to write a chunk", async () => {
    const router = new Router('/s')
    router
      .get('/gen-schema-fails')
      .schema({ response: { 200: $t.Object({ n: $t.Number() }) } })
      .handler(async function* () {
        yield { n: 1 }
        yield { n: Symbol('x') }
      })
    const { request, logged } = await serve(router)

    const res = await request('/s/gen-schema-fails')

    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ message: expect.stringContaining("the route's response schema") }),
      }),
      expect.any(String),
    )
  })

  it('refuses an object chunk under a type that is not JSON, answering a 500', async () => {
    expect((await get('/gen-object-as-csv')).status).toBe(500)
  })

  it('skips an empty first chunk, so the next one names the type', async () => {
    const res = await get('/gen-empty-then-object')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":1}\n')
  })

  it('writes a string in a body of JSON lines as a JSON string', async () => {
    const res = await get('/gen-object-then-string')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":1}\n"x"\n')
  })

  it('writes a string under a declared JSON lines type as a JSON string', async () => {
    const res = await get('/gen-ndjson-string')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('"x"\n')
  })

  it('sends bytes as they are in a body of JSON lines', async () => {
    expect(await (await get('/gen-ndjson-bytes')).text()).toBe('{"n":1}\n')
  })

  it('sends rows given to ctx.body without a declared type as JSON lines under octet-stream', async () => {
    const router = new Router('/s')
    router.get('/ctx-body-rows').handler(ctx => {
      ctx.body(
        (async function* () {
          yield { n: 1 }
        })(),
      )
    })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-rows')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('{"n":1}\n')
  })

  it('sends rows given to ctx.body as JSON lines under a JSON lines type the route declared', async () => {
    const router = new Router('/s')
    router
      .get('/ctx-body-declared-rows')
      .produces('application/x-ndjson')
      .handler(ctx => {
        ctx.body(
          (async function* () {
            yield 'a'
            yield { n: 1 }
          })(),
        )
      })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-declared-rows')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('"a"\n{"n":1}\n')
  })

  it('never calls destroy() on a row yielded after the body was let go', async () => {
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    let destroyed = false
    const router = new Router('/s')
    router.get('/late-row').handler(async function* () {
      try {
        yield 'a'
        waiting.resolve()
        await held.promise
        yield {
          id: 2,
          destroy: () => {
            destroyed = true
          },
        }
      } finally {
        done.resolve()
      }
    })
    const { request } = await serve(router)

    const res = await request('/s/late-row')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
    await waiting.promise
    await reader.cancel()
    held.resolve()
    await done.promise
    await new Promise(resolve => setImmediate(resolve))

    expect(destroyed).toBe(false)
  })

  it('unlocks a web stream nested in an iterable answer once it is read to its end', async () => {
    const stream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue('a')
        controller.close()
      },
    })
    const router = new Router('/s')
    router.get('/unlock-read').handler(async function* () {
      yield stream
    })
    const { request } = await serve(router)

    const res = await request('/s/unlock-read')

    expect(await res.text()).toBe('a')
    expect(stream.locked).toBe(false)
  })

  it('unlocks a nested web stream when the client cancels after its first chunk', async () => {
    const cancelled = Promise.withResolvers<void>()
    const stream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue('a')
      },
      cancel() {
        cancelled.resolve()
      },
    })
    const router = new Router('/s')
    router.get('/unlock-cancel').handler(async function* () {
      yield stream
    })
    const { request } = await serve(router)

    const res = await request('/s/unlock-cancel')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
    await reader.cancel()
    await cancelled.promise

    await vi.waitFor(() => expect(stream.locked).toBe(false))
  })

  it.each(['resolves', 'rejects'] as const)(
    'keeps a nested web stream locked until its own cancel %s',
    async settle => {
      const cancelling = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const stream = new ReadableStream<string>({
        start(controller) {
          controller.enqueue('a')
        },
        cancel() {
          cancelling.resolve()
          return held.promise
        },
      })
      const router = new Router('/s')
      router.get('/unlock-held').handler(async function* () {
        yield stream
      })
      const { request } = await serve(router)

      const res = await request('/s/unlock-held')
      const reader = res.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
      await reader.cancel()
      await cancelling.promise
      // Lets every callback the cancel queued run.
      await new Promise(resolve => setImmediate(resolve))

      expect(stream.locked).toBe(true)
      if (settle === 'resolves') {
        held.resolve()
      } else {
        held.reject(new Error('cancel failed'))
      }
      await vi.waitFor(() => expect(stream.locked).toBe(false))
    },
  )

  it('cancels a nested web stream that is waiting for data when the client cancels', async () => {
    const pulled = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/idle-web').handler(async function* () {
      yield 'first'
      yield new ReadableStream(
        {
          pull() {
            pulled.resolve()
            return new Promise(() => {})
          },
          cancel() {
            cancelled.resolve()
          },
        },
        { highWaterMark: 0 },
      )
    })
    const { request } = await serve(router)

    const res = await request('/s/idle-web')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
    // The nested stream opens on the next read, which stays pending: nothing is in the stream to answer it.
    const pending = reader.read().catch(() => undefined)
    await pulled.promise
    await reader.cancel()
    await pending

    await cancelled.promise
  })

  it('destroys a nested Node stream that is waiting for data when the client cancels', async () => {
    const pulled = Promise.withResolvers<void>()
    const destroyed = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/idle-node').handler(async function* () {
      yield 'first'
      yield new Readable({
        read() {
          pulled.resolve()
        },
        destroy(err, callback) {
          destroyed.resolve()
          callback(err)
        },
      })
    })
    const { request } = await serve(router)

    const res = await request('/s/idle-node')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
    const pending = reader.read().catch(() => undefined)
    await pulled.promise
    await reader.cancel()
    await pending

    await destroyed.promise
  })

  it('releases a stream of the old kind after a HEAD read its first chunk', async () => {
    const destroyed = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/legacy-head').handler(async function* () {
      const legacy = Object.assign(new Stream(), { destroy: () => destroyed.resolve() })
      setImmediate(() => legacy.emit('data', 'x'))
      yield legacy
    })
    const { request } = await serve(router)

    await request('/s/legacy-head', { method: 'HEAD' })

    await destroyed.promise
  })

  it("runs the iterator's finally of a stream subclass after a HEAD read its first chunk", async () => {
    const done = Promise.withResolvers<void>()
    class Rows extends Readable {
      override async *[Symbol.asyncIterator](): AsyncGenerator<string, undefined> {
        try {
          yield 'a'
          yield 'b'
        } finally {
          done.resolve()
        }
      }
    }
    const router = new Router('/s')
    router.get('/rows-head').handler(async function* () {
      yield new Rows({ read() {} })
    })
    const { request } = await serve(router)

    await request('/s/rows-head', { method: 'HEAD' })

    await done.promise
  })

  it('releases the sources outside a nested stream whose destroy() throws', async () => {
    const pulled = Promise.withResolvers<void>()
    const outer = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/destroy-throws').handler(async function* () {
      try {
        yield 'first'
        yield Object.assign(
          new Readable({
            read() {
              pulled.resolve()
            },
          }),
          {
            destroy(): never {
              throw new Error('cannot destroy')
            },
          },
        )
      } finally {
        outer.resolve()
      }
    })
    const { request } = await serve(router)

    const res = await request('/s/destroy-throws')
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
    const pending = reader.read().catch(() => undefined)
    await pulled.promise
    await reader.cancel()
    await pending

    await outer.promise
  })

  it("keeps a row getter's error out of the log", async () => {
    const router = new Router('/s')
    router.get('/row-getter').handler(async function* () {
      yield { n: 1 }
      yield {
        get n(): number {
          throw new Error('row-value-marker')
        },
      }
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/row-getter')

    await expect(res.text()).rejects.toThrow()
    const messages = logged.mock.calls.map(([fields]) => (fields as { err?: Error }).err?.message ?? '')
    expect(messages.some(message => message.includes('JSON.stringify cannot write it'))).toBe(true)
    expect(messages.some(message => message.includes('row-value-marker'))).toBe(false)
  })

  it('answers a returned source whose iterator cannot open as an error, releasing it', async () => {
    const returned = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/returned-no-open').handler(() => ({
      next: () => Promise.resolve({ done: false, value: 'x' }),
      return: () => {
        returned.resolve()
        return Promise.resolve({ done: true, value: undefined })
      },
      [Symbol.asyncIterator]() {
        throw new Error('closed')
      },
    }))
    const { request } = await serve(router)

    const res = await request('/s/returned-no-open')

    expect(res.status).toBe(500)
    await returned.promise
  })

  it('answers a returned iterable whose iterator cannot open as a 500', async () => {
    const router = new Router('/s')
    router.get('/returned-plain-no-open').handler(() => ({
      [Symbol.asyncIterator]() {
        throw new Error('closed')
      },
    }))
    const { request } = await serve(router)

    expect((await request('/s/returned-plain-no-open')).status).toBe(500)
  })

  it('releases a source given to ctx.body whose iterator cannot open', async () => {
    const returned = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/ctx-body-no-open').handler(ctx => {
      ctx.body({
        next: () => Promise.resolve({ done: false, value: 'x' }),
        return: () => {
          returned.resolve()
          return Promise.resolve({ done: true, value: undefined })
        },
        [Symbol.asyncIterator]() {
          throw new Error('closed')
        },
      })
    })
    const { request } = await serve(router)

    const res = await request('/s/ctx-body-no-open')

    expect(res.status).toBe(500)
    await returned.promise
  })

  it('sends the bytes of a foreign ArrayBuffer whatever its tag', async () => {
    const router = new Router('/s')
    router.get('/tagged-buffer').handler(async function* () {
      yield runInNewContext(
        'const b = new Uint8Array([65]).buffer; Object.defineProperty(b, Symbol.toStringTag, { value: "Other" }); b',
      ) as ArrayBuffer
    })
    const { request } = await serve(router)

    const res = await request('/s/tagged-buffer')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('A')
  })

  it('writes a row tagged ArrayBuffer as a line of JSON', async () => {
    const router = new Router('/s')
    router.get('/tagged-row').handler(async function* () {
      yield { [Symbol.toStringTag]: 'ArrayBuffer', n: 1 }
    })
    const { request } = await serve(router)

    const res = await request('/s/tagged-row')

    expect(res.headers.get('content-type')).toBe(NDJSON)
    expect(await res.text()).toBe('{"n":1}\n')
  })

  it('refuses a function in a body of JSON lines even under a response schema', async () => {
    const router = new Router('/s')
    router
      .get('/fn-schema')
      .schema({ response: { 200: $t.Object({}) } })
      .handler(async function* () {
        yield () => 1
      })
    const { request } = await serve(router)

    expect((await request('/s/fn-schema')).status).toBe(500)
  })

  it('refuses a function with toJSON', async () => {
    const router = new Router('/s')
    router.get('/fn-to-json').handler(async function* () {
      yield Object.assign(() => 1, { toJSON: () => 'x' })
    })
    const { request } = await serve(router)

    expect((await request('/s/fn-to-json')).status).toBe(500)
  })

  it('refuses a row whose toJSON gives no JSON form, answering a 500', async () => {
    const router = new Router('/s')
    router.get('/to-json-undefined').handler(async function* () {
      yield { toJSON: () => undefined }
    })
    const { request } = await serve(router)

    expect((await request('/s/to-json-undefined')).status).toBe(500)
  })

  it("keeps the row's values out of the log when the response schema refuses it", async () => {
    const router = new Router('/s')
    router
      .get('/schema-secret')
      .schema({ response: { 200: $t.Object({ n: $t.Number() }) } })
      .handler(async function* () {
        yield { n: 1 }
        yield { n: 's3cret-value' }
      })
    const { request, logged } = await serve(router)

    const res = await request('/s/schema-secret')

    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledTimes(1)
    const message = (logged.mock.calls[0]![0] as { err: Error }).err.message
    expect(message).toContain("the route's response schema")
    expect(message).not.toContain('s3cret-value')
  })

  it('logs a source given to ctx.body that cannot open', async () => {
    const router = new Router('/s')
    router.get('/ctx-body-closed').handler(ctx => {
      ctx.body({
        [Symbol.asyncIterator]() {
          throw new Error('closed')
        },
      })
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/ctx-body-closed')

    expect(res.status).toBe(500)
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: 'closed' }) }),
      'Cannot finish the response body: its source failed',
    )
  })

  it('cancels the body of a Response it refuses as a chunk', async () => {
    const cancelled = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/refused-response').handler(async function* () {
      yield new Response(
        new ReadableStream({
          cancel() {
            cancelled.resolve()
          },
        }),
      )
    })
    const { request } = await serve(router)

    expect((await request('/s/refused-response')).status).toBe(500)

    await cancelled.promise
  })

  it('answers a 500 for a Response chunk whose body fails to cancel', async () => {
    const cancelled = Promise.withResolvers<void>()
    const router = new Router('/s')
    router.get('/refused-response-cancel-fails').handler(async function* () {
      yield new Response(
        new ReadableStream({
          cancel() {
            cancelled.resolve()
            throw new Error('cancel failed')
          },
        }),
      )
    })
    const { request } = await serve(router)

    expect((await request('/s/refused-response-cancel-fails')).status).toBe(500)

    await cancelled.promise
  })

  // A stream from a userland stream library pipes as Node's do, but is no `Readable` of this Node: a platform that pipes
  // no Node stream, as this one, reads it through its async iterator, its text chunks encoded as UTF-8.
  it('sends the chunks of a Node-style stream that is not a Readable of this Node, read through its iterator', async () => {
    const router = new Router('/s')
    router.get('/userland').handler(() => ({
      pipe: () => {
        throw new Error('read through its iterator, never piped')
      },
      async *[Symbol.asyncIterator]() {
        yield 'a'
        yield new TextEncoder().encode('é')
      },
    }))
    const { request } = await serve(router)

    const res = await request('/s/userland')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('aé')
  })

  it('sends the bytes of an ArrayBuffer from another realm', async () => {
    const router = new Router('/s')
    router.get('/foreign-buffer').handler(async function* () {
      yield runInNewContext('new Uint8Array([65]).buffer') as ArrayBuffer
    })
    const { request } = await serve(router)

    const res = await request('/s/foreign-buffer')

    expect(res.headers.get('content-type')).toBe(OCTET)
    expect(await res.text()).toBe('A')
  })

  it('names the type actually sent when it cuts a text body given to ctx.body', async () => {
    const router = new Router('/s')
    router.get('/ctx-body-mixed').handler(ctx => {
      ctx.body(
        (async function* () {
          yield 'x'
          yield { n: 1 }
        })(),
      )
    })
    const { request, logged } = await serve(router)

    const res = await request('/s/ctx-body-mixed')

    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: expect.stringMatching(
            /under "application\/octet-stream"[\s\S]*Return NDJSON\(rows\) from the handler to send the rows as JSON lines/,
          ),
        }),
      }),
      'Cannot finish the response body: a chunk was refused',
    )
  })

  it('names the type it started with when it cuts a text body whose type a hook removed', async () => {
    const router = new Router('/s')
    router
      .get('/untyped-text')
      .onSend(ctx => {
        ctx.removeHeader('content-type')
      })
      .handler(async function* () {
        yield 'x'
        yield { n: 1 }
      })
    const { request, logged } = await serve(router)

    const res = await request('/s/untyped-text')

    await expect(res.text()).rejects.toThrow()
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ message: expect.stringMatching(/under "text\/plain; charset=utf-8"/) }),
      }),
      'Cannot finish the response body: a chunk was refused',
    )
  })

  async function readSlowly(res: Response): Promise<string> {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      await new Promise(resolve => setImmediate(resolve))
      const step = await reader.read()
      if (step.done) {
        return text
      }

      text += decoder.decode(step.value, { stream: true })
    }
  }

  it('keeps the request scope for a returned source read slowly', async () => {
    const router = new Router('/s')
    let app: Awaited<ReturnType<typeof serve>> | undefined
    router.get('/scope-returned').handler(async function* (ctx) {
      for (let i = 0; i < 3; i++) {
        yield String(app!.container.get(IContext) === (ctx as unknown))
      }
    })
    app = await serve(router)

    const res = await app.request('/s/scope-returned')

    expect(await readSlowly(res)).toBe('truetruetrue')
  })

  it('keeps the request scope for a source given to ctx.body read slowly', async () => {
    const router = new Router('/s')
    let app: Awaited<ReturnType<typeof serve>> | undefined
    router.get('/scope-body').handler(ctx => {
      ctx.body(
        (async function* () {
          for (let i = 0; i < 3; i++) {
            yield String(app!.container.get(IContext) === (ctx as unknown))
          }
        })(),
      )
    })
    app = await serve(router)

    const res = await app.request('/s/scope-body')

    expect(await readSlowly(res)).toBe('truetruetrue')
  })
})

// After every other describe: `answer shaping` makes the file's first global fetch, and fake timers come after it.
describe('an iterable answer whose first chunk comes after the route timed out', () => {
  let served: WebApplication<any, any, any> | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await served?.close()
    served = undefined
  })

  it('answers the 503 and releases the source once its first chunk arrives', async () => {
    const firstHeld = Promise.withResolvers<void>()
    const errorHeld = Promise.withResolvers<void>()
    const timedOut = Promise.withResolvers<void>()
    const late = new Router('/t')
    late
      .get('/late')
      .timeout(1 * Second)
      .onError(async () => {
        await errorHeld.promise
      })
      .handler(async function* () {
        try {
          await firstHeld.promise
          yield 'late'
        } finally {
          timedOut.resolve()
        }
      })
    const application = createWebApplication()
      .logger(b => b.use(newNoopLogger()))
      .mount(late)
    await application.bootstrap()
    served = application
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = application.fetch(new Request('http://localhost/t/late'))
    await vi.advanceTimersByTimeAsync(1 * Second)
    firstHeld.resolve()
    await timedOut.promise
    errorHeld.resolve()

    expect((await pending).status).toBe(503)
  })

  // Nobody reads an answer that came too late, so what is behind it, a file or an upstream, is let go at once.
  it.each<[string, (released: () => void) => unknown]>([
    ['a web stream', released => new ReadableStream({ cancel: released })],
    [
      'a Node stream',
      released =>
        new Readable({
          read: () => undefined,
          destroy(err, done) {
            released()
            done(err)
          },
        }),
    ],
    ['a Response', released => new Response(new ReadableStream({ cancel: released }))],
  ])('releases %s the handler returns once the 503 has gone out', async (_, body) => {
    const held = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const late = new Router('/t')
    late
      .get('/body')
      .timeout(1 * Second)
      .handler(async () => {
        await held.promise
        return body(released.resolve) as object
      })
    const application = createWebApplication()
      .logger(b => b.use(newNoopLogger()))
      .mount(late)
    await application.bootstrap()
    served = application
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = Promise.resolve(application.fetch(new Request('http://localhost/t/body')))
    await vi.advanceTimersByTimeAsync(1 * Second)
    expect((await pending).status).toBe(503)
    held.resolve()

    await released.promise
  })

  it('sends the rows a catch handler answers the timeout with', async () => {
    const never = Promise.withResolvers<void>()

    @Catch(ErrHTTPServiceUnavailable)
    class TimeoutRows implements ErrorHandler<ErrHTTPServiceUnavailable> {
      handle() {
        return (async function* () {
          yield 'late rows'
        })()
      }
    }

    const late = new Router('/t').catchBy([TimeoutRows])
    late
      .get('/rows')
      .timeout(1 * Second)
      .handler(async () => {
        await never.promise
        return 'never'
      })
    const application = createWebApplication()
      .logger(b => b.use(newNoopLogger()))
      .mount(late)
    await application.bootstrap()
    served = application
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = Promise.resolve(application.fetch(new Request('http://localhost/t/rows')))
    await vi.advanceTimersByTimeAsync(1 * Second)

    expect(await (await pending).text()).toBe('late rows')
    never.resolve()
  })

  it('releases unread a source a catch handler answers the timeout with after the client left', async () => {
    const never = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    // Its own iterator, so a release reaches it before anything reads it; a read would wait forever.
    const idle: AsyncIterableIterator<unknown> = {
      [Symbol.asyncIterator]: () => idle,
      next: () => new Promise<IteratorResult<unknown>>(() => undefined),
      return: () => {
        released.resolve()
        return Promise.resolve({ done: true, value: undefined })
      },
    }

    @Catch(ErrHTTPServiceUnavailable)
    class TimeoutSource implements ErrorHandler<ErrHTTPServiceUnavailable> {
      async handle() {
        started.resolve()
        await held.promise
        return idle
      }
    }

    const late = new Router('/t').catchBy([TimeoutSource])
    late
      .get('/idle')
      .timeout(1 * Second)
      .handler(async () => {
        await never.promise
        return 'never'
      })
    const application = createWebApplication()
      .logger(b => b.use(newNoopLogger()))
      .mount(late)
    await application.bootstrap()
    served = application
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const client = new AbortController()

    const pending = Promise.resolve(
      application.fetch(new Request('http://localhost/t/idle', { signal: client.signal })),
    )
    await vi.advanceTimersByTimeAsync(1 * Second)
    await started.promise
    client.abort()
    held.resolve()

    await released.promise
    never.resolve()
    await pending.catch(() => undefined)
  })
})

describe('an iterable answer over a socket', () => {
  let served: WebApplication<any, any, any> | undefined

  afterEach(async () => {
    await served?.close()
    served = undefined
  })

  async function listen(router: AnyRouter): Promise<string> {
    const application = createWebApplication({ adapter: adapter() })
      .logger(b => b.use(newNoopLogger()))
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .mount(router)
    await application.run()
    served = application

    return application.address!.origin
  }

  it('the first chunk reaches the client before the generator goes on', async () => {
    const held = Promise.withResolvers<void>()
    const live = new Router('/live')
    live.get('/held').handler(async function* () {
      yield 'first'
      await held.promise
      yield 'second'
    })
    const origin = await listen(live)

    const res = await fetch(`${origin}/live/held`)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()

    // The second chunk does not exist yet: this read can only complete if the first was sent on its own.
    const first = await reader.read()
    expect(decoder.decode(first.value)).toBe('first')

    held.resolve()

    let rest = ''
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      rest += decoder.decode(chunk.value, { stream: true })
    }
    expect(rest).toBe('second')
  })

  it('a client that leaves stops the generator', async () => {
    const closed = Promise.withResolvers<void>()
    const live = new Router('/live')
    live.get('/endless').handler(async function* () {
      try {
        yield 'first'
        for (;;) {
          // Each row is one turn of the event loop, as a cursor's is: the client and the server share it.
          await new Promise(resolve => setImmediate(resolve))
          yield 'more'
        }
      } finally {
        closed.resolve()
      }
    })
    const origin = await listen(live)

    const controller = new AbortController()
    const res = await fetch(`${origin}/live/endless`, { signal: controller.signal })
    const reader = res.body!.getReader()

    await reader.read()
    controller.abort()
    await reader.read().catch(() => undefined)

    // The loop never ends by itself: only the cancel's `return()` runs the `finally`.
    await closed.promise
  })
})

// The promise of a cancel belongs to the reader the engine holds: the application cannot see it fail.
describe('a returned web stream whose cancel fails', () => {
  const failure = new Error('the cursor would not close')
  let served: WebApplication<any, any, any> | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await served?.close()
    served = undefined
  })

  async function serve(router: AnyRouter, error: (...args: any[]) => void) {
    const application = createWebApplication()
      .logger(b => b.use({ ...newNoopLogger(), error }))
      .mount(router)
    await application.bootstrap()
    served = application
    return (path: string, init?: RequestInit) => application.fetch(new Request(`http://localhost${path}`, init))
  }

  /** One row, then open until cancelled; `cancel` is what cancelling it does. */
  const rows = (cancel: (reason: unknown) => void): ReadableStream =>
    new ReadableStream({ start: controller => controller.enqueue('row'), cancel })
  const fails = (): never => {
    throw failure
  }

  /** A logger's `error`, and what settles once it hears of `failure`. */
  function hearing() {
    const logged = Promise.withResolvers<void>()
    const error = vi.fn((fields: { err?: unknown }) => {
      if (fields.err === failure) {
        logged.resolve()
      }
    })
    const failures = (): number => error.mock.calls.filter(([fields]) => fields.err === failure).length
    return { error, logged: logged.promise, failures }
  }

  /** Reads one chunk of the body, then cancels it, as a client that leaves does. */
  async function leave(res: Response): Promise<void> {
    const reader = res.body!.getReader()
    await reader.read()
    await reader.cancel()
  }

  it.each<[string, string, () => ActionResult]>([
    ['the client leaves', 'GET', () => rows(fails)],
    ['the client leaves its NDJSON rows', 'GET', () => NDJSON(rows(fails))],
    ['it answers a HEAD', 'HEAD', () => rows(fails)],
  ])('logs that failure when %s', async (_case, method, handler) => {
    const { error, logged, failures } = hearing()
    const request = await serve(new Router('/w').get('/').handler(handler), error)

    const res = await request('/w', { method })
    if (method === 'GET') {
      await leave(res)
    }
    await logged

    expect(res.status).toBe(200)
    expect(failures()).toBe(1)
  })

  it.each<[string, () => ActionResult, RequestInit, number]>([
    [
      'a download answers 304',
      () => Attachment(rows(fails), { etag: '"a"' }),
      { headers: { 'if-none-match': '"a"' } },
      304,
    ],
    ['a download answers 412', () => Attachment(rows(fails), { etag: '"a"' }), { headers: { 'if-match': '"b"' } }, 412],
    [
      'it is the body of a Response yielded as a chunk',
      function* () {
        yield new Response(rows(fails))
      },
      {},
      500,
    ],
  ])('logs that failure when %s', async (_case, handler, init, status) => {
    const { error, logged, failures } = hearing()
    const request = await serve(new Router('/w').get('/').handler(handler), error)

    expect((await request('/w', init)).status).toBe(status)
    await logged

    expect(failures()).toBe(1)
  })

  it('logs that failure when a generator yields it after the client left', async () => {
    const { error, logged, failures } = hearing()
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const request = await serve(
      new Router('/w').get('/').handler(async function* () {
        yield 'first'
        waiting.resolve()
        await held.promise
        yield rows(fails)
      }),
      error,
    )

    const reader = (await request('/w')).body!.getReader()
    await reader.read()
    const pending = reader.read()
    await waiting.promise
    await reader.cancel()
    await pending
    held.resolve()
    await logged

    expect(failures()).toBe(1)
  })

  // Closing it then fails with the same error, which says nothing new.
  it('logs once a yielded web stream that fails on its own', async () => {
    const { error, failures } = hearing()
    let pulled = false
    const request = await serve(
      new Router('/w').get('/').handler(function* () {
        yield new ReadableStream({
          pull(controller) {
            if (pulled) {
              throw failure
            }
            pulled = true
            controller.enqueue('row')
          },
        })
      }),
      error,
    )

    await expect((await request('/w')).text()).rejects.toBe(failure)
    await new Promise(resolve => setImmediate(resolve))

    expect(failures()).toBe(1)
  })

  it('logs that failure when it comes after the route timed out', async () => {
    const { error, logged, failures } = hearing()
    const held = Promise.withResolvers<void>()
    const router = new Router('/w')
    router
      .get('/')
      .timeout(1 * Second)
      .handler(async () => {
        await held.promise
        return rows(fails)
      })
    const request = await serve(router, error)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = request('/w')
    await vi.advanceTimersByTimeAsync(1 * Second)
    expect((await pending).status).toBe(503)
    held.resolve()
    await logged

    expect(failures()).toBe(1)
  })

  it('raises nothing when the logger throws', async () => {
    const heard: unknown[] = []
    const hear = (reason: unknown): void => void heard.push(reason)
    const called = Promise.withResolvers<void>()
    const request = await serve(
      new Router('/w').get('/').handler(() => rows(fails)),
      () => {
        called.resolve()
        throw new Error('the log transport is down')
      },
    )

    process.on('unhandledRejection', hear)
    try {
      await leave(await request('/w'))
      await called.promise
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', hear)
    }

    expect(heard).toEqual([])
  })

  it('logs nothing when the client leaves a stream whose cancel works', async () => {
    const { error } = hearing()
    const cancelled = Promise.withResolvers<void>()
    const request = await serve(
      new Router('/w').get('/').handler(() => rows(() => cancelled.resolve())),
      error,
    )

    await leave(await request('/w'))
    await cancelled.promise
    await new Promise(resolve => setImmediate(resolve))

    expect(error).toHaveBeenCalledTimes(0)
  })

  it('answers 500 for a web stream something else is reading', async () => {
    const { error } = hearing()
    const request = await serve(
      new Router('/w').get('/').handler(() => {
        const stream = rows(() => undefined)
        stream.getReader()
        return stream
      }),
      error,
    )

    expect((await request('/w')).status).toBe(500)
  })
})
