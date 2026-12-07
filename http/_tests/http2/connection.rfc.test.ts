import { createHash } from 'node:crypto'
import { constants } from 'node:http2'
import { Agent, get } from 'node:https'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

import { KiB, MiB } from '@caffeinejs/std/bytes'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { Router } from '../../index.js'
import { ADAPTER } from '../../platform/node.testkit.js'
import { closeAll, exchange, goaway, open } from './client.js'
import { closeAllRaw, FrameType, RawSession, requestFields } from './frames.js'
import { CERT, serveHTTP2, TRANSPORTS, type Served } from './serve.js'

/**
 * What RFC 9113 (HTTP/2) and RFC 9110 (HTTP semantics) ask of a server that speaks HTTP/2, one `describe` per
 * section, each `it` naming the requirement it checks. Each describe runs over TLS with ALPN (`h2`) and over cleartext
 * with prior knowledge (`h2c`), and opens with a control request that proves the helpers before a malformed one is read.
 */

afterEach(() => {
  closeAll()
  closeAllRaw()
})

describe.each(TRANSPORTS)('RFC 9113 §3 starting HTTP/2 over %s', transport => {
  let served: Served

  beforeAll(async () => {
    served = await serveHTTP2(transport, app => app.mount(new Router('/').get('/hello').handler(() => 'hello')))
  })
  afterAll(() => served.close())

  it('answers GET /hello with 200 and ends the stream with END_STREAM', async () => {
    const session = open(served)
    const answer = await exchange(session, { ':path': '/hello' }, undefined, { endStream: true })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('hello')
    expect(answer.end).toEqual({ kind: 'end' })
  })

  it.runIf(transport === 'h2')('negotiates ALPN h2 over TLS (RFC 9113 §3.2)', async () => {
    const session = open(served)
    await exchange(session, { ':path': '/hello' }, undefined, { endStream: true })

    expect(session.alpnProtocol).toBe('h2')
  })

  it.runIf(transport === 'h2c')('speaks HTTP/2 by prior knowledge without TLS (RFC 9113 §3.3)', async () => {
    const session = open(served)
    await exchange(session, { ':path': '/hello' }, undefined, { endStream: true })

    expect(session.alpnProtocol).toBe('h2c')
  })

  it('answers a well-formed raw request with a HEADERS frame whose :status is 200', async () => {
    const raw = await RawSession.connect(served)
    raw.headers(1, requestFields(served, 'GET', '/hello'), true)

    expect(RawSession.status(await raw.next(1, [FrameType.HEADERS, FrameType.RST_STREAM]))).toBe(200)
  })
})

/** `size` bytes of a pattern that tells a lost, repeated or reordered byte from its neighbours. */
function patterned(size: number): Buffer {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) {
    bytes[i] = i % 251
  }
  return bytes
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The type of each RFC 9113 §4.1 frame in `bytes`, in order. */
function frameTypes(bytes: Buffer): number[] {
  const types: number[] = []
  for (let at = 0; at + 9 <= bytes.length; at += 9 + bytes.readUIntBE(at, 3)) {
    types.push(bytes[at + 3]!)
  }
  return types
}

/** Every byte the server at `served` sends back after `request` is written to a cleartext socket, until it closes. */
function writeCleartext(served: Served, request: string): Promise<Buffer> {
  const url = new URL(served.origin)
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    const socket = netConnect({ host: url.hostname, port: Number(url.port) }, () => socket.write(request))
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('error', reject)
    socket.on('close', () => resolve(Buffer.concat(chunks)))
  })
}

describe('RFC 9113 §3.3 an HTTP/1.1 request to a server that speaks only HTTP/2 over cleartext', () => {
  const REQUEST = 'GET /hello HTTP/1.1\r\nHost: x\r\n\r\n'
  let served: Served
  let reached = 0
  let closed = false

  beforeAll(async () => {
    served = await serveHTTP2('h2c', app =>
      app.mount(
        new Router('/').get('/hello').handler(() => {
          reached += 1
          return 'hello'
        }),
      ),
    )
  })
  afterAll(() => (closed ? undefined : served.close()))

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-05. A release that fixes it turns this red: drop the flag then.
  it('is not answered as HTTP/1.1', { fails: ADAPTER === 'bun' }, async () => {
    const received = await writeCleartext(served, REQUEST)

    expect(received.toString('latin1').startsWith('HTTP/1.1')).toBe(false)
  })

  // Fails on Bun: docs/.ai/HTTP2_ISSUES.md H2-BUN-05. A release that fixes it turns this red: drop the flag then.
  it('sends SETTINGS and GOAWAY, then closes the connection', { fails: ADAPTER === 'bun' }, async () => {
    const received = await writeCleartext(served, REQUEST)

    expect(frameTypes(received)).toEqual([FrameType.SETTINGS, FrameType.GOAWAY])
  })

  it('does not reach the handler of the HTTP/1.1 request', async () => {
    await writeCleartext(served, REQUEST)

    expect(reached).toBe(0)
  })

  // Fails on Node: docs/.ai/HTTP2_ISSUES.md H2-06 (INTERNAL_ERROR), and on Bun: H2-BUN-05 (no GOAWAY, an HTTP/1.1 505). A
  // release that fixes it turns this red: drop the flag then.
  it(
    'treats the invalid connection preface as a connection error of type PROTOCOL_ERROR (RFC 9113 §3.4)',
    { fails: true },
    async () => {
      const received = await writeCleartext(served, REQUEST)

      const goawayAt = 9 + received.readUIntBE(0, 3)
      expect(received[goawayAt + 3]).toBe(FrameType.GOAWAY)
      expect(received.readUInt32BE(goawayAt + 9 + 4)).toBe(constants.NGHTTP2_PROTOCOL_ERROR)
    },
  )

  it('still answers an HTTP/2 request afterwards, and closes', async () => {
    const answer = await exchange(open(served), { ':path': '/hello' }, undefined, { endStream: true })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('hello')
    expect(reached).toBe(1)
    await expect(served.close()).resolves.toBeUndefined()
    closed = true
  })
})

describe('RFC 9113 §3.2 a TLS client that offers only http/1.1', () => {
  describe('to a server that speaks only HTTP/2', () => {
    let served: Served
    let reached = 0

    beforeAll(async () => {
      served = await serveHTTP2('h2', app =>
        app.mount(
          new Router('/').get('/hello').handler(() => {
            reached += 1
            return 'hello'
          }),
        ),
      )
    })
    afterAll(() => served.close())

    it('is refused at the handshake with a no_application_protocol alert (RFC 7301 §3.2)', async () => {
      const url = new URL(served.origin)
      const outcome = await new Promise<string>(resolve => {
        const socket = tlsConnect({ host: url.hostname, port: Number(url.port), ALPNProtocols: ['http/1.1'], ca: CERT })
        socket.on('secureConnect', () => {
          socket.destroy()
          resolve('connected')
        })
        socket.on('error', (error: NodeJS.ErrnoException) => resolve(String(error.code)))
      })

      expect(outcome).toBe('ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL')
      expect(reached).toBe(0)
    })

    it('still answers an HTTP/2 client afterwards', async () => {
      const answer = await exchange(open(served), { ':path': '/hello' }, undefined, { endStream: true })

      expect(answer.status).toBe(200)
      expect(reached).toBe(1)
    })
  })

  describe('to a server with allowHTTP1', () => {
    let served: Served

    beforeAll(async () => {
      served = await serveHTTP2('h2', app => app.mount(new Router('/').get('/hello').handler(() => 'hello')), {
        allowHTTP1: true,
      })
    })
    afterAll(() => served.close())

    it('is answered over HTTP/1.1', async () => {
      const agent = new Agent({ ca: CERT, ALPNProtocols: ['http/1.1'] })
      const answer = await new Promise<{ version: string; status: number | undefined; body: string }>(
        (resolve, reject) => {
          get(`${served.origin}/hello`, { agent }, res => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () =>
              resolve({ version: res.httpVersion, status: res.statusCode, body: Buffer.concat(chunks).toString() }),
            )
          }).on('error', reject)
        },
      ).finally(() => agent.destroy())

      expect(answer).toEqual({ version: '1.1', status: 200, body: 'hello' })
    })

    it('still answers an HTTP/2 client over the same port', async () => {
      const session = open(served)
      const answer = await exchange(session, { ':path': '/hello' }, undefined, { endStream: true })

      expect(session.alpnProtocol).toBe('h2')
      expect(answer.status).toBe(200)
    })
  })
})

describe.each(TRANSPORTS)('RFC 9113 §5.1 streams multiplexed on one connection over %s', transport => {
  const STREAMS = 20
  const ENCODER = new TextEncoder()
  let served: Served
  let arrived = 0
  let allArrived = Promise.withResolvers<void>()
  let sibling = {
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    cancelled: Promise.withResolvers<void>(),
  }

  beforeAll(async () => {
    const routes = new Router('/').vars<{ id: string }>()
    routes.post('/echo').handler(ctx => ctx.req.body())
    routes.post('/state').handler(async ctx => {
      ctx.vars.set('id', ctx.req.header('x-id')!)
      arrived += 1
      if (arrived === STREAMS) {
        allArrived.resolve()
      }
      await allArrived.promise
      return ctx.vars.id
    })
    routes.get('/head-then-tail').handler(() => {
      let headSent = false
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!headSent) {
            headSent = true
            controller.enqueue(ENCODER.encode('head'))
            sibling.started.resolve()
            return
          }
          await sibling.release.promise
          controller.enqueue(ENCODER.encode('tail'))
          controller.close()
        },
      })
    })
    routes.get('/head-then-wait').handler(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(ENCODER.encode('head'))
            return new Promise<void>(() => undefined)
          },
          cancel: () => sibling.cancelled.resolve(),
        }),
    )
    served = await serveHTTP2(transport, app => app.mount(routes))
  })
  afterAll(() => served.close())

  beforeEach(() => {
    arrived = 0
    allArrived = Promise.withResolvers<void>()
    sibling = {
      started: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
      cancelled: Promise.withResolvers<void>(),
    }
  })

  /** Four chunks of stream `index`'s own bytes, each handed over after the other streams' chunks had their turn. */
  async function* chunksOf(index: number): AsyncGenerator<Uint8Array> {
    for (let chunk = 0; chunk < 4; chunk++) {
      yield Buffer.from(`${index}.${chunk};`.repeat(500))
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  it('answers each of 20 concurrent streams that POST interleaved chunks with its own body', async () => {
    const session = open(served)
    const answers = await Promise.all(
      Array.from({ length: STREAMS }, (_, index) =>
        exchange(session, { ':method': 'POST', ':path': '/echo', 'content-type': 'text/plain' }, chunksOf(index)),
      ),
    )

    for (const [index, answer] of answers.entries()) {
      const expected = [0, 1, 2, 3].map(chunk => `${index}.${chunk};`.repeat(500)).join('')
      expect([answer.status, answer.body.toString(), answer.end]).toEqual([200, expected, { kind: 'end' }])
    }
  })

  it('keeps a value a route set on its request from every other stream, across an await', async () => {
    const session = open(served)
    const answers = await Promise.all(
      Array.from({ length: STREAMS }, (_, index) =>
        exchange(session, { ':method': 'POST', ':path': '/state', 'x-id': `stream-${index}` }, undefined, {
          endStream: true,
        }),
      ),
    )

    expect(answers.map(answer => answer.body.toString())).toEqual(
      Array.from({ length: STREAMS }, (_, index) => `stream-${index}`),
    )
  })

  it('leaves a sibling stream complete when another stream is cancelled mid-response', async () => {
    const session = open(served)
    const whole = exchange(session, { ':path': '/head-then-tail' }, undefined, { endStream: true })
    const cancelled = session.request({ ':path': '/head-then-wait' }, { endStream: true })
    cancelled.on('error', () => undefined)
    const firstChunk = new Promise<Buffer>(resolve => cancelled.once('data', resolve))
    await Promise.all([sibling.started.promise, firstChunk])

    cancelled.close(constants.NGHTTP2_CANCEL)
    await sibling.cancelled.promise
    sibling.release.resolve()
    const answer = await whole

    expect([answer.status, answer.body.toString(), answer.end]).toEqual([200, 'headtail', { kind: 'end' }])
  })
})

describe.each(TRANSPORTS)('RFC 9113 §5.2 flow control over %s', transport => {
  const SIZE = 4 * MiB
  const CHUNK = 64 * KiB
  const DATA = patterned(SIZE)
  const DIGEST = sha256(DATA)
  let served: Served

  beforeAll(async () => {
    const routes = new Router('/')
    routes.get('/streamed').handler(() => {
      let offset = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(DATA.subarray(offset, offset + CHUNK))
          offset += CHUNK
          if (offset >= SIZE) {
            controller.close()
          }
        },
      })
    })
    routes.get('/whole').handler(() => DATA)
    routes
      .post('/upload')
      .bodyLimit(8 * MiB)
      .body('stream')
      .handler(async ctx => {
        const hash = createHash('sha256')
        let bytes = 0
        for await (const chunk of ctx.req.body() as ReadableStream<Uint8Array>) {
          hash.update(chunk)
          bytes += chunk.byteLength
        }
        return `${bytes}:${hash.digest('hex')}`
      })
    served = await serveHTTP2(transport, app => app.mount(routes))
  })
  afterAll(() => served.close())

  it.each(['/streamed', '/whole'])(
    'delivers a 4 MiB response from %s whole to a client whose stream window is 1 KiB',
    async path => {
      const session = open(served, { initialWindowSize: 1 * KiB })
      const answer = await exchange(session, { ':path': path }, undefined, { endStream: true })

      expect(answer.status).toBe(200)
      expect(answer.body.byteLength).toBe(SIZE)
      expect(sha256(answer.body)).toBe(DIGEST)
      expect(answer.end).toEqual({ kind: 'end' })
    },
  )

  it('reads a 4 MiB upload to its end through the server default windows', async () => {
    async function* slices(): AsyncGenerator<Uint8Array> {
      for (let offset = 0; offset < SIZE; offset += CHUNK) {
        yield DATA.subarray(offset, offset + CHUNK)
      }
    }
    const answer = await exchange(
      open(served),
      { ':method': 'POST', ':path': '/upload', 'content-type': 'application/octet-stream' },
      slices(),
    )

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe(`${SIZE}:${DIGEST}`)
    expect(answer.end).toEqual({ kind: 'end' })
  })
})

describe.each(TRANSPORTS)('RFC 9113 §6.4 RST_STREAM over %s', transport => {
  let served: Served
  let cancelled = Promise.withResolvers<void>()

  beforeAll(async () => {
    const routes = new Router('/')
    routes.get('/endless').handler(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('chunk'))
            return new Promise<void>(() => undefined)
          },
          cancel: () => cancelled.resolve(),
        }),
    )
    served = await serveHTTP2(transport, app => app.mount(routes))
  })
  afterAll(() => served.close())

  beforeEach(() => {
    cancelled = Promise.withResolvers<void>()
  })

  it('cancels the source of a streamed response when the client resets its stream', async () => {
    const stream = open(served).request({ ':path': '/endless' }, { endStream: true })
    stream.on('error', () => undefined)
    await new Promise<Buffer>(resolve => stream.once('data', resolve))

    stream.close(constants.NGHTTP2_CANCEL)

    await expect(cancelled.promise).resolves.toBeUndefined()
  })
})

describe.each(TRANSPORTS)('RFC 9113 §6.8 GOAWAY and §8.7 request reliability over %s', transport => {
  let served: Served
  let closed = false
  let held = 0
  let fresh = 0
  let started = Promise.withResolvers<void>()
  let release = Promise.withResolvers<void>()

  beforeEach(async () => {
    held = 0
    fresh = 0
    closed = false
    started = Promise.withResolvers<void>()
    release = Promise.withResolvers<void>()
    const routes = new Router('/')
    routes.get('/held').handler(async () => {
      held += 1
      started.resolve()
      await release.promise
      return 'held'
    })
    routes.get('/fresh').handler(() => {
      fresh += 1
      return 'fresh'
    })
    served = await serveHTTP2(transport, app => app.mount(routes))
  })
  afterEach(async () => {
    release.resolve()
    if (!closed) {
      await served.close()
    }
  })

  /** Holds one request in its handler on `session`, closes the server, and returns once GOAWAY has arrived. */
  async function closeWhileHeld(session: ReturnType<typeof open>) {
    // The first stream a client opens is 1 (RFC 9113 §5.1.1).
    const heldStreamID = 1
    const answer = exchange(session, { ':path': '/held' }, undefined, { endStream: true })
    await started.promise
    const gone = goaway(session)
    const closing = served.close().then(() => (closed = true))
    return { heldStreamID, answer, closing, goaway: await gone }
  }

  it('sends GOAWAY with NO_ERROR covering the held stream, which then completes with 200', async () => {
    const session = open(served)
    const { heldStreamID, answer, closing, goaway: sent } = await closeWhileHeld(session)

    expect(sent.code).toBe(constants.NGHTTP2_NO_ERROR)
    expect(sent.lastStreamID).toBe(heldStreamID)

    release.resolve()
    const finished = await answer
    expect([finished.status, finished.body.toString(), finished.end]).toEqual([200, 'held', { kind: 'end' }])
    await expect(closing).resolves.toBe(true)
  })

  it('ignores a stream a raw client opens after GOAWAY: no response, no handler, and the held stream completes', async () => {
    const raw = await RawSession.connect(served)
    raw.headers(1, requestFields(served, 'GET', '/held'), true)
    await started.promise
    const closing = served.close().then(() => (closed = true))

    const sent = await raw.next(0, [FrameType.GOAWAY])
    expect([RawSession.errorCode(sent), sent.payload.readUInt32BE(0)]).toEqual([constants.NGHTTP2_NO_ERROR, 1])

    raw.headers(3, requestFields(served, 'GET', '/fresh'), true)
    release.resolve()
    expect(RawSession.status(await raw.next(1, [FrameType.HEADERS]))).toBe(200)
    await closing

    // The server closed the connection without a frame for stream 3: a refused stream is not a response.
    await expect(raw.next(3, [FrameType.HEADERS, FrameType.RST_STREAM])).rejects.toThrow(
      'The connection closed before the frame arrived',
    )
    expect(fresh).toBe(0)
  })
})
