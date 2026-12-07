import { request, type ClientRequest, type IncomingMessage } from 'node:http'
import { connect, type Socket } from 'node:net'

import { ErrShutdownTimeout } from '@caffeinejs/application/shutdown'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { type IContext, Router } from '../../index.js'
import { node } from '../../platform/node.testkit.js'
import { lastEventID, SSE, type SSEOptions, type SSESource } from './sse.js'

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

type App = WebApplication<any, any, any, any>

let app: App | undefined
const gates: Gate[] = []
const requests: ClientRequest[] = []
const sockets: Socket[] = []

afterEach(async () => {
  // A close a failed test left waiting on a fake timer is let go first; then the clock is restored before anything
  // closes, since a fake clock never fires the close's own timers.
  if (vi.isFakeTimers()) {
    await vi.runOnlyPendingTimersAsync()
  }
  vi.useRealTimers()
  for (const req of requests.splice(0)) {
    req.destroy()
  }
  for (const socket of sockets.splice(0)) {
    socket.destroy()
  }
  for (const gate of gates.splice(0)) {
    gate.close()
  }
  await app?.close().catch(() => undefined)
  app = undefined
})

function gate(): Gate {
  const created = new Gate()
  gates.push(created)
  return created
}

async function serve(configure: (router: Router) => unknown, budget = 28 * Second) {
  const router = new Router('/sse')
  configure(router)
  const started = createWebApplication({ adapter: node() })
    .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
    .shutdown(s => s.drainDelay(0).shutdownTimeout(budget))
    .mount(router)
  app = started
  await started.run()
  return { app: started, origin: started.address!.origin, port: started.address!.port }
}

/** What reading a response body one data chunk at a time yields. */
interface Body {
  /** The next data chunk as text, `undefined` once the response ended; rejects when it was cut. */
  next(): Promise<string | undefined>
  /** Every outcome the response emitted, in order. */
  readonly outcomes: string[]
  /** Settles when the response emitted `end`, `error` or `aborted`. */
  readonly settled: Promise<void>
}

function bodyOf(res: IncomingMessage): Body {
  res.setEncoding('utf8')
  const queue: string[] = []
  const outcomes: string[] = []
  const settled = Promise.withResolvers<void>()
  let waiting: { resolve(chunk: string | undefined): void; reject(err: Error): void } | undefined
  let finished: { error: Error } | { error?: undefined } | undefined

  res.on('data', (chunk: string) => {
    if (waiting === undefined) {
      queue.push(chunk)
      return
    }
    const resolve = waiting.resolve
    waiting = undefined
    resolve(chunk)
  })
  const finish = (outcome: string, error?: Error): void => {
    outcomes.push(outcome)
    finished ??= error === undefined ? {} : { error }
    settled.resolve()
    const reader = waiting
    waiting = undefined
    if (error === undefined) {
      reader?.resolve(undefined)
    } else {
      reader?.reject(error)
    }
  }
  res.on('end', () => finish('end'))
  res.on('error', (error: Error) => finish('error', error))
  res.on('aborted', () => finish('aborted', new Error('aborted')))

  return {
    outcomes,
    settled: settled.promise,
    next() {
      const chunk = queue.shift()
      if (chunk !== undefined) {
        return Promise.resolve(chunk)
      }
      if (finished !== undefined) {
        return finished.error === undefined ? Promise.resolve(undefined) : Promise.reject(finished.error)
      }
      return new Promise((resolve, reject) => (waiting = { resolve, reject }))
    },
  }
}

interface Exchange {
  readonly req: ClientRequest
  readonly res: IncomingMessage
  readonly body: Body
}

/** Sends one request and resolves once its response head arrived. A fresh connection, so a close cannot wait on it. */
function send(origin: string, path: string, method = 'GET'): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const req = request(`${origin}${path}`, { method, agent: false })
    requests.push(req)
    req.on('response', res => resolve({ req, res, body: bodyOf(res) }))
    req.on('error', reject)
    req.end()
  })
}

/** Everything a response body carries until it ends, after an `end` or an abort. */
async function drain(body: Body): Promise<string> {
  let text = ''
  for (let chunk = await body.next(); chunk !== undefined; chunk = await body.next()) {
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

describe('SSE over an HTTP/1.1 socket', () => {
  it('frames the stream as chunked on HTTP/1.1', async () => {
    const { origin } = await serve(router => {
      router.get('/events').handler(() => SSE(signal => endsWhen(never(signal))))
    })

    const { res } = await send(origin, '/sse/events')

    expect(res.statusCode).toBe(200)
    expect(res.headers['transfer-encoding']).toBe('chunked')
    expect(res.headers['content-length']).toBeUndefined()
  })

  it('sends the head and the preamble before the first event', async () => {
    const held = gate()
    const reached = Promise.withResolvers<void>()
    const { origin } = await serve(router => {
      router.get('/events').handler(() =>
        SSE(async function* () {
          reached.resolve()
          await held.wait()
          yield 'first'
        }),
      )
    })

    const { res, body } = await send(origin, '/sse/events')
    const first = await body.next()
    await reached.promise

    expect(res.headers['content-type']).toBe('text/event-stream')
    expect(first).toBe(':\n\n')

    held.open()
    expect(await body.next()).toBe('data: first\n\n')
  })

  it('pushes each event as it is produced', async () => {
    const held = gate()
    const { origin } = await serve(router => {
      router.get('/events').handler(() =>
        SSE(async function* () {
          yield 'one'
          await held.wait()
          yield 'two'
        }),
      )
    })

    const { body } = await send(origin, '/sse/events')

    expect(await body.next()).toBe(':\n\n')
    expect(await body.next()).toBe('data: one\n\n')
    held.open()
    expect(await body.next()).toBe('data: two\n\n')
    expect(await body.next()).toBeUndefined()
  })

  it('releases the source and aborts ctx.signal when the client disconnects', async () => {
    const streamAborted = Promise.withResolvers<void>()
    const requestAborted = Promise.withResolvers<void>()
    const { origin } = await serve(router => {
      router.get('/events').handler((ctx: IContext) => {
        ctx.signal.addEventListener('abort', () => requestAborted.resolve(), { once: true })
        return SSE(async function* (signal) {
          signal.addEventListener('abort', () => streamAborted.resolve(), { once: true })
          yield 'a'
          await never(signal)
        })
      })
      router.get('/health').handler(() => ({ ok: true }))
    })

    const { req, body } = await send(origin, '/sse/events')
    expect(await body.next()).toBe(':\n\n')
    expect(await body.next()).toBe('data: a\n\n')
    req.destroy()
    await Promise.all([streamAborted.promise, requestAborted.promise])

    const health = await send(origin, '/sse/health')
    expect(health.res.statusCode).toBe(200)
    expect(await drain(health.body)).toBe('{"ok":true}')
  })

  it('stops reading the source while the client reads nothing, and goes on when it reads again', async () => {
    const EVENT = 256 * 1024
    const payload = 'x'.repeat(EVENT)
    let reads = 0
    const { port } = await serve(router => {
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

    const socket = connect(port, '127.0.0.1')
    sockets.push(socket)
    socket.on('error', () => undefined)
    socket.write('GET /sse/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
    let received = 0
    let paused = -1
    let atTurn = -1
    const threeRead = Promise.withResolvers<void>()
    const moreAfterResume = Promise.withResolvers<void>()
    socket.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (paused === -1 && received >= 3 * EVENT) {
        socket.pause()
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

    socket.resume()
    await moreAfterResume.promise
    expect(reads).toBeGreaterThan(atTurn)
  })

  it(
    'tells the source when the application closes, sends what it still yields, then ends',
    { timeout: 10_000 },
    async () => {
      const subscribed = Promise.withResolvers<void>()
      const { app: served, origin } = await serve(router => {
        router.get('/events').handler(() =>
          SSE(async function* (signal) {
            subscribed.resolve()
            await never(signal)
            yield { event: 'bye', data: '' }
          }),
        )
      })

      const { body } = await send(origin, '/sse/events')
      expect(await body.next()).toBe(':\n\n')
      await subscribed.promise
      const closed = served.close()
      const text = await drain(body)

      expect(text).toBe('event: bye\ndata: \n\n')
      expect(body.outcomes).toEqual(['end'])
      await expect(closed).resolves.toBeUndefined()
    },
  )

  it('lets an answer in flight finish while the application closes', { timeout: 10_000 }, async () => {
    const held = gate()
    const { app: served, origin } = await serve(router => {
      router.get('/events').handler(() =>
        SSE(async function* () {
          yield '1'
          await held.wait()
          yield '2'
        }),
      )
    })

    const { body } = await send(origin, '/sse/events')
    expect(await body.next()).toBe(':\n\n')
    expect(await body.next()).toBe('data: 1\n\n')
    const closed = served.close()
    held.open()

    expect(await body.next()).toBe('data: 2\n\n')
    expect(await body.next()).toBeUndefined()
    expect(body.outcomes).toEqual(['end'])
    await expect(closed).resolves.toBeUndefined()
  })

  it('cuts a stream whose source ignores its signal when the shutdown budget runs out', async () => {
    const held = gate()
    const reached = Promise.withResolvers<void>()
    const told = Promise.withResolvers<void>()
    const budget = 20 * Second
    const { app: served, origin } = await serve(router => {
      router.get('/events').handler(() =>
        SSE(signal => {
          signal.addEventListener('abort', () => told.resolve(), { once: true })
          reached.resolve()
          return endsWhen(held.wait())
        }),
      )
    }, budget)

    const { body } = await send(origin, '/sse/events')
    expect(await body.next()).toBe(':\n\n')
    await reached.promise

    // The budget's clock is driven; the close's own `setImmediate` stays real, so each step yields a real tick.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let error: unknown
    let settled = false
    void served.close().then(
      () => (settled = true),
      (err: unknown) => {
        error = err
        settled = true
      },
    )
    await told.promise

    // The source has its closing signal and ignores it: until the budget runs out the stream is not cut.
    for (let elapsed = 0; elapsed < budget - 1 * Second; elapsed += 1 * Second) {
      await vi.advanceTimersByTimeAsync(1 * Second)
      await new Promise(resolve => setImmediate(resolve))
    }
    await vi.advanceTimersByTimeAsync(1 * Second - 1)
    await new Promise(resolve => setImmediate(resolve))
    expect(body.outcomes).toEqual([])
    expect(settled).toBe(false)

    // The budget runs out: the cut follows on real ticks alone, with no more time passing.
    await vi.advanceTimersByTimeAsync(1)
    while (!settled) {
      await new Promise(resolve => setImmediate(resolve))
    }
    vi.useRealTimers()
    await body.settled

    // Node emits `aborted` and then `error` for a connection cut mid-body: either says it was cut, `end` never does.
    expect(body.outcomes.length).toBeGreaterThan(0)
    expect(body.outcomes.filter(outcome => outcome !== 'aborted' && outcome !== 'error')).toEqual([])
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors[0]).toBeInstanceOf(ErrShutdownTimeout)
  })

  it('answers HEAD with the head alone', async () => {
    const { origin } = await serve(router => {
      router.get('/events').handler(() => SSE(signal => endsWhen(never(signal))))
    })

    const { res, body } = await send(origin, '/sse/events', 'HEAD')

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream')
    expect(await drain(body)).toBe('')
  })

  it('sends keep-alive comments on the wire', async () => {
    const reached = Promise.withResolvers<void>()
    const options: SSEOptions = { keepAlive: 10 * Second }
    const { origin } = await serve(router => {
      router.get('/events').handler(() =>
        SSE(signal => {
          reached.resolve()
          return endsWhen(never(signal))
        }, options),
      )
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { body } = await send(origin, '/sse/events')
    expect(await body.next()).toBe(':\n\n')
    await reached.promise
    await vi.advanceTimersByTimeAsync(10_000)

    expect(await body.next()).toBe(':\n\n')
  })

  it('reads a Last-Event-ID sent as UTF-8 bytes', async () => {
    const { port } = await serve(router => {
      router.get('/events').handler((ctx: IContext) =>
        SSE(async function* (): SSESource {
          yield { data: lastEventID(ctx) }
        }),
      )
    })

    const socket = connect(port, '127.0.0.1')
    sockets.push(socket)
    socket.on('error', () => undefined)
    const chunks: Buffer[] = []
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.write(
      Buffer.concat([
        Buffer.from('GET /sse/events HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nLast-Event-ID: '),
        Buffer.from('é☕'),
        Buffer.from('\r\n\r\n'),
      ]),
    )
    await closed

    expect(dechunk(Buffer.concat(chunks))).toBe(':\n\ndata: é☕\n\n')
  })
})

/** The body of a whole `Transfer-Encoding: chunked` HTTP/1.1 response read off a socket, as UTF-8 text. */
function dechunk(response: Buffer): string {
  const head = response.indexOf('\r\n\r\n')
  if (head === -1) {
    throw new Error('The response has no end of head')
  }
  const parts: Buffer[] = []
  let at = head + 4
  for (;;) {
    const lineEnd = response.indexOf('\r\n', at)
    if (lineEnd === -1) {
      throw new Error('A chunk size line has no CRLF')
    }
    const sizeText = response.subarray(at, lineEnd).toString('latin1')
    if (!/^[0-9a-fA-F]+$/.test(sizeText)) {
      throw new Error(`A chunk size is not a hex integer: ${JSON.stringify(sizeText)}`)
    }
    const size = parseInt(sizeText, 16)
    const dataEnd = lineEnd + 2 + size
    if (response.subarray(dataEnd, dataEnd + 2).toString('latin1') !== '\r\n') {
      throw new Error(size === 0 ? 'The chunked body has no final blank line' : 'A chunk does not end in CRLF')
    }
    if (size === 0) {
      break
    }
    parts.push(response.subarray(lineEnd + 2, dataEnd))
    at = dataEnd + 2
  }
  return Buffer.concat(parts).toString('utf8')
}
