import { constants, type ClientHttp2Session, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http2'

import { Byte, KiB } from '@caffeinejs/std/bytes'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  Attachment,
  Catch,
  ErrHTTP,
  ErrHTTPUnauthorized,
  Router,
  type ActionResult,
  type ErrorHandler,
  type IContext,
} from '../../index.js'
import { on } from '../../platform/runtime.testkit.js'
import { closeAll, exchange, open } from './client.js'
import { answerFrames, closeAllRaw, Flag, FrameType, RawSession, requestFields, streamFrames } from './frames.js'
import { serveHTTP2, TRANSPORTS, type Served } from './serve.js'

/**
 * What RFC 9113 (HTTP/2) and RFC 9110 (HTTP semantics) ask of a server that answers messages over HTTP/2, one
 * `describe` per section, each `it` naming the requirement it checks: how HEAD, 204, 205 and 304 end, how an
 * `Expect: 100-continue` is answered, how a request is framed, what a server does with a message whose length lies, and
 * what an incomplete response looks like on the wire. Each describe runs over TLS with ALPN (`h2`) and over cleartext
 * with prior knowledge (`h2c`).
 */

afterEach(() => {
  closeAll()
  closeAllRaw()
})

/** The GET that proves `session`, which refused a request, still serves. */
async function expectServing(session: ClientHttp2Session): Promise<void> {
  const answer = await exchange(session, { ':path': '/hello' }, undefined, { endStream: true })

  expect(answer.status).toBe(200)
  expect(answer.body.toString()).toBe('hello')
  expect(answer.end).toEqual({ kind: 'end' })
}

describe.each(TRANSPORTS)('RFC 9110 §9.3.2 HEAD over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/hello').handler(() => 'hello')
      routes.get('/stream').handler(
        () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('streamed'))
              controller.close()
            },
          }),
      )
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  it('answers GET /hello with 200 and its body, the control for HEAD', async () => {
    const answer = await exchange(open(served), { ':path': '/hello' }, undefined, { endStream: true })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('hello')
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it('answers HEAD with the GET status and no DATA frame, ending the stream with END_STREAM', async () => {
    const answer = await exchange(open(served), { ':method': 'HEAD', ':path': '/hello' }, undefined, {
      endStream: true,
    })

    expect(answer.status).toBe(200)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'HEAD', '/hello'))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })

  it('sends the content-type and content-length a GET of the same route sends', async () => {
    const session = open(served)
    const get = await exchange(session, { ':path': '/hello' }, undefined, { endStream: true })
    const head = await exchange(session, { ':method': 'HEAD', ':path': '/hello' }, undefined, { endStream: true })

    expect(get.headers['content-length']).toBe('5')
    expect(head.headers['content-type']).toBe(get.headers['content-type'])
    expect(head.headers['content-length']).toBe(get.headers['content-length'])
  })

  it('sends no DATA frame for the HEAD of a streamed route', async () => {
    const answer = await exchange(open(served), { ':method': 'HEAD', ':path': '/stream' }, undefined, {
      endStream: true,
    })

    expect(answer.status).toBe(200)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'HEAD', '/stream'))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })
})

describe.each(TRANSPORTS)('RFC 9110 §15.3.5, §15.4.5 and §15.3.6 responses without content over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/no-content').handler(ctx => {
        ctx.status(204)
      })
      routes.get('/no-content-with-length').handler(ctx => {
        ctx.status(204).headers({ 'content-length': '5', 'content-type': 'text/plain' })
      })
      routes.get('/no-content-with-body').handler(ctx => ctx.status(204).body('not allowed'))
      routes.get('/reset-content').handler(ctx => {
        ctx.status(205)
      })
      routes.get('/reset-content-with-body').handler(ctx => ctx.status(205).body('not allowed'))
      routes.get('/file').handler(() => Attachment(new Blob(['hello']), { name: 'hello.txt', etag: '"v1"' }))
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  const get = (path: string, extra: OutgoingHttpHeaders = {}) =>
    exchange(open(served), { ':path': path, ...extra }, undefined, { endStream: true })

  it('answers 204 with no DATA frame', async () => {
    const answer = await get('/no-content')

    expect(answer.status).toBe(204)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'GET', '/no-content'))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })

  // Skipped on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-01: Bun's node:http2 client reports a content-length the server did not send
  it.skipIf(on('bun'))('answers 204 with no content-length', async () => {
    const answer = await get('/no-content')

    expect(answer.status).toBe(204)
    expect(answer.headers['content-length']).toBe(undefined)
  })

  // Skipped on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-01: Bun's node:http2 client reports a content-length the server did not send
  it.skipIf(on('bun'))(
    'ends a 204 whose handler set a content-length, and sends neither it nor a content-type',
    async () => {
      const answer = await get('/no-content-with-length')

      expect(answer.end).toEqual({ kind: 'end' })
      expect(answer.status).toBe(204)
      expect(answer.headers['content-length']).toBe(undefined)
      expect(answer.headers['content-type']).toBe(undefined)
    },
  )

  it('sends no DATA frame for a 204 whose handler gave a body', async () => {
    const answer = await get('/no-content-with-body')

    expect(answer.status).toBe(204)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'GET', '/no-content-with-body'))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })

  it('answers 304 to a matching If-None-Match with no DATA frame', async () => {
    const fresh = await get('/file')
    const answer = await get('/file', { 'if-none-match': '"v1"' })

    expect(fresh.status).toBe(200)
    expect(fresh.headers.etag).toBe('"v1"')
    expect(answer.status).toBe(304)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'GET', '/file', [['if-none-match', '"v1"']]))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })

  it('answers 205 with an empty body', async () => {
    const answer = await get('/reset-content')

    expect(answer.status).toBe(205)
    expect(answer.body.length).toBe(0)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'GET', '/reset-content'))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })

  it('sends no DATA frame for a 205 whose handler gave a body', async () => {
    const answer = await get('/reset-content-with-body')

    expect(answer.status).toBe(205)
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'GET', '/reset-content-with-body'))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })
})

/** What an `Expect: 100-continue` request saw: its events in order, and the answer. */
interface ContinueExchange {
  events: ('continue' | 'response')[]
  status: number
  body: string
}

/**
 * Sends `headers` and writes `body` only once the stream emits `continue`, as RFC 9110 §10.1.1 asks of a client. A
 * client that never gets the 100 closes the stream after the final response.
 */
function exchangeAfterContinue(
  session: ClientHttp2Session,
  headers: OutgoingHttpHeaders,
  body: Uint8Array,
  events: ContinueExchange['events'] = [],
): Promise<ContinueExchange> {
  return new Promise(resolve => {
    const stream = session.request({ ...headers, expect: '100-continue' }, { endStream: false })
    const chunks: Buffer[] = []
    let status = 0

    stream.on('continue', () => {
      events.push('continue')
      stream.end(body)
    })
    stream.on('response', received => {
      events.push('response')
      status = Number(received[':status'])
    })
    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.on('end', () => {
      if (!stream.closed) {
        stream.close()
      }
    })
    stream.on('error', () => undefined)
    stream.on('close', () => resolve({ events, status, body: Buffer.concat(chunks).toString() }))
  })
}

/** Resolves once every frame the server sent on `session` before it has arrived: frames keep their order. */
function pingRoundTrip(session: ClientHttp2Session): Promise<void> {
  return new Promise((resolve, reject) => {
    session.ping(err => (err ? reject(err) : resolve()))
  })
}

describe.each(TRANSPORTS)('RFC 9110 §10.1.1 Expect: 100-continue over HTTP/2 (RFC 9113 §8.1) over %s', transport => {
  let served: Served
  let started = Promise.withResolvers<void>()
  let held = Promise.withResolvers<void>()
  const PING = Buffer.from('ping')
  const plain = (path: string): OutgoingHttpHeaders => ({
    ':method': 'POST',
    ':path': path,
    'content-type': 'text/plain',
    'content-length': '4',
  })

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/hello').handler(() => 'hello')
      routes.post('/parsed').handler(() => 'parsed')
      routes
        .post('/guarded')
        .onRequest(() => {
          throw new ErrHTTPUnauthorized()
        })
        .handler(() => 'never')
      routes
        .post('/late')
        .body('buffer')
        .onRequest(async () => {
          started.resolve()
          await held.promise
        })
        .handler(ctx => `read:${(ctx.req.body() as Uint8Array).byteLength}`)
      routes
        .post('/ignore')
        .body('stream')
        .handler(() => 'ignored')
      routes
        .post('/pipe')
        .onRequest(ctx => {
          ctx.status(200).body(ctx.req.raw.body)
        })
        .handler(() => 'never')
      routes
        .post('/stream')
        .body('stream')
        .handler(async ctx => `read:${await new Response(ctx.req.body() as ReadableStream<Uint8Array>).text()}`)
      routes
        .post('/echo')
        .body('buffer')
        .handler(ctx => `read:${new TextDecoder().decode(ctx.req.body() as Uint8Array)}`)
      routes
        .post('/limited')
        .body('buffer')
        .bodyLimit(1 * KiB)
        .handler(ctx => `read:${(ctx.req.body() as Uint8Array).byteLength}`)
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  it('sends one 100 before the final response, and reads the body written after it', async () => {
    const answer = await exchangeAfterContinue(
      open(served),
      { ':method': 'POST', ':path': '/echo', 'content-type': 'text/plain', 'content-length': '5' },
      Buffer.from('hello'),
    )

    expect(answer.events).toEqual(['continue', 'response'])
    expect(answer.status).toBe(200)
    expect(answer.body).toBe('read:hello')
  })

  /** Requests answered before anything reads their body: the status each gets. */
  const unread = (): [string, OutgoingHttpHeaders, Uint8Array, number][] => [
    [
      '413 when bodyLimit is below the declared content-length',
      { ':method': 'POST', ':path': '/limited', 'content-type': 'text/plain', 'content-length': String(2 * KiB) },
      Buffer.alloc(2 * KiB, 'x'),
      413,
    ],
    ['404 to a request for no route', plain('/nowhere'), PING, 404],
    ['415 to a body with no content-type', { ':method': 'POST', ':path': '/parsed', 'content-length': '4' }, PING, 415],
    ['401 from an onRequest hook', plain('/guarded'), PING, 401],
    ['200 from a stream route that reads no body', plain('/ignore'), PING, 200],
  ]

  it.each(unread())('answers %s, and serves on, on the same connection', async (_, headers, body, status) => {
    const session = open(served)
    const answer = await exchangeAfterContinue(session, headers, body)

    expect(answer.status).toBe(status)
    await expectServing(session)
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-06. A release that fixes it turns this red: drop the flag then.
  it.each(unread())('answers %s with no 100', { fails: on('bun') }, async (_, headers, body) => {
    const answer = await exchangeAfterContinue(open(served), headers, body)

    expect(answer.events).toEqual(['response'])
  })

  it('reads the body of a route whose onRequest hook held it', async () => {
    started = Promise.withResolvers<void>()
    held = Promise.withResolvers<void>()
    const exchanged = exchangeAfterContinue(open(served), plain('/late'), PING)
    await started.promise
    held.resolve()

    const answer = await exchanged
    expect(answer.events).toEqual(['continue', 'response'])
    expect(answer.status).toBe(200)
    expect(answer.body).toBe('read:4')
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-06. A release that fixes it turns this red: drop the flag then.
  it('sends no 100 while the onRequest hook runs, before the body is read', { fails: on('bun') }, async () => {
    started = Promise.withResolvers<void>()
    held = Promise.withResolvers<void>()
    const session = open(served)
    const events: ContinueExchange['events'] = []
    const exchanged = exchangeAfterContinue(session, plain('/late'), PING, events)

    try {
      await started.promise
      await pingRoundTrip(session)
      expect(events).toEqual([])
    } finally {
      held.resolve()
      await exchanged
    }
  })

  it("sends the 100 to a hook that hands ctx.req.raw's unread body to its answer", async () => {
    const answer = await exchangeAfterContinue(open(served), plain('/pipe'), PING)

    expect(answer.events).toEqual(['continue', 'response'])
    expect(answer.status).toBe(200)
    expect(answer.body).toBe('ping')
  })

  it('sends the 100 when a stream route reads its body', async () => {
    const answer = await exchangeAfterContinue(open(served), plain('/stream'), PING)

    expect(answer.events).toEqual(['continue', 'response'])
    expect(answer.status).toBe(200)
    expect(answer.body).toBe('read:ping')
  })

  it('sends no 100 to a request that did not ask for one', async () => {
    const answer = await exchange(open(served), plain('/echo'), PING)

    expect(answer.informational).toEqual([])
    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('read:ping')
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.1 request framing over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/hello').handler(() => 'hello')
      routes
        .post('/echo')
        .body('buffer')
        .handler(ctx => `read:${new TextDecoder().decode(ctx.req.body() as Uint8Array)}`)
      routes.get('/te').handler(ctx => `te:${ctx.req.header('te')}`)
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  it('reads a POST whose HEADERS frame carries END_STREAM as an empty body', async () => {
    const answer = await exchange(open(served), { ':method': 'POST', ':path': '/echo' }, undefined, {
      endStream: true,
    })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('read:')
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it('reads a request whose trailing HEADERS follow its DATA to its end', async () => {
    const answer = await exchange(
      open(served),
      { ':method': 'POST', ':path': '/echo', 'content-type': 'text/plain' },
      'payload',
      {
        trailers: { 'x-checksum': 'abc123' },
      },
    )

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('read:payload')
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it('accepts te: trailers, the one value RFC 9113 §8.2.2 allows', async () => {
    const answer = await exchange(open(served), { ':path': '/te', te: 'trailers' }, undefined, { endStream: true })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('te:trailers')
    expect(answer.end).toEqual({ kind: 'end' })
  })
})

describe.each(TRANSPORTS)('RFC 9113 §8.1.1 content-length and DATA must agree over %s', transport => {
  let served: Served
  let completed = 0

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/hello').handler(() => 'hello')
      routes
        .post('/echo')
        .body('buffer')
        .handler(ctx => {
          const text = new TextDecoder().decode(ctx.req.body() as Uint8Array)
          completed += 1
          return `read:${text}`
        })
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  it('answers a control POST whose content-length matches its DATA with 200', async () => {
    const before = completed
    const answer = await exchange(
      open(served),
      { ':method': 'POST', ':path': '/echo', 'content-type': 'text/plain', 'content-length': '5' },
      'hello',
    )

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('read:hello')
    expect(completed).toBe(before + 1)
  })

  it('refuses a request whose content-length is larger than the DATA sent, without completing its handler', async () => {
    const before = completed
    const session = open(served)
    const answer = await exchange(
      session,
      { ':method': 'POST', ':path': '/echo', 'content-type': 'text/plain', 'content-length': '10' },
      'hello',
    )

    expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_PROTOCOL_ERROR })
    expect(completed).toBe(before)
    await expectServing(session)
  })

  /** A POST that declares 3 bytes and sends 11, on `session`. */
  const overrun = (session: ClientHttp2Session) =>
    exchange(
      session,
      { ':method': 'POST', ':path': '/echo', 'content-type': 'text/plain', 'content-length': '3' },
      'hello world',
    )

  it('does not complete the handler of a request whose DATA overruns its content-length', async () => {
    const before = completed
    await overrun(open(served))

    expect(completed).toBe(before)
  })

  // Fails on Node: docs/.ai/HTTP2_ISSUES.md H2-05. A release that fixes it turns this red: drop the flag then.
  it(
    'ends the stream of a request whose DATA overruns its content-length with RST_STREAM PROTOCOL_ERROR',
    { fails: on('node') },
    async () => {
      const answer = await overrun(open(served))

      expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_PROTOCOL_ERROR })
    },
  )

  // Fails on Node: docs/.ai/HTTP2_ISSUES.md H2-05. A release that fixes it turns this red: drop the flag then.
  it(
    'serves on, on the same connection, after a request whose DATA overruns its content-length',
    { fails: on('node') },
    async () => {
      const session = open(served)
      await overrun(session)

      await expectServing(session)
    },
  )
})

// "A server can send a complete response prior to the client sending an entire request … the server MAY request that
// the client abort transmission of a request without error by sending a RST_STREAM with an error code of NO_ERROR
// after sending a complete response (i.e., a frame with the END_STREAM flag set)." The server answers early, then reads
// on what the client still sends, as over HTTP/1.1: a reset there costs some clients the answer they were sent.
describe.each(TRANSPORTS)('RFC 9113 §8.1 a response sent before the request ends over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/hello').handler(() => 'hello')
      routes
        .post('/limited')
        .bodyLimit(10 * Byte)
        .handler(ctx => ctx.req.body())
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  it('answers 413 with END_STREAM while the client is still sending, and serves on', async () => {
    const raw = await RawSession.connect(served)
    raw.headers(1, requestFields(served, 'POST', '/limited', [['content-type', 'text/plain']]), false)
    // Past the limit, and the client's side stays open: it is still sending.
    raw.data(1, new TextEncoder().encode('x'.repeat(11)), false)

    const frames = await streamFrames(raw, 1)

    expect(frames[0]!.type).toBe(FrameType.HEADERS)
    expect(RawSession.status(frames[0]!)).toBe(413)
    expect(frames.map(frame => frame.type)).not.toContain(FrameType.RST_STREAM)

    // The client ends its upload, and the connection serves on.
    raw.data(1, new TextEncoder().encode('rest'), true)
    raw.headers(3, requestFields(served, 'GET', '/hello'), true)
    expect(RawSession.status(await raw.next(3, [FrameType.HEADERS]))).toBe(200)

    if (on('bun')) {
      // Bun asks the client to stop sending once its answer is whole, as RFC 9113 §8.1 lets a server: RST_STREAM
      // with NO_ERROR, after END_STREAM.
      expect(RawSession.errorCode(await raw.next(1, [FrameType.RST_STREAM]))).toBe(constants.NGHTTP2_NO_ERROR)
      return
    }
    // Node reads the rest on. Frames arrive in order: a reset of stream 1 would be here by now. With none, the read
    // fails once it is closed.
    raw.close()
    await expect(raw.next(1, [FrameType.RST_STREAM])).rejects.toThrow('The connection closed before the frame arrived')
  })
})

describe.each(TRANSPORTS)('RFC 9110 §6.1 and §8.6 an incomplete response is not a complete one over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/hello').handler(() => 'hello')
      // The first chunk is read before the stream errors, so the head and one chunk are on the wire already.
      routes.get('/errors-after-chunk').handler(() => {
        let pulls = 0
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1
            if (pulls === 1) {
              controller.enqueue(new TextEncoder().encode('chunk'))
            } else {
              controller.error(new Error('the source failed'))
            }
          },
        })
      })
      routes.get('/short-length').handler(ctx => {
        ctx.header('content-length', '10')
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('short'))
            controller.close()
          },
        })
      })
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  it('ends a response stream that errors after its first chunk with RST_STREAM INTERNAL_ERROR, never END_STREAM', async () => {
    const session = open(served)
    const answer = await exchange(session, { ':path': '/errors-after-chunk' }, undefined, { endStream: true })

    expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_INTERNAL_ERROR })
    await expectServing(session)
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-02. A release that fixes it turns this red: drop the flag then.
  it(
    'does not end a response that declares content-length 10 and sends 5 bytes with END_STREAM',
    { fails: on('bun') },
    async () => {
      const answer = await exchange(open(served), { ':path': '/short-length' }, undefined, { endStream: true })

      expect(answer.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_PROTOCOL_ERROR })
    },
  )

  it('serves on, on the same connection, after a response that declares more than it sends', async () => {
    const session = open(served)
    await exchange(session, { ':path': '/short-length' }, undefined, { endStream: true })

    await expectServing(session)
  })
})

describe.each(TRANSPORTS)('RFC 9110 §6.5 response trailers over %s', transport => {
  let served: Served
  let called = 0

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/announces-trailer').handler(ctx => {
        ctx.header('trailer', 'x-checksum')
        return 'hello'
      })
      routes.get('/trailed').handler(ctx => {
        ctx.trailer('x-checksum', p => {
          called += 1
          return String((p as string).length)
        })
        return 'hello'
      })
      app.mount(routes)
    })
  })
  afterAll(() => served.close())

  // Deliberate: `Trailer` is in HOP_BY_HOP (http/core/server/answer.ts), so a handler cannot announce trailers.
  it('drops a Trailer field a handler sets and sends no trailers', async () => {
    const answer = await exchange(open(served), { ':path': '/announces-trailer' }, undefined, { endStream: true })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('hello')
    expect(answer.headers.trailer).toBe(undefined)
    expect(answer.trailers).toBe(undefined)
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it.runIf(on('node'))(
    'sends a trailer the handler set in a trailing HEADERS frame, announced in Trailer',
    async () => {
      called = 0

      const answer = await exchange(open(served), { ':path': '/trailed' }, undefined, { endStream: true })

      expect(answer.status).toBe(200)
      expect(answer.body.toString()).toBe('hello')
      expect(answer.headers.trailer).toBe('x-checksum')
      expect(answer.headers['content-length']).toBe(undefined)
      expect(answer.trailers?.['x-checksum']).toBe('5')
      expect(answer.end).toEqual({ kind: 'end' })
      expect(called).toBe(1)
      const frames = await answerFrames(served, requestFields(served, 'GET', '/trailed'))
      const last = frames.at(-1)
      expect([last?.type, (last?.flags ?? 0) & Flag.END_STREAM]).toEqual([FrameType.HEADERS, Flag.END_STREAM])
    },
  )

  it.runIf(on('bun'))('sends no trailer, announces none and calls nothing under bun()', async () => {
    called = 0

    // bun() accepts ctx.trailer and sends nothing: a web Response has no trailers.
    const answer = await exchange(open(served), { ':path': '/trailed' }, undefined, { endStream: true })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('hello')
    expect(answer.headers.trailer).toBe(undefined)
    expect(answer.trailers).toBe(undefined)
    expect(called).toBe(0)
  })
})

@Catch(ErrHTTP)
class TeapotHandler implements ErrorHandler<ErrHTTP> {
  handle(ctx: IContext, error: ErrHTTP): ActionResult {
    return ctx.status(error.statusCode).body({ handled: true, message: error.message })
  }
}

describe.each(TRANSPORTS)('RFC 9110 §15.5.19 an error answers through the configured handler over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => {
      const routes = new Router('/')
      routes.get('/teapot').handler(() => {
        throw new ErrHTTP(418, 'short and stout')
      })
      app.errorHandling(e => e.globalHandlers(TeapotHandler)).mount(routes)
    })
  })
  afterAll(() => served.close())

  it('answers an ErrHTTP 418 thrown before the head with 418 and the handler body', async () => {
    const answer = await exchange(open(served), { ':path': '/teapot' }, undefined, { endStream: true })
    const headers: IncomingHttpHeaders = answer.headers

    expect(answer.status).toBe(418)
    expect(headers['content-type']).toMatch(/^application\/json/)
    expect(JSON.parse(answer.body.toString())).toEqual({ handled: true, message: 'short and stout' })
    expect(answer.end).toEqual({ kind: 'end' })
  })
})
