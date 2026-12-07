import { constants, type ClientHttp2Session, type IncomingHttpHeaders } from 'node:http2'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { lastEventID, SSE } from '../../core/sse/index.js'
import { type IContext, Router } from '../../index.js'
import { closeAll, open } from './client.js'
import { serveHTTP2, TRANSPORTS, type Served, type Transport } from './serve.js'

/**
 * Server-sent events over HTTP/2 (RFC 9113): the stream carries none of the connection-specific fields HTTP/1.1
 * frames a stream with, each event leaves in its own DATA frame as it is produced, and a stream ends cleanly, or is
 * released when the client resets it. Each describe runs over TLS with ALPN (`h2`) and over cleartext with prior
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

    expect(await stream.next()).toBe(':\n\n')
    expect(await stream.next()).toBe('data: one\n\n')
    held.open()
    expect(await stream.next()).toBe('data: two\n\n')
    expect(await stream.next()).toBeUndefined()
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
    const streams = ['a', 'b', 'c'].map(value => events(session, `/sse/n/${value}`))
    const read: (string | undefined)[][] = []
    for (const stream of streams) {
      read.push([await stream.next(), await stream.next()])
    }
    together.resolve()

    expect(read).toEqual([
      [':\n\n', 'data: a\n\n'],
      [':\n\n', 'data: b\n\n'],
      [':\n\n', 'data: c\n\n'],
    ])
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
    expect(await stream.next()).toBe(':\n\n')
    expect(await stream.next()).toBe('data: a\n\n')
    stream.reset(constants.NGHTTP2_CANCEL)
    await streamAborted.promise

    const health = events(session, '/sse/health')
    expect((await health.head)[':status']).toBe(200)
    expect(await health.next()).toBe('{"ok":true}')
  })

  it('reads a Last-Event-ID sent as UTF-8 bytes', async () => {
    const running = await start(router => {
      router.get('/events').handler((ctx: IContext) =>
        SSE(async function* () {
          yield { data: lastEventID(ctx) }
        }),
      )
    })

    const stream = events(open(running), '/sse/events', {
      'last-event-id': Buffer.from('é☕').toString('latin1'),
    })

    expect(await stream.next()).toBe(':\n\n')
    expect(await stream.next()).toBe('data: é☕\n\n')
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
    expect(await stream.next()).toBe(':\n\n')
    await subscribed.promise
    await running.close()

    expect(await stream.next()).toBeUndefined()
    expect(stream.ended()).toBe(true)
    expect(await stream.closed).toBe(constants.NGHTTP2_NO_ERROR)
  })
})
