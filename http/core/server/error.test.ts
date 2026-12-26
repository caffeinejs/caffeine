import { newNoopLogger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Catch, Controller, Get } from '../../decorators/index.js'
import { adapter, type NodeAdapter } from '../../platform/adapter.testkit.js'
import type { ActionResult } from '../../response.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrHTTP, ErrHTTPConflict, ErrHTTPForbidden, ErrHTTPNotFound } from '../error/http.js'
import type { Problem } from '../error/problem.js'
import { ErrRequestValidation } from '../error/validation.js'
import { type AnyRouter, Router } from '../routing/programmatic/programmatic.js'
import { kErrorUnhandled } from '../routing/route.js'

class ErrRouteLevel extends Error {}
class ErrGroupLevel extends Error {}
class ErrGlobalLevel extends Error {}
class ErrRethrown extends Error {}

@Catch(ErrRouteLevel)
class RouteHandler implements ErrorHandler<ErrRouteLevel> {
  handle(): ActionResult {
    return { by: 'route' }
  }
}

@Catch([ErrRouteLevel, ErrGroupLevel])
class GroupHandler implements ErrorHandler<Error> {
  handle(): ActionResult {
    return { by: 'group' }
  }
}

@Catch([ErrGlobalLevel, ErrRethrown])
class GlobalHandler implements ErrorHandler<Error> {
  handle(_ctx: IContext, err: Error): ActionResult {
    return { by: 'global', name: err.constructor.name }
  }
}

@Catch(ErrRouteLevel)
class Rethrowing implements ErrorHandler<ErrRouteLevel> {
  handle(): ActionResult {
    throw new ErrRethrown('from the handler')
  }
}

@Controller('/declining')
class Declining {
  @Get('/')
  boom(): never {
    throw new ErrGlobalLevel()
  }

  @Catch(ErrGlobalLevel)
  async decline(): Promise<unknown> {
    return kErrorUnhandled
  }
}
void [Declining]

const throwing = (err: Error) => () => {
  throw err
}

const scoped = new Router('/e').catchBy([GroupHandler])
scoped.get('/route').catchBy([RouteHandler]).handler(throwing(new ErrRouteLevel()))
scoped.get('/group').handler(throwing(new ErrGroupLevel()))
scoped.get('/global').handler(throwing(new ErrGlobalLevel()))
scoped.get('/rethrown').catchBy([Rethrowing]).handler(throwing(new ErrRouteLevel()))

const plain = new Router('/p')
plain.get('/conflict-body').handler(throwing(new ErrHTTPConflict('taken', { body: { taken: true } })))
plain.get('/forbidden-response').handler(throwing(new ErrHTTPForbidden('no', { body: new Response('denied') })))
plain.get('/teapot').handler(throwing(Object.assign(new Error('short and stout'), { statusCode: 418, expose: true })))
plain.get('/internal').handler(throwing(new Error('db password is hunter2')))
plain.get('/public').handler(
  throwing(
    Object.assign(new Error('issuer https://idp.internal down'), {
      statusCode: 502,
      code: 'ERR_IDP',
      publicMessage: 'Sign-in is unavailable',
    }),
  ),
)

plain.get('/status-only').handler(throwing(Object.assign(new Error('no order 7'), { status: 404, expose: true })))
plain.get('/public-exposed').handler(
  throwing(
    Object.assign(new Error('no row in orders_eu'), {
      statusCode: 404,
      expose: true,
      code: 'ERR_ORDER',
      publicMessage: 'No such order',
    }),
  ),
)

// What a failed call to another service carries is that service's: no answer of this application.
const failedCall = (fields: object) => throwing(Object.assign(new Error('GET http://10.0.0.5/users/7 failed'), fields))
const upstream = new Router('/u')
upstream.get('/status').handler(failedCall({ status: 404, code: 'ERR_FETCHY_HTTP' }))
upstream.get('/headers').handler(failedCall({ statusCode: 401, headers: { 'set-cookie': 'sid=upstream' } }))
upstream.get('/hidden').handler(failedCall({ statusCode: 404, expose: false }))
upstream.get('/truthy').handler(failedCall({ statusCode: 404, expose: 'true' }))
upstream
  .get('/exposed-5xx')
  .handler(failedCall({ statusCode: 503, expose: true, headers: { 'set-cookie': 'sid=upstream' } }))

const app = createWebApplication()
  .errorHandling(e => e.globalHandlers(GlobalHandler))
  .mount(scoped, plain, upstream)

beforeAll(async () => {
  await app.bootstrap()
})

afterAll(async () => {
  await app.close()
})

async function json(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(path)
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** The answer to a request whose handler throws `err`, and the level of each line that logged it. */
async function logged(err: Error): Promise<{ status: number; body: Record<string, unknown>; levels: string[] }> {
  const levels: string[] = []
  const at = (level: string) => (fields: unknown) => {
    if ((fields as { err?: unknown }).err === err) {
      levels.push(level)
    }
  }
  const logging = createWebApplication()
    .logger(b => b.use({ ...newNoopLogger(), info: at('info'), error: at('error') }))
    .mount(new Router('/orders').get('/').handler(throwing(err)))
  await logging.bootstrap()

  try {
    const res = await logging.request('/orders')
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, levels }
  } finally {
    await logging.close()
  }
}

describe('answerError', () => {
  it("answers with the route's @CatchWith ahead of the group's", async () => {
    expect((await json('/e/route')).body).toEqual({ by: 'route' })
  })

  it("answers with the group's @CatchWith when the route's names nothing for the error", async () => {
    expect((await json('/e/group')).body).toEqual({ by: 'group' })
  })

  it('answers with the global handlers when no scoped handler takes the error', async () => {
    expect((await json('/e/global')).body).toEqual({ by: 'global', name: 'ErrGlobalLevel' })
  })

  it('answers with the global handlers when the handling of a group declines the error asynchronously', async () => {
    expect((await json('/declining')).body).toEqual({ by: 'global', name: 'ErrGlobalLevel' })
  })

  // What a group's handler threw goes on to the global handlers.
  it('hands what a scoped handler threw to the global handlers', async () => {
    expect((await json('/e/rethrown')).body).toEqual({ by: 'global', name: 'ErrRethrown' })
  })

  it("sends an ErrHTTP's own body under its status", async () => {
    expect(await json('/p/conflict-body')).toEqual({ status: 409, body: { taken: true } })
  })

  it("keeps the ErrHTTP's status over a Response given as its body", async () => {
    const res = await app.request('/p/forbidden-response')

    expect(res.status).toBe(403)
    expect(await res.text()).toBe('denied')
  })

  it('answers a 4xx error that exposes its message with that message, under the code of its status', async () => {
    const { status, body } = await json('/p/teapot')

    expect(status).toBe(418)
    expect(body).toMatchObject({ code: 'ERR_HTTP_IM_A_TEAPOT', detail: 'short and stout' })
  })

  it('answers a 4xx error that exposes its message under its `status` when it has no `statusCode`', async () => {
    const { status, body } = await json('/p/status-only')

    expect(status).toBe(404)
    expect(body).toMatchObject({ code: 'ERR_HTTP_NOT_FOUND', detail: 'no order 7' })
  })

  // The constructors of http-errors, such as NotFound, put the three fields on their prototype.
  it("answers an http-errors class as the caller's mistake, and logs it as information", async () => {
    class NotFoundError extends Error {}
    Object.assign(NotFoundError.prototype, { status: 404, statusCode: 404, expose: true })

    const { status, body, levels } = await logged(new NotFoundError('no order 7'))

    expect(status).toBe(404)
    expect(body).toMatchObject({ code: 'ERR_HTTP_NOT_FOUND', detail: 'no order 7' })
    expect(levels).toEqual(['info'])
  })

  it("logs the 4xx of a failed call as a fault, not as the caller's mistake", async () => {
    const { levels } = await logged(Object.assign(new Error('GET http://10.0.0.5/users/7 failed'), { status: 404 }))

    expect(levels).toEqual(['error'])
  })

  // The message was written for the log, not for whoever sent the request.
  it('answers 500 for an error with no status, and nothing of its message', async () => {
    const { status, body } = await json('/p/internal')

    expect(status).toBe(500)
    expect(body.code).toBe('ERR_INTERNAL')
    expect(JSON.stringify(body)).not.toContain('hunter2')
  })

  it.each(['/u/status', '/u/headers', '/u/hidden', '/u/truthy', '/u/exposed-5xx'])(
    'answers 500, and nothing the error carries, when it was not made to be answered: %s',
    async path => {
      const res = await app.request(path)
      const text = await res.text()

      expect(res.status).toBe(500)
      expect(res.headers.get('set-cookie')).toBe(null)
      expect(JSON.parse(text)).toMatchObject({ status: 500, code: 'ERR_INTERNAL' })
      expect(text).not.toContain('10.0.0.5')
    },
  )

  it('answers an error with a public message with that message, never the logged one', async () => {
    const { status, body } = await json('/p/public')

    expect(status).toBe(502)
    expect(body).toMatchObject({ code: 'ERR_IDP', detail: 'Sign-in is unavailable' })
    expect(JSON.stringify(body)).not.toContain('idp.internal')
  })

  it('answers an error with a public message with that message, though it also exposes its own', async () => {
    const { status, body } = await json('/p/public-exposed')

    expect(status).toBe(404)
    expect(body).toMatchObject({ code: 'ERR_ORDER', detail: 'No such order' })
    expect(JSON.stringify(body)).not.toContain('orders_eu')
  })
})

describe('a request that failed its schema', () => {
  @Catch(ErrRequestValidation)
  class ValidationHandler implements ErrorHandler<ErrRequestValidation> {
    handle(_ctx: IContext, err: ErrRequestValidation): ActionResult {
      return { caught: err.slot }
    }
  }

  const failing = new Router('/v').get('/').handler(() => {
    throw new ErrRequestValidation(
      'querystring',
      [
        { message: 'a', path: ['a'], code: 'minLength' },
        { message: 'b', path: ['b'], code: 'maxLength' },
        { message: 'c', path: ['c'], code: 'pattern' },
      ],
      'GET /v',
    )
  })

  it('answers with the validation problem the error handling settings describe, and logs it', async () => {
    const info = vi.fn()
    const validating = createWebApplication()
      .logger(b => b.use({ ...newNoopLogger(), info }))
      .errorHandling(e => e.validation({ type: 'https://example.test/invalid', code: 'BAD', maxErrors: 2 }))
      .mount(failing)
    await validating.bootstrap()

    try {
      const res = await validating.request('/v')

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        type: 'https://example.test/invalid',
        code: 'BAD',
        detail: 'Invalid query string: showing the first 2 of 3 errors',
        errors: [
          { code: 'ERR_VALIDATION_MIN_LENGTH', detail: 'a a', source: { in: 'query', name: 'a' } },
          { code: 'ERR_VALIDATION_MAX_LENGTH', detail: 'b b', source: { in: 'query', name: 'b' } },
        ],
      })
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ validation: expect.objectContaining({ slot: 'querystring', total: 3 }) }),
        'Invalid query string: 3 errors',
      )
    } finally {
      await validating.close()
    }
  })

  it('is answered by a global handler that catches ErrRequestValidation', async () => {
    const catching = createWebApplication()
      .errorHandling(e => e.globalHandlers(ValidationHandler))
      .mount(failing)
    await catching.bootstrap()

    try {
      expect(await (await catching.request('/v')).json()).toEqual({ caught: 'querystring' })
    } finally {
      await catching.close()
    }
  })
})

// What a client reads back when its request fails a schema, on the Node application.
describe('a request that fails its schema, on the Node application', () => {
  const JSON_BODY = { 'content-type': 'application/json' }
  const JSON_UTF8 = 'application/json; charset=utf-8'
  const STAMPED = { correlation_id: expect.any(String), timestamp: expect.any(String) }
  const IMG = '<img src=x onerror=alert(1)>'

  type NodeApp = WebApplication<never, never, unknown, NodeAdapter>
  let served: NodeApp

  function post(path: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
    return served.request(path, { method: 'POST', headers: { ...JSON_BODY, ...headers }, body })
  }

  beforeAll(async () => {
    served = createWebApplication({ adapter: adapter() }).mount(
      new Router('/slots')
        .post('/body', { body: $t.Object({ a: $t.Integer() }) }, () => ({ ok: true }))
        .get('/query', { querystring: $t.Object({ a: $t.Integer() }) }, () => ({ ok: true }))
        .get('/path/:a', { params: $t.Object({ a: $t.Integer() }) }, () => ({ ok: true }))
        .get('/header', { headers: $t.Object({ 'x-a': $t.Integer() }) }, () => ({ ok: true }))
        .get('/open', { querystring: $t.Object({}, { additionalProperties: $t.Integer() }) }, () => ({ ok: true }))
        .post('/carried', () => {
          throw ErrHTTP.builder()
            .statusCode(422)
            .body({ rejected: true })
            .errors({ code: 'ERR_ITEM_UNAVAILABLE', detail: 'Item 7 is sold out' })
            .build()
        }),
    ) as unknown as NodeApp
    await served.bootstrap()
  })

  afterAll(async () => {
    await served.close()
  })

  // RFC 9110 §15.5.21: the body was understood and its content refused, which is 422. A parameter is part of the
  // request line or its headers, which a request that fails is malformed in: 400.
  it.each([
    [
      'body',
      () => post('/slots/body', '{"a":"x"}'),
      422,
      'Unprocessable Content',
      'Invalid request body',
      'a',
      { in: 'body', pointer: '/a' },
    ],
    [
      'querystring',
      () => served.request('/slots/query?a=x'),
      400,
      'Bad Request',
      'Invalid query string',
      'a',
      { in: 'query', name: 'a' },
    ],
    [
      'params',
      () => served.request('/slots/path/x'),
      400,
      'Bad Request',
      'Invalid path parameters',
      'a',
      { in: 'path', name: 'a' },
    ],
    [
      'headers',
      () => served.request('/slots/header', { headers: { 'x-a': 'x' } }),
      400,
      'Bad Request',
      'Invalid request headers',
      'x-a',
      { in: 'header', name: 'x-a' },
    ],
  ] as const)(
    'answers a failing %s with its own status and detail',
    async (_, send, status, title, detail, field, source) => {
      const res = await send()

      expect(res.status).toBe(status)
      expect(res.headers.get('content-type')).toBe(JSON_UTF8)
      expect(await res.json()).toEqual({
        type: 'about:blank',
        title,
        status,
        detail,
        code: 'ERR_VALIDATION',
        errors: [{ code: 'ERR_VALIDATION_TYPE', detail: `${field} Expected integer`, source }],
        ...STAMPED,
      })
    },
  )

  // Each format a client can ask for carries the same entries, and the response says it varies on what it asked.
  it.each([
    ['application/problem+json', 'application/problem+json; charset=utf-8'],
    ['application/json', JSON_UTF8],
    ['*/*', JSON_UTF8],
    [undefined, JSON_UTF8],
  ])('sends the entries to Accept %s', async (accept, contentType) => {
    const res = await post('/slots/body', '{"a":"x"}', accept === undefined ? {} : { accept })

    expect(res.headers.get('content-type')).toBe(contentType)
    expect(res.headers.get('vary')).toBe('Accept')
    expect(((await res.json()) as Problem).errors).toEqual([
      { code: 'ERR_VALIDATION_TYPE', detail: 'a Expected integer', source: { in: 'body', pointer: '/a' } },
    ])
  })

  // A body the error carries is the author's own, whatever entries it was also given.
  it('sends the body an ErrHTTP carries over its entries', async () => {
    const res = await post('/slots/carried', '{}')

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ rejected: true })
  })

  // Returned as JSON, never HTML, and as the exact string sent: escaping is the job of whatever renders it.
  it('returns a key the client chose as written, in JSON', async () => {
    const res = await served.request(`/slots/open?${encodeURIComponent(IMG)}=x`)

    expect(res.headers.get('content-type')).toBe(JSON_UTF8)
    expect(((await res.json()) as Problem).errors).toEqual([
      { code: 'ERR_VALIDATION_TYPE', detail: `${IMG} Expected integer`, source: { in: 'query', name: IMG } },
    ])
  })

  // In Markdown a key cannot become HTML, an image or a link with text of its own.
  it.each([
    [
      IMG,
      '- `query <img src=x onerror=alert(1)>` `ERR_VALIDATION_TYPE`: \\<img src=x onerror=alert(1)\\> Expected integer',
    ],
    [
      '[x](https://example.com)',
      '- `query [x](https://example.com)` `ERR_VALIDATION_TYPE`: \\[x\\](https://example.com) Expected integer',
    ],
  ])('escapes a key the client chose in Markdown: %s', async (key, line) => {
    const res = await served.request(`/slots/open?${encodeURIComponent(key)}=x`, {
      headers: { accept: 'text/markdown' },
    })

    expect((await res.text()).split('\n')).toContain(line)
  })

  // Entries are built in arrays: a key the client chose never becomes a property of anything. The engine lists the
  // first rule a request broke.
  it('lists a prototype key as plain data and leaves Object.prototype alone', async () => {
    const before = Object.getOwnPropertyNames(Object.prototype).sort()

    const res = await served.request('/slots/open?__proto__=x&constructor=y&prototype=z')

    expect(res.status).toBe(400)
    expect(((await res.json()) as Problem).errors?.map(entry => entry.source)).toEqual([
      { in: 'query', name: '__proto__' },
    ])
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(before)
    expect(({} as Record<string, unknown>).x).toBe(undefined)
  })

  // An API that documents its own problem types sends them, on the body's 422 and a parameter's 400 alike.
  it('sends the configured type, title and code for every slot', async () => {
    const configured = {
      type: 'https://api.example.com/problems/validation-error',
      title: 'Request validation failed',
      code: 'ERR_REQUEST_INVALID',
    }
    const typed = createWebApplication({ adapter: adapter() })
      .errorHandling(e =>
        e.validation({ type: configured.type, title: configured.title }).validation({ code: configured.code }),
      )
      .mount(
        new Router('/typed')
          .post('/', { body: $t.Object({ a: $t.Integer() }) }, () => ({ ok: true }))
          .get('/q', { querystring: $t.Object({ a: $t.Integer() }) }, () => ({ ok: true }))
          .get('/p/:a', { params: $t.Object({ a: $t.Integer() }) }, () => ({ ok: true }))
          .get('/h', { headers: $t.Object({ 'x-a': $t.Integer() }) }, () => ({ ok: true })),
      )
    await typed.bootstrap()

    try {
      const answers = await Promise.all([
        typed.request('/typed', { method: 'POST', headers: JSON_BODY, body: '{"a":"x"}' }),
        typed.request('/typed/q?a=x'),
        typed.request('/typed/p/x'),
        typed.request('/typed/h', { headers: { 'x-a': 'x' } }),
      ])
      const problems = (await Promise.all(answers.map(res => res.json()))) as Problem[]

      expect(problems).toEqual([
        expect.objectContaining({ ...configured, status: 422 }),
        expect.objectContaining({ ...configured, status: 400 }),
        expect.objectContaining({ ...configured, status: 400 }),
        expect.objectContaining({ ...configured, status: 400 }),
      ])
    } finally {
      await typed.close()
    }
  })
})

// What an error answer starts from: the head of the answer that failed, without what described its body or hid it.
describe('an error answer after a failure', () => {
  const DESCRIBING = {
    'content-language': 'de',
    'content-disposition': 'attachment',
    'content-encoding': 'gzip',
    etag: '"v1"',
    'content-digest': 'sha-256=:AAAA:',
    'repr-digest': 'sha-256=:BBBB:',
    'content-md5': 'CCCC',
  }
  const GONE = Object.fromEntries(Object.keys(DESCRIBING).map(name => [name, null]))
  const JSON_UTF8 = 'application/json; charset=utf-8'

  type Application = ReturnType<typeof createWebApplication>

  /** Answers a plain object, under whatever status the answer has. */
  @Catch(Error)
  class Plain implements ErrorHandler<Error> {
    handle(): ActionResult {
      return { handled: true }
    }
  }

  @Catch(Error)
  class Teapot implements ErrorHandler<Error> {
    handle(ctx: IContext): ActionResult {
      ctx.status(418)
      return { teapot: true }
    }
  }

  const headersOf = (res: Response, names: string[]): Record<string, string | null> =>
    Object.fromEntries(names.map(name => [name, res.headers.get(name)]))

  /** The answer to one request, and its body read before the application closes. */
  async function send(
    router: AnyRouter,
    configure?: (app: Application) => unknown,
  ): Promise<{ res: Response; text: string; json: () => unknown }> {
    const failing = createWebApplication().mount(router)
    configure?.(failing)
    await failing.bootstrap()

    try {
      const res = await failing.request('/f')
      const text = await res.text()
      return { res, text, json: () => JSON.parse(text) as unknown }
    } finally {
      await failing.close()
    }
  }

  const route = (handler: (ctx: IContext) => unknown, status?: number): AnyRouter => {
    const builder = new Router('/f').get('/')
    return (status === undefined ? builder : builder.status(status)).handler(handler as () => string)
  }

  const describing = (ctx: IContext): void => {
    for (const [name, value] of Object.entries(DESCRIBING)) {
      ctx.header(name, value)
    }
    ctx.header('x-request-tag', 'kept')
  }

  it.each([
    [
      'sync',
      (ctx: IContext) => {
        describing(ctx)
        throw new Error('boom')
      },
    ],
    [
      'async',
      async (ctx: IContext) => {
        describing(ctx)
        await Promise.resolve()
        throw new Error('boom')
      },
    ],
  ])('drops the headers that described the body of a %s handler that threw, and keeps the rest', async (_, handler) => {
    const { res, json } = await send(route(handler))

    expect(res.status).toBe(500)
    expect(headersOf(res, Object.keys(DESCRIBING))).toEqual(GONE)
    expect(res.headers.get('x-request-tag')).toBe('kept')
    expect((json() as Problem).code).toBe('ERR_INTERNAL')
  })

  it('answers an error handler object as JSON though the handler set another Content-Type', async () => {
    const { res, json } = await send(
      route(ctx => {
        ctx.header('content-type', 'text/csv')
        throw new Error('boom')
      }),
      app => app.errorHandling(e => e.globalHandlers(Teapot)),
    )

    expect(res.status).toBe(418)
    expect(res.headers.get('content-type')).toBe(JSON_UTF8)
    expect(json()).toEqual({ teapot: true })
  })

  // The route's type is the type of its own answer: an error handler's text goes out as text, never as HTML.
  it('sends an error handler string as text though the route declares HTML', async () => {
    @Catch(Error)
    class Text implements ErrorHandler<Error> {
      handle(): ActionResult {
        return '<h1>sorry</h1>'
      }
    }

    const { res, text } = await send(
      new Router('/f')
        .get('/')
        .produces('text/html')
        .handler(throwing(new Error('boom'))),
      app => app.errorHandling(e => e.globalHandlers(Text)),
    )

    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(text).toBe('<h1>sorry</h1>')
  })

  it('hands an onError hook a clean head, and keeps the header it sets', async () => {
    let atEntry: unknown = 'unread'
    const { res } = await send(
      route(ctx => {
        ctx.header('content-language', 'de')
        throw new Error('boom')
      }),
      app =>
        app.onError(ctx => {
          atEntry = ctx.getHeader('content-language')
          ctx.header('content-language', 'fr')
        }),
    )

    expect(atEntry).toBe(undefined)
    expect(res.headers.get('content-language')).toBe('fr')
  })

  it("sends an ErrHTTP's own headers, and none of the failed answer's representation", async () => {
    const { res } = await send(
      route(ctx => {
        ctx.header('etag', '"v1"')
        throw new ErrHTTP(416, 'range', { headers: { 'content-range': 'bytes */10' } })
      }),
    )

    expect(res.status).toBe(416)
    expect(headersOf(res, ['content-range', 'etag'])).toEqual({ 'content-range': 'bytes */10', etag: null })
  })

  // An answer already made stands over the throw that follows it.
  it('keeps an answer made before the throw, with its headers', async () => {
    const { res, text } = await send(
      route(ctx => {
        ctx.header('etag', '"v1"')
        ctx.body('fine')
        throw new Error('boom')
      }),
    )

    expect(res.status).toBe(200)
    expect(text).toBe('fine')
    expect(res.headers.get('etag')).toBe('"v1"')
  })

  // A 204 sends no body and a redirect sends the client elsewhere: either would hide the error.
  it.each([204, 205, 302, 304])(
    'answers a route declared %i under the error status when its handler throws',
    async status => {
      const { res, json } = await send(
        route(() => {
          throw new Error('boom')
        }, status),
        app => app.errorHandling(e => e.globalHandlers(Plain)),
      )

      expect(res.status).toBe(500)
      expect(json()).toEqual({ handled: true })
    },
  )

  it("answers a route declared 204 under the error's own 4xx status", async () => {
    const { res, json } = await send(
      route(() => {
        throw new ErrHTTPNotFound()
      }, 204),
      app => app.errorHandling(e => e.globalHandlers(Plain)),
    )

    expect(res.status).toBe(404)
    expect(json()).toEqual({ handled: true })
  })

  // An upstream's own status, copied onto the error: a runtime refuses to send one past 599.
  it.each([600, 999, 450.5])('answers 500 for an error whose status, %d, cannot be sent', async statusCode => {
    const { res, json } = await send(route(throwing(Object.assign(new Error('upstream'), { statusCode })), 204), app =>
      app.errorHandling(e => e.globalHandlers(Plain)),
    )

    expect(res.status).toBe(500)
    expect(json()).toEqual({ handled: true })
  })

  it('keeps a status the handler set when the error handler sets none', async () => {
    const { res, json } = await send(
      route(ctx => {
        ctx.status(409)
        throw new Error('boom')
      }),
      app => app.errorHandling(e => e.globalHandlers(Plain)),
    )

    expect(res.status).toBe(409)
    expect(json()).toEqual({ handled: true })
  })

  it.each([
    [
      'sync',
      (ctx: IContext) => {
        ctx.header('etag', '"v1"').header('content-type', 'text/html').status(204)
        throw new Error('scoped')
      },
    ],
    [
      'async',
      async (ctx: IContext) => {
        ctx.header('etag', '"v1"').header('content-type', 'text/html').status(204)
        await Promise.resolve()
        throw new Error('scoped')
      },
    ],
  ])('hands a global handler none of the answer a %s scoped handler began before it threw', async (_, begin) => {
    @Catch(ErrRouteLevel)
    class Beginning implements ErrorHandler<ErrRouteLevel> {
      handle(ctx: IContext): ActionResult {
        return begin(ctx) as ActionResult
      }
    }

    const { res, json } = await send(
      new Router('/f').get('/').catchBy([Beginning]).handler(throwing(new ErrRouteLevel())),
      app => app.errorHandling(e => e.globalHandlers(Plain)),
    )

    expect(res.status).toBe(500)
    expect(json()).toEqual({ handled: true })
    expect(res.headers.get('etag')).toBe(null)
  })

  it.each([
    [
      'sync',
      (ctx: IContext) => {
        ctx.header('etag', '"v1"').header('content-encoding', 'gzip')
        throw new Error('global')
      },
    ],
    [
      'async',
      async (ctx: IContext) => {
        ctx.header('etag', '"v1"').header('content-encoding', 'gzip')
        await Promise.resolve()
        throw new Error('global')
      },
    ],
  ])('answers the default problem without the headers a %s global handler set before it threw', async (_, begin) => {
    @Catch(Error)
    class Failing implements ErrorHandler<Error> {
      handle(ctx: IContext): ActionResult {
        return begin(ctx) as ActionResult
      }
    }

    const { res, json } = await send(route(throwing(new Error('boom'))), app =>
      app.errorHandling(e => e.globalHandlers(Failing)),
    )

    expect(res.status).toBe(500)
    expect(headersOf(res, ['etag', 'content-encoding'])).toEqual({ etag: null, 'content-encoding': null })
    expect((json() as Problem).code).toBe('ERR_INTERNAL')
  })
})
