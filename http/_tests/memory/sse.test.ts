import { EventEmitter, on } from 'node:events'
import { request, type IncomingMessage } from 'node:http'

import { Second } from '@caffeinejs/std/duration'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../application.js'
import { SSE, type SSEEvent } from '../../core/sse/index.js'
import { type IContext, Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'

/**
 * That server-sent events leave nothing behind: a stream a client abandons releases its subscription and what it
 * held, and a stream that stays silent for a long time holds a constant amount of memory, however many keep-alive
 * periods pass.
 */

const MiB = 1024 * 1024

async function collect(): Promise<void> {
  globalThis.gc!()
  await new Promise(resolve => setImmediate(resolve))
  globalThis.gc!()
}

/** A source that yields nothing and ends once `settled` does. */
function endsWhen(settled: Promise<unknown>): AsyncIterableIterator<never> {
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next: () => settled.then(() => ({ done: true as const, value: undefined })),
  }
}

/** What the handler of one round signals: it subscribed, and its stream's signal aborted. */
interface Round {
  readonly subscribed: PromiseWithResolvers<void>
  readonly aborted: PromiseWithResolvers<void>
}

const room = new EventEmitter().setMaxListeners(0)
const rounds = new Map<string, Round>()

const routes = new Router('/memory')
routes.get('/room').handler((ctx: IContext) => {
  const round = rounds.get(ctx.req.query('n') ?? '')!
  return SSE(async function* (signal) {
    signal.addEventListener('abort', () => round.aborted.resolve(), { once: true })
    const live = on(room, 'event', { signal })
    round.subscribed.resolve()
    try {
      for await (const [event] of live) {
        yield event as SSEEvent
      }
    } catch (err) {
      if (!signal.aborted) {
        throw err
      }
    }
  })
})
routes
  .get('/silent')
  .handler(() =>
    SSE(
      signal =>
        endsWhen(new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))),
      { keepAlive: 1 * Second },
    ),
  )

// Real sockets for the clients that come and go.
const served = createWebApplication({ adapter: adapter() })
  .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
  .shutdown(s => s.shutdownTimeout(1 * Second))
  .mount(routes)

// In process, for a stream held open across a hundred thousand periods of a driven clock.
const local = createWebApplication().mount(routes)

beforeAll(async () => {
  await served.run()
  await local.bootstrap()
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(async () => {
  await local.close()
  await served.close()
})

/** Reads a response body as text, and settles a wait for a marker once the text so far holds it. */
function textOf(res: IncomingMessage) {
  res.setEncoding('utf8')
  res.on('error', () => undefined)
  let text = ''
  let waiting: { marker: string; resolve(): void } | undefined
  res.on('data', (chunk: string) => {
    text += chunk
    if (waiting !== undefined && text.includes(waiting.marker)) {
      const { resolve } = waiting
      waiting = undefined
      resolve()
    }
  })

  return {
    until(marker: string): Promise<void> {
      if (text.includes(marker)) {
        return Promise.resolve()
      }
      return new Promise(resolve => (waiting = { marker, resolve }))
    },
  }
}

/** One client: connects, reads the preamble, takes one published event, and leaves. */
async function visit(origin: string, n: number): Promise<void> {
  const round: Round = { subscribed: Promise.withResolvers<void>(), aborted: Promise.withResolvers<void>() }
  rounds.set(String(n), round)

  const req = request(`${origin}/memory/room?n=${n}`, { agent: false })
  req.on('error', () => undefined)
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    req.once('response', resolve)
    req.once('error', reject)
    req.end()
  })
  const body = textOf(res)

  await body.until(':\n\n')
  await round.subscribed.promise
  expect(room.listenerCount('event')).toBe(1)
  room.emit('event', { data: n })
  await body.until(`data: ${n}\n\n`)
  req.destroy()
  await round.aborted.promise
  rounds.delete(String(n))
}

describe('server-sent events and memory', () => {
  it('leaves nothing behind after clients come and go', async () => {
    const origin = served.address!.origin
    const WARM_UP = 100
    const ROUNDS = 2000

    for (let n = 0; n < WARM_UP; n++) {
      await visit(origin, n)
    }
    await collect()
    const before = process.memoryUsage().heapUsed

    for (let n = WARM_UP; n < ROUNDS; n++) {
      await visit(origin, n)
    }
    await collect()
    const growth = process.memoryUsage().heapUsed - before

    expect(room.listenerCount('event')).toBe(0)
    expect(growth).toBeLessThan(16 * MiB)
  })

  it('holds a silent stream at a constant size', async () => {
    const PERIODS = 100_000
    const WARM_UP = 100
    const res = await local.fetch(new Request('http://localhost/memory/silent'))
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    expect(await reader.read()).toEqual({ done: false, value: ':\n\n' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    // The read is pending before the clock moves, so the period that ends finds a pull waiting for it.
    async function period(): Promise<void> {
      const pending = reader.read()
      let settled = false
      void pending.then(() => (settled = true))
      while (!settled) {
        await vi.advanceTimersByTimeAsync(1_000)
      }
      expect(await pending).toEqual({ done: false, value: ':\n\n' })
    }

    let before = 0
    try {
      for (let i = 0; i < PERIODS; i++) {
        if (i === WARM_UP) {
          await collect()
          before = process.memoryUsage().heapUsed
        }
        await period()
      }
      await collect()
    } finally {
      await reader.cancel()
      vi.useRealTimers()
    }
    const growth = process.memoryUsage().heapUsed - before

    expect(growth).toBeLessThan(8 * MiB)
  })
})
