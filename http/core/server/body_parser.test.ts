import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC, Scopes, token } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { ErrHTTPBadRequest } from '../error/http.js'
import { Router, type AnyRouter } from '../routing/programmatic/programmatic.js'
import {
  BodyParser,
  BodyParsers,
  normalizeMediaType,
  type BodyParserFunction,
  type BodyParserKey,
} from './body_parser.js'

// Any fetch application, as `mount` takes it: the route types it carries are not under test here.
type FetchApp = WebApplication<any, any, any>

let app: FetchApp | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

const echo = () => new Router('/r').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))

/** An application with `configure` applied, `router` mounted and, when given, the container it resolves from. */
function build(configure: (a: FetchApp) => FetchApp, router: AnyRouter = echo(), container?: CaffeineIoC): FetchApp {
  app = configure(createWebApplication({ container }).mount(router))
  return app
}

async function serve(
  configure: (a: FetchApp) => FetchApp,
  router: AnyRouter = echo(),
  container?: CaffeineIoC,
): Promise<FetchApp> {
  const served = build(configure, router, container)
  await served.bootstrap()
  return served
}

// Bytes, so the runtime adds no `Content-Type` of its own.
function send(served: FetchApp, type: string | undefined, body = 'x', headers: Record<string, string> = {}) {
  return served.fetch(
    new Request('http://localhost/r', {
      method: 'POST',
      body: new TextEncoder().encode(body),
      headers: type === undefined ? headers : { ...headers, 'content-type': type },
    }),
  )
}

async function expectAnswer(res: Response, body: unknown): Promise<void> {
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ body })
}

/** A parser that answers with its name. */
const tag = (name: string) => () => name
const f = tag('f')

/** A logger whose `warn` calls are recorded. */
function capturing(): Logger & { readonly warn: Mock } {
  return Object.assign({ ...newNoopLogger() }, { warn: vi.fn() })
}

describe('normalizeMediaType', () => {
  it.each([
    ['Application/JSON', 'application/json'],
    ['text/html;charset=utf-8', 'text/html; charset="utf-8"'],
    ['Text/HTML;Charset="utf-8"', 'text/html; charset="utf-8"'],
    ['text/html; charset="utf-8"', 'text/html; charset="utf-8"'],
    ['text/html;charset=UTF-8', 'text/html; charset="utf-8"'],
    ['application/ld+json; Profile=Ab', 'application/ld+json; profile="Ab"'],
    [String.raw`a/b; x="q\"r"`, String.raw`a/b; x="q\"r"`],
    ['a/b; junk; x=1', 'a/b; x="1"'],
  ])('writes %j as %j', (value, expected) => {
    expect(normalizeMediaType(value)).toBe(expected)
  })

  it('keeps a quoted value of exactly one qdtext character', () => {
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
    const kept: number[] = []
    for (let code = 0; code <= 0x100; code++) {
      const c = String.fromCharCode(code)
      if (normalizeMediaType(`a/b; x="${c}"`) === `a/b; x="${c.replace(/["\\]/, '\\$&')}"`) {
        kept.push(code)
      }
    }
    expect(kept).toEqual([0x09, 0x20, 0x21, ...range(0x23, 0x5b), ...range(0x5d, 0x7e), ...range(0x80, 0xff)])
  })

  it.each(['', 'nonsense', 'application /json', '/json', 'a/'])('reads %j as no media type', value => {
    expect(normalizeMediaType(value)).toBe(undefined)
  })
})

describe('a body parser', () => {
  it('parses a body of its type', async () => {
    const served = await serve(a =>
      a.bodyParser('application/xml', (_ctx, body) => ({ xml: new TextDecoder().decode(body) })),
    )

    await expectAnswer(await send(served, 'application/xml', '<a/>'), { xml: '<a/>' })
  })

  it('is added for each type of a list', async () => {
    const served = await serve(a => a.bodyParser(['application/a', 'application/b'], tag('ab')))

    await expectAnswer(await send(served, 'application/a'), 'ab')
    await expectAnswer(await send(served, 'application/b'), 'ab')
  })

  it('is waited for when it answers with a promise', async () => {
    const served = await serve(a => a.bodyParser('application/xml', async () => 'later'))

    await expectAnswer(await send(served, 'application/xml'), 'later')
  })

  it("is handed the request's context", async () => {
    const served = await serve(a => a.bodyParser('application/xml', ctx => ctx.req.header('x-k')))

    await expectAnswer(await send(served, 'application/xml', 'x', { 'x-k': 'v' }), 'v')
  })

  it('takes null as a body', async () => {
    const router = new Router('/r').post('/').handler(ctx => ({ isNull: ctx.req.body() === null }))
    const served = await serve(a => a.bodyParser('application/xml', () => null), router)

    const res = await send(served, 'application/xml')

    expect(await res.json()).toEqual({ isNull: true })
  })

  it.each<[string, BodyParserFunction, number]>([
    [
      'an ErrHTTP as its status',
      () => {
        throw new ErrHTTPBadRequest('bad')
      },
      400,
    ],
    [
      'an error with no status as a 500',
      () => {
        throw new Error('boom')
      },
      500,
    ],
    [
      'a rejection as a 500',
      async () => {
        throw new Error('boom')
      },
      500,
    ],
  ])('answers with what it throws, %s', async (_name, parser, status) => {
    const served = await serve(a => a.bodyParser('application/xml', parser))

    const res = await send(served, 'application/xml')

    expect(res.status).toBe(status)
  })

  it.each([
    [{ a: '1', extra: true }, 200, { a: 1 }],
    [{ a: 'no' }, 422, undefined],
  ])("hands the route's body schema what it returns", async (value, status, expected) => {
    const router = new Router('/r')
      .post('/')
      .schema({ body: $t.Object({ a: $t.Number() }) })
      .handler(ctx => ({ body: ctx.req.body() }))
    const served = await serve(a => a.bodyParser('application/xml', () => value), router)

    const res = await send(served, 'application/xml')

    expect(res.status).toBe(status)
    expect(((await res.json()) as { body?: unknown }).body).toEqual(expected)
  })

  it('hands an onBeforeValidation hook what it returns', async () => {
    const seen: unknown[] = []
    const served = await serve(a =>
      a.bodyParser('application/xml', tag('parsed')).onBeforeValidation((_ctx, body) => void seen.push(body)),
    )

    await send(served, 'application/xml')

    expect(seen).toEqual(['parsed'])
  })

  it('keeps the parsers every server starts with out of reach', async () => {
    expect(() => {
      ;(BodyParsers as { json: unknown }).json = f
    }).toThrow(TypeError)

    const served = await serve(a => a)

    await expectAnswer(await send(served, 'application/json', '{"a":1}'), { a: 1 })
  })
})

describe('picking a parser', () => {
  it('compares type and subtype without case, whatever the parameters', async () => {
    const served = await serve(a => a.bodyParser('Application/XML', tag('xml')))

    await expectAnswer(await send(served, 'application/xml; charset=utf-8'), 'xml')
  })

  it('keeps a string added with a parameter to requests that carry it', async () => {
    const served = await serve(a => a.bodyParser('application/xml; charset=utf-16', tag('16')))

    await expectAnswer(await send(served, 'application/xml;charset="UTF-16"'), '16')
    expect((await send(served, 'application/xml')).status).toBe(415)
    expect((await send(served, 'application/xml; charset=utf-8')).status).toBe(415)
  })

  it('prefers the string with the parameters, then the type alone', async () => {
    const served = await serve(a =>
      a.bodyParser('application/xml; charset=utf-16', tag('16')).bodyParser('application/xml', tag('xml')),
    )

    await expectAnswer(await send(served, 'application/xml; charset=utf-16'), '16')
    await expectAnswer(await send(served, 'application/xml'), 'xml')
  })

  it.each([
    [/^application\/.+\+json(;|$)/, 'application/vnd.api+json; charset=utf-8', 200],
    [/^application\/.+\+json$/, 'application/vnd.api+json', 200],
    [/^application\/.+\+json$/, 'application/vnd.api+json; charset=utf-8', 415],
    [/charset="utf-16"/, 'application/xml; charset=UTF-16', 200],
  ])('tests a RegExp against the type with its parameters quoted', async (pattern, type, status) => {
    const served = await serve(a => a.bodyParser(pattern, tag('hit')))

    const res = await send(served, type)

    expect(res.status).toBe(status)
    expect(((await res.json()) as { body?: unknown }).body).toEqual(status === 200 ? 'hit' : undefined)
  })

  it('prefers a string over a RegExp, and a newer RegExp over an older one', async () => {
    const served = await serve(a =>
      a
        .bodyParser(/^application\//, tag('old'))
        .bodyParser(/^application\/x/, tag('new'))
        .bodyParser('application/xml', tag('exact')),
    )

    await expectAnswer(await send(served, 'application/xml'), 'exact')
    await expectAnswer(await send(served, 'application/xyz'), 'new')
    await expectAnswer(await send(served, 'application/abc'), 'old')
  })

  it('matches a RegExp with a g flag on every request', async () => {
    const served = await serve(a => a.bodyParser(/^application\/xml/g, tag('g')))

    await expectAnswer(await send(served, 'application/xml'), 'g')
    await expectAnswer(await send(served, 'application/xml'), 'g')
  })

  it('hands "*" a type no other parser names', async () => {
    const served = await serve(a => a.bodyParser('*', tag('any')).bodyParser(/^text\/x-/, tag('re')))

    await expectAnswer(await send(served, 'text/x-y'), 're')
    await expectAnswer(await send(served, 'application/xml'), 'any')
    await expectAnswer(await send(served, 'application/json', '{"a":1}'), { a: 1 })
  })

  it('hands "*" a body that names no Content-Type', async () => {
    const served = await serve(a => a.bodyParser('*', tag('any')))

    await expectAnswer(await send(served, undefined), 'any')
  })

  it('answers 415 to a Content-Type that is not a media type, "*" or not', async () => {
    const parser = vi.fn()
    // A string added with a parameter has a request's parameters read first.
    const served = await serve(a => a.bodyParser('*', parser).bodyParser('a/b; x=1', f))

    expect((await send(served, 'nonsense')).status).toBe(415)
    expect((await send(served, 'nonsense; x=1')).status).toBe(415)
    expect(parser).toHaveBeenCalledTimes(0)
  })

  it('answers 415 to a type no parser names', async () => {
    const served = await serve(a => a)

    const res = await send(served, 'application/xml')

    expect(res.status).toBe(415)
  })

  it('undoes the escapes of a quoted parameter value', async () => {
    const served = await serve(a =>
      a.bodyParser(String.raw`a/b; x="q\"r"`, tag('full')).bodyParser('a/b; x=q', tag('short')),
    )

    await expectAnswer(await send(served, String.raw`a/b; x="q\"r"`), 'full')
  })

  it('tells a quoted value with an escaped quote from a list of parameters', async () => {
    const served = await serve(a =>
      a.bodyParser(String.raw`a/b; x="q\"; y=\"r"`, tag('one')).bodyParser('a/b; x=q; y=r', tag('two')),
    )

    await expectAnswer(await send(served, String.raw`a/b; x="q\"; y=\"r"`), 'one')
    await expectAnswer(await send(served, 'a/b; x=q; y=r'), 'two')
  })

  it('answers 400 to a QUERY with no Content-Type, "*" or not', async () => {
    const parser = vi.fn()
    const served = await serve(
      a => a.bodyParser('*', parser),
      new Router('/r').query('/', {}, () => 'ok'),
    )

    const res = await served.fetch(
      new Request('http://localhost/r', { method: 'QUERY', body: new Uint8Array([123, 125]) }),
    )

    expect(res.status).toBe(400)
    expect(parser).toHaveBeenCalledTimes(0)
  })
})

describe('adding and removing', () => {
  it('replaces a parser the server starts with', async () => {
    const served = await serve(a => a.bodyParser('application/json', tag('mine')))

    await expectAnswer(await send(served, 'application/json', '{"a":1}'), 'mine')
  })

  it('replaces "*" with a later one', async () => {
    const served = await serve(a => a.bodyParser('*', tag('first')).bodyParser('*', tag('second')))

    await expectAnswer(await send(served, 'application/xml'), 'second')
  })

  it.each<[string, (a: FetchApp) => FetchApp]>([
    ['a type added twice', a => a.bodyParser('application/xml', f).bodyParser('Application/XML', f)],
    ['a RegExp added twice', a => a.bodyParser(/^a\//, f).bodyParser(/^a\//, f)],
    ['an empty type', a => a.bodyParser(' ', f)],
    ['a type that is not a media type', a => a.bodyParser('nonsense', f)],
  ])('refuses %s at start-up', async (_name, configure) => {
    const built = build(configure)

    await expect(built.bootstrap()).rejects.toMatchObject({ code: 'ERR_CONFIGURATION' })
  })

  it('removes the parser of a type, a built-in included', async () => {
    const served = await serve(a => a.removeBodyParser('text/plain'))

    expect((await send(served, 'text/plain')).status).toBe(415)
    await expectAnswer(await send(served, 'application/json', '{"a":1}'), { a: 1 })
  })

  it('removes each type of a list, a RegExp and "*"', async () => {
    const served = await serve(a =>
      a
        .bodyParser('application/xml', f)
        .bodyParser(/^a\//, f)
        .bodyParser('*', f)
        .removeBodyParser(['application/xml', /^a\//, '*']),
    )

    expect((await send(served, 'application/xml')).status).toBe(415)
    expect((await send(served, 'a/b')).status).toBe(415)
    expect((await send(served, 'c/d')).status).toBe(415)
  })

  it('ignores the removal of a type no parser was added for', async () => {
    const served = await serve(a => a.removeBodyParser(['application/xml', 'nonsense']))

    await expectAnswer(await send(served, 'application/json', '{"a":1}'), { a: 1 })
  })

  it('removes every parser, the built-in ones included', async () => {
    const served = await serve(a =>
      a
        .bodyParser('a/b; x=1', f)
        .bodyParser(/^c\//, f)
        .bodyParser('*', f)
        .removeAllBodyParsers()
        .bodyParser('application/xml', tag('x')),
    )

    expect((await send(served, 'application/json', '{"a":1}')).status).toBe(415)
    expect((await send(served, 'a/b; x=1')).status).toBe(415)
    expect((await send(served, 'c/d')).status).toBe(415)
    expect((await send(served, 'e/f')).status).toBe(415)
    await expectAnswer(await send(served, 'application/xml'), 'x')
  })

  it('applies the calls in the order written', async () => {
    const served = await serve(a =>
      a
        .bodyParser('application/xml', tag('a'))
        .removeBodyParser('application/xml')
        .bodyParser('application/xml', tag('b')),
    )

    await expectAnswer(await send(served, 'application/xml'), 'b')
  })

  it('warns once for a RegExp that can match through a parameter', async () => {
    const logger = capturing()

    await serve(a => a.logger(b => b.use(logger)).bodyParser(/application\/xml/, f))

    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn.mock.calls[0][0]).toEqual({ pattern: '/application\\/xml/' })
  })

  it.each([/^application\/xml/, /application\/xml;?/])('does not warn for %s', async pattern => {
    const logger = capturing()

    await serve(a => a.logger(b => b.use(logger)).bodyParser(pattern, f))

    expect(logger.warn).toHaveBeenCalledTimes(0)
  })
})

describe('a parser from the container', () => {
  let built = 0

  class Shout extends BodyParser {
    parse(_ctx: IContext, body: Uint8Array) {
      return new TextDecoder().decode(body).toUpperCase()
    }
  }

  class Counted extends Shout {
    constructor() {
      super()
      built++
    }
  }

  it('resolves a class that extends BodyParser', async () => {
    const container = new CaffeineIoC()
    container.bind(Shout, b => b.toSelf())
    const served = await serve(a => a.bodyParser('text/x-shout', Shout), echo(), container)

    await expectAnswer(await send(served, 'text/x-shout', 'abc'), 'ABC')
  })

  it('resolves a named token', async () => {
    const kShout = token<BodyParser>('shout')
    const container = new CaffeineIoC()
    container.bind(kShout, b => b.toValue(new Shout()))
    const served = await serve(a => a.bodyParser('text/x-shout', kShout), echo(), container)

    await expectAnswer(await send(served, 'text/x-shout', 'abc'), 'ABC')
  })

  it('runs every request through the one instance of a singleton', async () => {
    built = 0
    const container = new CaffeineIoC()
    container.bind(Counted, b => b.toSelf())
    const served = await serve(a => a.bodyParser('text/x-shout', Counted), echo(), container)

    await expectAnswer(await send(served, 'text/x-shout', 'abc'), 'ABC')
    await expectAnswer(await send(served, 'text/x-shout', 'abc'), 'ABC')

    expect(built).toBe(1)
  })

  it('resolves a request-scoped one for each request', async () => {
    built = 0
    const container = new CaffeineIoC()
    container.bind(Counted, b => b.toSelf().lifetime(Scopes.REQUEST))
    const served = await serve(a => a.bodyParser('text/x-shout', Counted), echo(), container)
    expect(built).toBe(0)

    await expectAnswer(await send(served, 'text/x-shout', 'abc'), 'ABC')
    await expectAnswer(await send(served, 'text/x-shout', 'abc'), 'ABC')

    expect(built).toBe(2)
  })

  it.each<[string, () => BodyParserKey<Uint8Array>]>([
    ['a class', () => Shout],
    ['a named token', () => token<BodyParser>('unbound')],
  ])('fails start-up for %s nothing is bound to', async (_name, key) => {
    const unbound = build(a => a.bodyParser('text/x-shout', key()), echo(), new CaffeineIoC())

    await expect(unbound.bootstrap()).rejects.toMatchObject({ code: 'ERR_CONFIGURATION' })
  })

  it('calls any other function as the parser', async () => {
    function plain() {
      return 'called'
    }
    const served = await serve(a => a.bodyParser('text/x-shout', plain))

    await expectAnswer(await send(served, 'text/x-shout'), 'called')
  })
})
