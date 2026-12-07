import { gunzipSync, gzipSync } from 'node:zlib'

import { KiB } from '@caffeinejs/std/bytes'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { Attachment } from '../../core/attachment/index.js'
import { compression, decompression } from '../../core/compress/index.js'
import { cors } from '../../core/cors/index.js'
import { multipart, multipartBody } from '../../core/multipart/index.js'
import { encode, field, file } from '../../core/multipart/multipart.testkit.js'
import { Router } from '../../index.js'
import { ADAPTER } from '../../platform/node.testkit.js'
import { closeAll, exchange, open, type Exchange } from './client.js'
import { answerFrames, Flag, FrameType, requestFields } from './frames.js'
import { serveHTTP1, serveHTTP2, TRANSPORTS, type Served } from './serve.js'

/**
 * What the HTTP semantics RFC (RFC 9110), RFC 7578 and the Fetch standard ask of the features a server offers on top
 * of HTTP, once they are carried over HTTP/2, one `describe` per section, each `it` naming the requirement it checks.
 * Each describe runs over TLS with ALPN (`h2`) and over cleartext with prior knowledge (`h2c`), and reads what the
 * client observes on the stream: the header fields, the DATA frames and how the stream ended.
 */

afterEach(() => {
  closeAll()
})

const TEXT = 'The quick brown fox jumps over the lazy dog. '.repeat(200)
const SOURCE = Buffer.from(TEXT)

/** A GET of `path` that sends END_STREAM with its HEADERS. */
function get(served: Served, path: string, headers: Record<string, string> = {}): Promise<Exchange> {
  return exchange(open(served), { ':path': path, ...headers }, undefined, { endStream: true })
}

/** The elements of a list-valued field, lowercased: what a recipient reads of `Vary` (RFC 9110 §5.6.1). */
function listOf(value: string | string[] | undefined): string[] {
  return (Array.isArray(value) ? value.join(',') : (value ?? ''))
    .split(',')
    .map(element => element.trim().toLowerCase())
    .filter(element => element !== '')
}

describe.each(TRANSPORTS)('RFC 9110 §8.4 content coding of a response over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.use(compression()).mount(
        new Router('/')
          .get('/whole')
          .handler(ctx => {
            ctx.header('content-type', 'text/plain; charset=utf-8')
            return TEXT
          })
          .get('/streamed')
          .handler(ctx => {
            ctx.header('content-type', 'text/plain; charset=utf-8')
            const chunks = SOURCE.subarray(0, SOURCE.length)
            let offset = 0
            return new ReadableStream<Uint8Array>({
              pull(controller) {
                if (offset >= chunks.length) {
                  controller.close()
                  return
                }
                controller.enqueue(chunks.subarray(offset, offset + 1 * KiB))
                offset += 1 * KiB
              },
            })
          }),
      ),
    )
  })
  afterAll(() => served.close())

  it('answers a whole body with content-encoding gzip and a content-length of the bytes received', async () => {
    const answer = await get(served, '/whole', { 'accept-encoding': 'gzip' })

    expect(answer.status).toBe(200)
    expect(answer.headers['content-encoding']).toBe('gzip')
    expect(answer.headers['content-length']).toBe(String(answer.body.length))
    expect(answer.end).toEqual({ kind: 'end' })
    expect(gunzipSync(answer.body).equals(SOURCE)).toBe(true)
  })

  it('answers a streamed body with content-encoding gzip and no content-length, decoding to the source', async () => {
    const answer = await get(served, '/streamed', { 'accept-encoding': 'gzip' })

    expect(answer.status).toBe(200)
    expect(answer.headers['content-encoding']).toBe('gzip')
    expect(answer.headers['content-length']).toBe(undefined)
    expect(answer.end).toEqual({ kind: 'end' })
    expect(gunzipSync(answer.body).equals(SOURCE)).toBe(true)
  })

  it('varies a coded answer on accept-encoding', async () => {
    const answer = await get(served, '/whole', { 'accept-encoding': 'gzip' })

    expect(listOf(answer.headers.vary)).toEqual(['accept-encoding'])
  })
})

describe.each(TRANSPORTS)('RFC 9110 §14 range requests over %s', transport => {
  const BYTES = new Uint8Array(4 * KiB).map((_, index) => index % 251)
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.mount(new Router('/').get('/file').handler(() => Attachment(BYTES, { name: 'data.bin', etag: '"v1"' }))),
    )
  })
  afterAll(() => served.close())

  it('answers a satisfiable range with 206, a content-range and exactly the bytes asked for', async () => {
    const answer = await get(served, '/file', { range: 'bytes=0-9' })

    expect(answer.status).toBe(206)
    expect(answer.headers['content-range']).toBe(`bytes 0-9/${BYTES.length}`)
    expect(answer.headers['content-length']).toBe('10')
    expect(answer.body.length).toBe(10)
    expect([...answer.body]).toEqual([...BYTES.subarray(0, 10)])
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it('answers a range that starts past the end with 416 and the current length in a content-range', async () => {
    const answer = await get(served, '/file', { range: `bytes=${BYTES.length + 100}-` })

    expect(answer.status).toBe(416)
    expect(answer.headers['content-range']).toBe(`bytes */${BYTES.length}`)
    expect(answer.end).toEqual({ kind: 'end' })
  })
})

describe.each(TRANSPORTS)('RFC 9110 §13 conditional requests over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.mount(
        new Router('/')
          .get('/doc')
          .handler(() => Attachment(Buffer.from('conditional body'), { name: 'doc.txt', etag: '"v1"' })),
      ),
    )
  })
  afterAll(() => served.close())

  it('answers 200 with the etag, then 304 with no DATA frame to a matching if-none-match', async () => {
    const session = open(served)
    const first = await exchange(session, { ':path': '/doc' }, undefined, { endStream: true })
    expect(first.status).toBe(200)
    expect(first.headers.etag).toBe('"v1"')
    expect(first.body.toString()).toBe('conditional body')

    const second = await exchange(session, { ':path': '/doc', 'if-none-match': first.headers.etag! }, undefined, {
      endStream: true,
    })
    expect(second.status).toBe(304)
    expect(second.headers.etag).toBe('"v1"')
    expect(second.body.length).toBe(0)
    expect(second.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(served, requestFields(served, 'GET', '/doc', [['if-none-match', '"v1"']]))
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })
})

describe.each(TRANSPORTS)('Fetch §3.2 CORS preflight over %s', transport => {
  const ORIGIN = 'https://app.example'
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.use(cors(c => c.origins(ORIGIN))).mount(new Router('/r').post('/').handler(() => 'posted')),
    )
  })
  afterAll(() => served.close())

  it('answers a preflight with 204 and the access-control-allow fields for the origin and method', async () => {
    const answer = await get(served, '/r', {
      ':method': 'OPTIONS',
      origin: ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-a',
    })

    expect(answer.status).toBe(204)
    expect(answer.headers['access-control-allow-origin']).toBe(ORIGIN)
    expect(answer.headers['access-control-allow-methods']).toBe('POST')
    expect(answer.headers['access-control-allow-headers']).toBe('x-a')
    expect(answer.end).toEqual({ kind: 'end' })
    const frames = await answerFrames(
      served,
      requestFields(served, 'OPTIONS', '/r', [
        ['origin', ORIGIN],
        ['access-control-request-method', 'POST'],
        ['access-control-request-headers', 'x-a'],
      ]),
    )
    expect(frames.map(f => [f.type, f.flags & Flag.END_STREAM])).toEqual([[FrameType.HEADERS, Flag.END_STREAM]])
  })

  it('lists origin once in the vary field', async () => {
    const answer = await get(served, '/r', {
      ':method': 'OPTIONS',
      origin: ORIGIN,
      'access-control-request-method': 'POST',
    })

    expect(listOf(answer.headers.vary).filter(element => element === 'origin')).toEqual(['origin'])
  })
})

describe.each(TRANSPORTS)('RFC 9110 §15.5.14 content too large over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.mount(
        new Router('/')
          .post('/limited')
          .bodyLimit(1 * KiB)
          .handler(ctx => ({ read: JSON.stringify(ctx.req.body()).length }))
          .get('/ok')
          .handler(() => 'ok'),
      ),
    )
  })
  afterAll(() => served.close())

  it('answers a body over the route bodyLimit with 413, and the same session answers the next request with 200', async () => {
    const session = open(served)
    const over = JSON.stringify({ s: 'x'.repeat(4 * KiB) })
    const refused = await exchange(
      session,
      { ':method': 'POST', ':path': '/limited', 'content-type': 'application/json' },
      over,
    )
    expect(refused.status).toBe(413)

    const next = await exchange(session, { ':path': '/ok' }, undefined, { endStream: true })
    expect(next.status).toBe(200)
    expect(next.body.toString()).toBe('ok')
    expect(session.destroyed).toBe(false)
  })
})

describe.each(TRANSPORTS)('RFC 7578 multipart/form-data over %s', transport => {
  const BOUNDARY = 'h2-boundary'
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.use(multipart()).mount(
        new Router('/').post('/form').handler(async ctx => {
          const out: unknown[] = []
          for (const [name, value] of (await multipartBody(ctx).formData()).entries() as Iterable<
            [string, string | File]
          >) {
            out.push(
              value instanceof File
                ? [name, { filename: value.name, type: value.type, text: await value.text() }]
                : [name, value],
            )
          }
          return out
        }),
      ),
    )
  })
  afterAll(() => served.close())

  const CONTENT = 'line one\nline two\n'.repeat(50)

  /** Sends a field and a `text/plain` file in three DATA chunks: the status, and what the route read back. */
  async function sendForm(): Promise<{ status: number; read: unknown }> {
    const body = encode([field('title', 'hello'), file('doc', 'notes.txt', CONTENT, 'text/plain')], BOUNDARY)
    const third = Math.ceil(body.length / 3)
    const chunks = [body.subarray(0, third), body.subarray(third, 2 * third), body.subarray(2 * third)]
    expect(chunks.map(chunk => chunk.length).reduce((a, b) => a + b, 0)).toBe(body.length)

    const answer = await exchange(
      open(served),
      { ':method': 'POST', ':path': '/form', 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      chunks,
    )
    return { status: answer.status, read: JSON.parse(answer.body.toString()) }
  }

  it('reads back a field and a file sent in three DATA chunks exactly', async () => {
    const { status, read } = await sendForm()

    expect(status).toBe(200)
    expect(read).toEqual([
      ['title', 'hello'],
      ['doc', { filename: 'notes.txt', type: expect.any(String), text: CONTENT }],
    ])
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-03. A release that fixes it turns this red: drop the flag then.
  it('reads back the media type of a file part as it was sent', { fails: ADAPTER === 'bun' }, async () => {
    const { read } = await sendForm()

    expect((read as [string, { type: string }][])[1][1].type).toBe('text/plain')
  })
})

describe.each(TRANSPORTS)('RFC 9110 §8.4 content coding of a request over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.use(decompression()).mount(new Router('/').post('/echo').handler(ctx => ctx.req.body())),
    )
  })
  afterAll(() => served.close())

  it('reads a gzip request body decoded', async () => {
    const payload = { greeting: 'hello', list: [1, 2, 3] }
    const answer = await exchange(
      open(served),
      { ':method': 'POST', ':path': '/echo', 'content-type': 'application/json', 'content-encoding': 'gzip' },
      gzipSync(JSON.stringify(payload)),
    )

    expect(answer.status).toBe(200)
    expect(JSON.parse(answer.body.toString())).toEqual(payload)
  })
})

describe.each(TRANSPORTS)('RFC 9110 §15.4 redirection over %s', transport => {
  const routes = () =>
    new Router('/').get('/old').handler(ctx => {
      ctx.redirect('/new')
    })
  let served: Served
  let plain: Awaited<ReturnType<typeof serveHTTP1>>
  let plainOrigin: string

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => app.mount(routes()))
    plain = await serveHTTP1(app => app.mount(routes()))
    plainOrigin = plain.origin
  })
  afterAll(async () => {
    await served.close()
    await plain.close()
  })

  it('answers 302 with a location and the body HTTP/1.1 answers with', async () => {
    const h1 = await fetch(`${plainOrigin}/old`, { redirect: 'manual' })
    const h1Body = Buffer.from(await h1.arrayBuffer())

    const answer = await get(served, '/old')

    expect(h1.status).toBe(302)
    expect(answer.status).toBe(302)
    expect(answer.headers.location).toBe('/new')
    expect(answer.headers.location).toBe(h1.headers.get('location'))
    expect(answer.body.equals(h1Body)).toBe(true)
    expect(answer.end).toEqual({ kind: 'end' })
    // A 302 may carry content: Node ends this empty one with a DATA frame of no bytes, Bun ends it on its HEADERS.
    const frames = await answerFrames(served, requestFields(served, 'GET', '/old'))
    expect(frames[0]!.type).toBe(FrameType.HEADERS)
    expect(frames.filter(f => f.type === FrameType.DATA).reduce((bytes, f) => bytes + f.payload.length, 0)).toBe(0)
    expect(frames.filter(f => f.type === FrameType.RST_STREAM || f.type === FrameType.GOAWAY)).toEqual([])
    expect(frames.at(-1)!.flags & Flag.END_STREAM).toBe(Flag.END_STREAM)
  })
})

describe.each(TRANSPORTS)('RFC 9110 §15.6.1 internal server error over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app =>
      app.mount(
        new Router('/')
          .get('/boom')
          .handler(() => {
            throw new Error('boom')
          })
          .get('/ok')
          .handler(() => 'ok'),
      ),
    )
  })
  afterAll(() => served.close())

  it('answers a handler that throws a plain Error with 500, and a second stream on the session with 200', async () => {
    const session = open(served)
    const failed = await exchange(session, { ':path': '/boom' }, undefined, { endStream: true })
    expect(failed.status).toBe(500)
    expect(failed.end).toEqual({ kind: 'end' })

    const next = await exchange(session, { ':path': '/ok' }, undefined, { endStream: true })
    expect(next.status).toBe(200)
    expect(next.body.toString()).toBe('ok')
    expect(session.destroyed).toBe(false)
  })
})
