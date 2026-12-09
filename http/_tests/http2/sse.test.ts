import { constants, type ClientHttp2Session, type IncomingHttpHeaders } from 'node:http2'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SSE } from '../../core/sse/index.js'
import { type IContext, Router } from '../../index.js'
import { closeAll, open } from './client.js'
import { serveHTTP2, TRANSPORTS, type Served, type Transport } from './serve.js'

/**
 * Server-sent events over HTTP/2 (RFC 9113): the stream carries none of the connection-specific fields HTTP/1.1
 * frames a stream with, an event reaches the client before the producer releases the next, and a stream ends cleanly, or
 * is released when the client resets it. Each describe runs over TLS with ALPN (`h2`) and over cleartext with prior
 * knowledge (`h2c`).
 */

// A producer waits on `wait()` before it writes what follows what the client has read, and the client calls `open()`
// once it has read the chunk before. An `open()` that comes before the producer waits is kept, so neither side depends
// on which reaches its call first.
class Gate {
  #waiting: (() => void) | undefined
  #credits = 0

  wait(): Promise<void> {
    if (this.#credits > 0) {
      this.#credits--
      return Promise.resolve()
    }

    return new Promise<void>(resolve => (this.#waiting = resolve))
  }

  open(): void {
    const resolve = this.#waiting
    if (resolve === undefined) {
      this.#credits++
      return
    }

    this.#waiting = undefined
    resolve()
  }

  // A producer still waiting is let go, so closing the server does not wait on it.
  close(): void {
    const resolve = this.#waiting
    this.#waiting = undefined
    this.#credits = 0
    resolve?.()
  }
}

/** A response stream read one DATA chunk at a time. */
interface Events {
  /** The response HEADERS, pseudo-headers included. */
  readonly head: Promise<IncomingHttpHeaders>
  /** The next DATA chunk as text, `undefined` once the stream ended. */
  next(): Promise<string | undefined>
  /** Settles with the RST_STREAM code, or `NGHTTP2_NO_ERROR`, once the stream closed. */
  readonly closed: Promise<number>
  /** Whether the stream emitted `end`, before it closed. */
  readonly ended: () => boolean
  /** Resets the stream, as a client that leaves does. */
  reset(code: number): void
}

function events(session: ClientHttp2Session, path: string, headers: Record<string, string> = {}): Events {
  const stream = session.request({ ':path': path, ...headers }, { endStream: true })
  stream.setEncoding('utf8')
  const queue: string[] = []
  let waiting: ((chunk: string | undefined) => void) | undefined
  let ended = false

  const head = new Promise<IncomingHttpHeaders>(resolve => stream.once('response', resolve))
  const closed = new Promise<number>(resolve => stream.once('close', () => resolve(stream.rstCode)))
  // The RST_STREAM code is read from `close`, so a reset is an outcome, not a failure.
  stream.on('error', () => undefined)
  stream.on('data', (chunk: string) => {
    if (waiting === undefined) {
      queue.push(chunk)
      return
    }
    const resolve = waiting
    waiting = undefined
    resolve(chunk)
  })
  stream.on('end', () => {
    ended = true
    const resolve = waiting
    waiting = undefined
    resolve?.(undefined)
  })

  return {
    head,
    closed,
    ended: () => ended,
    next() {
      const chunk = queue.shift()
      if (chunk !== undefined) {
        return Promise.resolve(chunk)
      }
      if (ended) {
        return Promise.resolve(undefined)
      }
      return new Promise(resolve => (waiting = resolve))
    },
    reset(code) {
      stream.close(code)
    },
  }
}

/** Reads `stream` until it holds as much text as `expected`, and returns what it read. */
async function readText(stream: Events, expected: string): Promise<string> {
  let text = ''
  while (text.length < expected.length) {
    const chunk = await stream.next()
    if (chunk === undefined) {
      break
    }
    text += chunk
  }
  return text
}

const never = (signal: AbortSignal): Promise<void> =>
  signal.aborted
    ? Promise.resolve()
    : new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))

/** A source that yields nothing and ends once `settled` does. */
function endsWhen(settled: Promise<unknown>): AsyncIterableIterator<never> {
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next: () => settled.then(() => ({ done: true as const, value: undefined })),
  }
}

describe.each(TRANSPORTS)('server-sent events over %s', (transport: Transport) => {
  let served: Served | undefined
  const gates: Gate[] = []

  function gate(): Gate {
    const created = new Gate()
    gates.push(created)
    return created
  }

  async function start(configure: (router: Router) => unknown): Promise<Served> {
    const router = new Router('/sse')
    configure(router)
    served = await serveHTTP2(transport, app => app.mount(router))
    return served
  }

  beforeEach(() => {
    served = undefined
  })

  afterEach(async () => {
    closeAll()
    for (const held of gates.splice(0)) {
      held.close()
    }
    await served?.close().catch(() => undefined)
  })

  it('opens the stream with no connection-specific field (RFC 9113 §8.2.2)', async () => {
    const running = await start(router => {
      router.get('/events').handler(() => SSE(signal => endsWhen(never(signal))))
    })

    const stream = events(open(running), '/sse/events')
    const head = await stream.head

    expect(head[':status']).toBe(200)
    expect(head['content-type']).toBe('text/event-stream')
    expect(head['connection']).toBeUndefined()
    expect(head['transfer-encoding']).toBeUndefined()
    expect(head['keep-alive']).toBeUndefined()
  })

  it('pushes each event as it is produced', async () => {
    const held = gate()
    const running = await start(router => {
      router.get('/events').handler(() =>
        SSE(async function* () {
          yield 'one'
          await held.wait()
          yield 'two'
        }),
      )
    })

    const stream = events(open(running), '/sse/events')

    expect(await readText(stream, ':\n\ndata: one\n\n')).toBe(':\n\ndata: one\n\n')
    held.open()
    expect(await readText(stream, 'data: two\n\n')).toBe('data: two\n\n')
    expect(await stream.next()).toBeUndefined()
  })

  it('stops reading the source while the client reads nothing, and goes on when it reads again', async () => {
    const EVENT = 256 * 1024
    const payload = 'x'.repeat(EVENT)
    let reads = 0
    const running = await start(router => {
      router.get('/events').handler(() =>
        SSE(async function* () {
          for (;;) {
            await new Promise(resolve => setImmediate(resolve))
            reads++
            yield payload
          }
        }),
      )
    })

    const stream = open(running).request({ ':path': '/sse/events' }, { endStream: true })
    stream.on('error', () => undefined)
    let received = 0
    let paused = -1
    let atTurn = -1
    const threeRead = Promise.withResolvers<void>()
    const moreAfterResume = Promise.withResolvers<void>()
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (paused === -1 && received >= 3 * EVENT) {
        stream.pause()
        paused = reads
        threeRead.resolve()
      } else if (atTurn !== -1 && reads > atTurn) {
        moreAfterResume.resolve()
      }
    })
    await threeRead.promise

    for (let turn = 0; turn < 1000; turn++) {
      await new Promise(resolve => setImmediate(resolve))
    }
    atTurn = reads
    expect(atTurn).toBeLessThan(paused + 200)
    // The buffers are full by now: while the client still reads nothing, the source is not read once more.
    for (let turn = 0; turn < 1000; turn++) {
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(reads).toBe(atTurn)

    stream.resume()
    await moreAfterResume.promise
    expect(reads).toBeGreaterThan(atTurn)
  })

  it('serves several streams on one connection, each with its own events', async () => {
    const together = Promise.withResolvers<void>()
    const running = await start(router => {
      router.get('/n/:value').handler((ctx: IContext) =>
        SSE(async function* () {
          yield String(ctx.req.param('value'))
          await together.promise
        }),
      )
    })

    const session = open(running)
    const values = ['a', 'b', 'c']
    const streams = values.map(value => events(session, `/sse/n/${value}`))
    const read: string[] = []
    for (const [index, stream] of streams.entries()) {
      read.push(await readText(stream, `:\n\ndata: ${values[index]}\n\n`))
    }
    together.resolve()

    expect(read).toEqual([':\n\ndata: a\n\n', ':\n\ndata: b\n\n', ':\n\ndata: c\n\n'])
    for (const stream of streams) {
      expect(await stream.next()).toBeUndefined()
    }
  })

  it('releases the source when the client resets the stream', async () => {
    const streamAborted = Promise.withResolvers<void>()
    const running = await start(router => {
      router.get('/events').handler(() =>
        SSE(async function* (signal) {
          signal.addEventListener('abort', () => streamAborted.resolve(), { once: true })
          yield 'a'
          await never(signal)
        }),
      )
      router.get('/health').handler(() => ({ ok: true }))
    })

    const session = open(running)
    const stream = events(session, '/sse/events')
    expect(await readText(stream, ':\n\ndata: a\n\n')).toBe(':\n\ndata: a\n\n')
    stream.reset(constants.NGHTTP2_CANCEL)
    await streamAborted.promise

    const health = events(session, '/sse/health')
    expect((await health.head)[':status']).toBe(200)
    expect(await readText(health, '{"ok":true}')).toBe('{"ok":true}')
  })

  it('ends the stream without a reset when the application closes', async () => {
    const subscribed = Promise.withResolvers<void>()
    const running = await start(router => {
      router.get('/events').handler(() =>
        SSE(signal => {
          subscribed.resolve()
          return endsWhen(never(signal))
        }),
      )
    })

    const stream = events(open(running), '/sse/events')
    expect(await readText(stream, ':\n\n')).toBe(':\n\n')
    await subscribed.promise
    await running.close()

    expect(await stream.next()).toBeUndefined()
    expect(stream.ended()).toBe(true)
    expect(await stream.closed).toBe(constants.NGHTTP2_NO_ERROR)
  })
})
