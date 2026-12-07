import { constants } from 'node:http2'
import { connect as netConnect } from 'node:net'

import { $t } from '@caffeinejs/application/schema'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { csrf } from '../../core/csrf/index.js'
import { Catch, Router, type ActionResult, type ErrorHandler, type IContext } from '../../index.js'
import { ADAPTER } from '../../platform/node.testkit.js'
import { closeAll, exchange, open, type Exchange } from './client.js'
import { closeAllRaw, Flag, FrameType, RawSession, requestFields, streamFrames } from './frames.js'
import { serveHTTP1, serveHTTP2, TRANSPORTS, type Served, type Transport } from './serve.js'

/**
 * What RFC 9113 (HTTP/2) and RFC 9110 (HTTP semantics) ask of a server about the fields of a message over HTTP/2, one
 * `describe` per section, each `it` naming the requirement it checks: field names and values (§8.2, §8.2.1), the
 * connection-specific fields (§8.2.2), cookies (§8.2.3), the request pseudo-header fields (§8.3.1) and the `OPTIONS *`
 * request they carry (RFC 9110 §7.1), CONNECT (§8.5) and a trusted proxy's forwarded fields. Each describe runs over
 * TLS with ALPN (`h2`) and over cleartext with prior knowledge (`h2c`), and a malformed request is read as the stream
 * outcome, the handler never called and a later well-formed request still answered.
 */

afterEach(() => {
  closeAll()
  closeAllRaw()
})

/** Every route that must stay unreached by a malformed request counts into this. */
let reached = 0

class ErrHopFields extends Error {}

/** The fields RFC 9113 §8.2.2 forbids, each with a value a sender could give it. */
const CONNECTION_SPECIFIC: readonly (readonly [name: string, value: string])[] = [
  ['connection', 'close'],
  ['keep-alive', 'timeout=5'],
  ['proxy-connection', 'keep-alive'],
  ['transfer-encoding', 'chunked'],
  ['upgrade', 'websocket'],
  ['te', 'gzip'],
]

@Catch(ErrHopFields)
class HopFieldsHandler implements ErrorHandler<ErrHopFields> {
  handle(ctx: IContext): ActionResult {
    for (const [name, value] of CONNECTION_SPECIFIC) {
      ctx.header(name, value)
    }
    return ctx.status(200).body('handled')
  }
}

function routes(): Router[] {
  const router = new Router('/')
  router.get('/hello').handler(() => {
    reached += 1
    return 'hello'
  })
  router.get('/x-value').handler(ctx => {
    reached += 1
    return String(ctx.req.header('x-value') !== undefined)
  })
  router.get('/headers').handler(ctx => {
    reached += 1
    return { all: ctx.req.header(), path: ctx.req.header(':path') ?? null }
  })
  router
    .get('/strict')
    .schema({ headers: $t.Object({}, { additionalProperties: false }) })
    .handler(() => 'strict')
  router.get('/probe').handler(ctx => ({
    url: ctx.req.url,
    rawURL: ctx.req.raw.url,
    protocol: ctx.req.protocol,
    host: ctx.req.host,
  }))
  router.get('/authority').handler(ctx => ({
    host: ctx.req.host,
    header: ctx.req.header('host') ?? null,
    all: ctx.req.header().host ?? null,
    rawURL: new URL(ctx.req.raw.url).host,
    rawHeader: ctx.req.raw.headers.get('host'),
  }))
  router
    .get('/schema-host')
    .schema({ headers: $t.Object({ host: $t.String() }) })
    .handler(ctx => ({ header: ctx.req.header('host') ?? null, host: ctx.req.host }))
  router.get('/cookies').handler(ctx => ({
    cookies: ctx.req.cookie(),
    joined: ctx.req.raw.headers.get('cookie'),
  }))
  router.get('/set-cookies').handler(ctx => {
    ctx.cookie('a', '1')
    ctx.cookie('b', '2')
    return 'ok'
  })
  router.get('/x-custom').handler(ctx => {
    ctx.header('X-Custom', 'yes')
    return 'ok'
  })
  router.get('/set-field').handler(ctx => {
    ctx.header(ctx.req.query('name')!, ctx.req.query('value')!)
    return 'ok'
  })
  router.get('/response-field').handler(
    ctx =>
      new Response('ok', {
        headers: { [ctx.req.query('name')!]: ctx.req.query('value')! },
      }),
  )
  router
    .get('/response-named')
    .handler(() => new Response('ok', { headers: { connection: 'x-foo', 'x-foo': 'named' } }))
  router.get('/handled').handler(() => {
    throw new ErrHopFields()
  })
  router.get('/catch-all').handler(() => 'catch-all')
  return [router]
}

function configure(app: Parameters<Parameters<typeof serveHTTP2>[1]>[0]): void {
  app.errorHandling(e => e.globalHandlers(HopFieldsHandler)).mount(...routes())
}

/** Serves the routes for the length of the enclosing `describe`. */
function serving(transport: Transport): { served: Served } {
  const holder = {} as { served: Served }
  beforeAll(async () => {
    holder.served = await serveHTTP2(transport, configure)
  })
  afterAll(() => holder.served.close())
  return holder
}

const scheme = (transport: Transport) => (transport === 'h2' ? 'https' : 'http')
const authority = (served: Served) => new URL(served.origin).host

/** The same request through `node:http2`, to a fresh session, as a client that sends well-formed requests would. */
async function get(served: Served, path: string, headers: Record<string, string | string[]> = {}): Promise<Exchange> {
  return exchange(open(served), { ':path': path, ...headers }, undefined, { endStream: true })
}

/** A new raw session, and the first frame of the answer to a request sent on its stream 1. */
async function rawAnswer(served: Served, fields: readonly (readonly [string, string])[]) {
  const raw = await RawSession.connect(served)
  raw.headers(1, fields, true)
  const frame = await raw.next(1, [FrameType.HEADERS, FrameType.RST_STREAM, FrameType.GOAWAY])
  return { raw, frame }
}

/** RFC 9113 §8.1.1: the request is a stream error of type PROTOCOL_ERROR, its handler is never called, and the server serves on. */
async function expectMalformed(served: Served, fields: readonly (readonly [string, string])[]): Promise<void> {
  const before = reached
  const { raw, frame } = await rawAnswer(served, fields)

  expect(frame.type).toBe(FrameType.RST_STREAM)
  expect(RawSession.errorCode(frame)).toBe(constants.NGHTTP2_PROTOCOL_ERROR)
  expect(reached).toBe(before)
  await expectServesOn(raw, served)
}

/** A GET of `/hello` on stream 3 of `raw` is answered whole: a GOAWAY or a reset here is a connection a refusal broke. */
async function expectServesOn(raw: RawSession, served: Served): Promise<void> {
  raw.headers(3, requestFields(served, 'GET', '/hello'), true)
  const later = await streamFrames(raw, 3)
  expect(later[0]!.type).toBe(FrameType.HEADERS)
  expect(RawSession.status(later[0]!)).toBe(200)
  expect(
    Buffer.concat(later.filter(found => found.type === FrameType.DATA).map(found => found.payload)).toString(),
  ).toBe('hello')
  expect(later.at(-1)!.flags & Flag.END_STREAM).toBe(Flag.END_STREAM)
}

const names = (answer: Exchange) => Object.keys(answer.headers)
const json = (answer: Exchange): unknown => JSON.parse(answer.body.toString())

describe.each(TRANSPORTS)('RFC 9113 §8.2 field names, control request over %s', transport => {
  const holder = serving(transport)

  it('answers a well-formed raw GET with a HEADERS frame whose :status is 200', async () => {
    const raw = await RawSession.connect(holder.served)
    raw.headers(1, requestFields(holder.served, 'GET', '/hello'), true)

    expect(RawSession.status(await raw.next(1, [FrameType.HEADERS, FrameType.RST_STREAM]))).toBe(200)
  })

  it('answers a well-formed GET through node:http2 with 200 and ends the stream with END_STREAM', async () => {
    const answer = await get(holder.served, '/hello')

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('hello')
    expect(answer.end).toEqual({ kind: 'end' })
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.2 field names over %s', transport => {
  const holder = serving(transport)

  it('sends a response field set as X-Custom as the lowercase x-custom', async () => {
    const answer = await get(holder.served, '/x-custom')

    expect(answer.status).toBe(200)
    expect(answer.headers['x-custom']).toBe('yes')
    expect(names(answer).filter(name => name !== name.toLowerCase())).toEqual([])
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.2.1 field validity over %s', transport => {
  const holder = serving(transport)

  it('ends a request with an uppercase field name without reaching its handler', async () => {
    await expectMalformed(holder.served, requestFields(holder.served, 'GET', '/hello', [['X-Upper', 'a']]))
  })

  const INVALID_VALUES = [
    ['a CR LF', 'a\r\nb: c'],
    ['a NUL', 'a\0b'],
    ['a leading space', ' a'],
    ['a trailing space', 'a '],
    ['a leading tab', '\ta'],
    ['a trailing tab', 'a\t'],
  ]

  // A request refused, or one served without the field: either way the field never reaches the application.
  it.each(INVALID_VALUES)('never shows the handler a field whose value has %s, and serves on', async (_, value) => {
    const raw = await RawSession.connect(holder.served)
    raw.headers(1, requestFields(holder.served, 'GET', '/x-value', [['x-value', value]]), true)
    const frames = await streamFrames(raw, 1)

    const body = Buffer.concat(frames.filter(found => found.type === FrameType.DATA).map(found => found.payload))
    expect(['', 'false']).toContain(body.toString())
    await expectServesOn(raw, holder.served)
  })

  // Fails on Node: docs/.ai/HTTP2_ISSUES.md H2-04. A release that fixes it turns this red: drop the flag then.
  it.each(INVALID_VALUES)(
    'ends a request whose field value has %s with RST_STREAM PROTOCOL_ERROR',
    { fails: ADAPTER === 'node' },
    async (_, value) => {
      const { frame } = await rawAnswer(
        holder.served,
        requestFields(holder.served, 'GET', '/hello', [['x-value', value]]),
      )

      expect(frame.type === FrameType.RST_STREAM ? RawSession.errorCode(frame) : `frame type ${frame.type}`).toBe(
        constants.NGHTTP2_PROTOCOL_ERROR,
      )
    },
  )

  // Fails on Node: docs/.ai/HTTP2_ISSUES.md H2-04. A release that fixes it turns this red: drop the flag then.
  it.each(INVALID_VALUES)(
    'does not reach the handler of a request whose field value has %s',
    { fails: ADAPTER === 'node' },
    async (_, value) => {
      const before = reached
      await rawAnswer(holder.served, requestFields(holder.served, 'GET', '/hello', [['x-value', value]]))

      expect(reached).toBe(before)
    },
  )
})

describe.each(TRANSPORTS)('RFC 9113 §8.2.2 connection-specific fields in a request over %s', transport => {
  const holder = serving(transport)

  it.each(CONNECTION_SPECIFIC)('ends a request carrying %s: %s without reaching its handler', async (name, value) => {
    await expectMalformed(holder.served, requestFields(holder.served, 'GET', '/hello', [[name, value]]))
  })

  it('accepts te: trailers, the one value the RFC allows', async () => {
    const raw = await RawSession.connect(holder.served)
    raw.headers(1, requestFields(holder.served, 'GET', '/hello', [['te', 'trailers']]), true)

    expect(RawSession.status(await raw.next(1, [FrameType.HEADERS, FrameType.RST_STREAM]))).toBe(200)
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.2.2 connection-specific fields in a response over %s', transport => {
  const holder = serving(transport)
  const forbidden = new Set(CONNECTION_SPECIFIC.map(([name]) => name))

  it.each(CONNECTION_SPECIFIC)('leaves %s off a response whose handler set it with ctx.header', async (name, value) => {
    const answer = await get(holder.served, `/set-field?name=${name}&value=${value}`)

    expect(answer.status).toBe(200)
    expect(names(answer).filter(field => forbidden.has(field))).toEqual([])
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it.each(CONNECTION_SPECIFIC)('leaves %s off a returned Response that carries it', async (name, value) => {
    const answer = await get(holder.served, `/response-field?name=${name}&value=${value}`)

    expect(answer.status).toBe(200)
    expect(names(answer).filter(field => forbidden.has(field))).toEqual([])
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it('leaves off a returned Response the connection field and the field it names', async () => {
    const answer = await get(holder.served, '/response-named')

    expect(answer.status).toBe(200)
    expect(names(answer).filter(field => field === 'connection' || field === 'x-foo')).toEqual([])
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it('leaves them off an answer an error handler wrote', async () => {
    const answer = await get(holder.served, '/handled')

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('handled')
    expect(names(answer).filter(field => forbidden.has(field))).toEqual([])
    expect(answer.end).toEqual({ kind: 'end' })
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.2.3 cookie fields over %s', transport => {
  const holder = serving(transport)

  it('reads two cookie fields as one cookie jar', async () => {
    const answer = await get(holder.served, '/cookies', { cookie: ['a=1', 'b=2'] })

    expect(answer.status).toBe(200)
    expect((json(answer) as { cookies: unknown }).cookies).toEqual({ a: '1', b: '2' })
  })

  it('joins two cookie fields with "; " on the request the handler sees', async () => {
    const answer = await get(holder.served, '/cookies', { cookie: ['a=1', 'b=2'] })

    expect((json(answer) as { joined: unknown }).joined).toBe('a=1; b=2')
  })

  it('sends two ctx.cookie calls as two separate set-cookie fields', async () => {
    const answer = await get(holder.served, '/set-cookies')

    expect(answer.status).toBe(200)
    expect(answer.headers['set-cookie']).toHaveLength(2)
    expect(answer.headers['set-cookie']![0]!.startsWith('a=1')).toBe(true)
    expect(answer.headers['set-cookie']![1]!.startsWith('b=2')).toBe(true)
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.3.1 request pseudo-header fields over %s', transport => {
  const holder = serving(transport)

  it('shows the handler no field whose name starts with a colon', async () => {
    const answer = await get(holder.served, '/headers')
    const seen = json(answer) as { all: Record<string, string> }

    expect(answer.status).toBe(200)
    expect(Object.keys(seen.all).filter(name => name.startsWith(':'))).toEqual([])
  })

  it('reads :path as no request field', async () => {
    const answer = await get(holder.served, '/headers')

    expect((json(answer) as { path: unknown }).path).toBe(null)
  })

  it('accepts a plain request on a route whose headers schema allows no additional property', async () => {
    const answer = await get(holder.served, '/strict')

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('strict')
  })

  it('reports the request url as path and query, and the scheme and authority the connection carried', async () => {
    const answer = await get(holder.served, '/probe?q=1')

    expect(answer.status).toBe(200)
    expect(json(answer)).toEqual({
      url: '/probe?q=1',
      rawURL: `${holder.served.origin}/probe?q=1`,
      protocol: scheme(transport),
      host: authority(holder.served),
    })
  })

  it('takes the host from :authority when the request has no host field', async () => {
    const answer = await get(holder.served, '/probe', { ':authority': 'api.example:8443' })

    expect((json(answer) as { host: unknown }).host).toBe('api.example:8443')
  })

  it('takes :authority as the host when a host field names another authority, or Bun refuses the request', async () => {
    const answer = await get(holder.served, '/authority', { ':authority': 'right.example', host: 'wrong.example' })

    if (ADAPTER === 'bun') {
      // Bun treats the request as malformed itself, as RFC 9113 §8.3.1 says a server should.
      expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_PROTOCOL_ERROR })
      return
    }
    expect(answer.status).toBe(200)
    expect(json(answer)).toEqual({
      host: 'right.example',
      header: 'right.example',
      all: 'right.example',
      rawURL: 'right.example',
      rawHeader: 'right.example',
    })
  })

  it('reads host from :authority on a route with a headers schema', async () => {
    const answer = await get(holder.served, '/schema-host')

    expect(answer.status).toBe(200)
    expect(json(answer)).toEqual({ header: authority(holder.served), host: authority(holder.served) })
  })

  describe('a malformed request', () => {
    const without = (name: string) => (fields: [string, string][]) => fields.filter(([field]) => field !== name)

    it.each([
      ['has no :method', without(':method')],
      ['has no :path', without(':path')],
      ['has no :scheme', without(':scheme')],
      [
        'has an empty :path',
        (fields: [string, string][]) => fields.map(([n, v]) => [n, n === ':path' ? '' : v] as [string, string]),
      ],
      [
        'has :path twice',
        (fields: [string, string][]) => [
          ...fields.slice(0, 3),
          [':path', '/hello'] as [string, string],
          ...fields.slice(3),
        ],
      ],
      [
        'has a pseudo-header field after a regular field',
        (fields: [string, string][]) => [fields[0]!, ['x-a', 'b'] as [string, string], ...fields.slice(1)],
      ],
      [
        'has an unknown pseudo-header field :foo',
        (fields: [string, string][]) => [...fields.slice(0, 4), [':foo', 'bar'] as [string, string]],
      ],
      [
        'has the response pseudo-header field :status',
        (fields: [string, string][]) => [...fields.slice(0, 4), [':status', '200'] as [string, string]],
      ],
    ])('ends a request that %s without reaching its handler', async (_, change) => {
      await expectMalformed(holder.served, change(requestFields(holder.served, 'GET', '/hello')))
    })
  })
})

/** The status line of what a plain HTTP/1.1 server answers to `OPTIONS * HTTP/1.1`. */
async function http1OptionsStar(port: number): Promise<number> {
  const socket = netConnect({ host: '127.0.0.1', port })
  const received = await new Promise<string>((resolve, reject) => {
    let text = ''
    socket.on('data', chunk => (text += chunk.toString('latin1')))
    socket.on('error', reject)
    socket.on('close', () => resolve(text))
    socket.write('OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
  })
  return Number(/^HTTP\/1\.1 (\d{3})/.exec(received)?.[1])
}

describe.each(TRANSPORTS)('RFC 9113 §8.3.1 one authority for CSRF over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.use(csrf()).mount(new Router('/').post('/form').handler(() => 'ok')),
    )
  })
  afterAll(() => served.close())

  const post = (fields: Record<string, string>) =>
    exchange(open(served), { ':method': 'POST', ':path': '/form', 'content-type': 'text/plain', ...fields }, 'x')

  it('refuses a POST whose Origin matches a host field but not :authority', async () => {
    const answer = await post({
      ':authority': 'right.example',
      host: 'wrong.example',
      origin: `${scheme(transport)}://wrong.example`,
    })

    if (ADAPTER === 'bun') {
      expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_PROTOCOL_ERROR })
      return
    }
    expect(answer.status).toBe(403)
  })

  it('accepts a POST whose Origin matches :authority, though a host field names another authority', async () => {
    const answer = await post({
      ':authority': 'right.example',
      host: 'wrong.example',
      origin: `${scheme(transport)}://right.example`,
    })

    if (ADAPTER === 'bun') {
      expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_PROTOCOL_ERROR })
      return
    }
    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('ok')
  })

  it('accepts a POST whose Origin matches :authority when no host field is sent', async () => {
    const answer = await post({ ':authority': 'right.example', origin: `${scheme(transport)}://right.example` })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('ok')
  })
})

describe.each(TRANSPORTS)('RFC 9110 §7.1 OPTIONS * over %s', transport => {
  const holder = serving(transport)

  it('ends the stream of an OPTIONS request with :path *', async () => {
    const answer = await exchange(open(holder.served), { ':method': 'OPTIONS', ':path': '*' }, undefined, {
      endStream: true,
    })

    expect(answer.end).toEqual({ kind: 'end' })
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-04. A release that fixes it turns this red: drop the flag then.
  it('answers OPTIONS with :path * as it answers OPTIONS * over HTTP/1.1', { fails: ADAPTER === 'bun' }, async () => {
    const plain = await serveHTTP1(app => app.mount(...routes()))
    let expected: number
    try {
      expected = await http1OptionsStar(Number(new URL(plain.origin).port))
    } finally {
      await plain.close()
    }

    const answer = await exchange(open(holder.served), { ':method': 'OPTIONS', ':path': '*' }, undefined, {
      endStream: true,
    })

    expect(answer.status).toBe(expected)
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.5 the CONNECT method over %s', transport => {
  it('answers a CONNECT carrying only :method and :authority, and the server still closes', async () => {
    const served = await serveHTTP2(transport, configure)
    const session = open(served)
    const answer = await exchange(session, { ':method': 'CONNECT', ':authority': 'example.com:443' }, undefined, {
      endStream: true,
    })

    // Node refuses a CONNECT nothing listens for with 405 itself. Bun hands it to the application, whose router has
    // no route for it.
    expect(answer.status).toBe(ADAPTER === 'bun' ? 404 : 405)
    expect(answer.end).toEqual({ kind: 'end' })
    expect((await get(served, '/hello')).status).toBe(200)
    await expect(served.close()).resolves.toBeUndefined()
  })
})

describe('RFC 9110 §7.6.1 a trusted proxy over h2c', () => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2('h2c', app => {
      app.server(() => ({ trustProxy: true }))
      configure(app)
    })
  })
  afterAll(() => served.close())

  it('takes the host and the protocol from x-forwarded-host and x-forwarded-proto', async () => {
    const answer = await get(served, '/probe', { 'x-forwarded-host': 'api.example', 'x-forwarded-proto': 'https' })

    expect(answer.status).toBe(200)
    expect(json(answer)).toMatchObject({ host: 'api.example', protocol: 'https' })
  })
})
