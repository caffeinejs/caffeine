import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { ErrHTTPBadGateway, ErrHTTPBadRequest, lastEventID, Router, SSE, SSEChannel } from '@caffeinejs/http'
import { createParser } from 'eventsource-parser'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { startApp } from './internal/app.js'
import { Gate } from './internal/gate.js'
import { openEventStream, reconnectingEvents, type EventStream } from './internal/sse_client.js'
import { startProxy } from './internal/tcp_proxy.js'

/**
 * A chat product over real sockets: a streamed model answer relayed from a provider, and rooms whose members receive
 * each posted message and resume from the last id they read. Read by an event-stream client built on
 * `eventsource-parser`, not by the code under test. No external system, so this spec never skips.
 */

const TOKEN = 'test-token'
const BEARER = { authorization: `Bearer ${TOKEN}` }

// What a model provider writes, as it is on the wire: one line per token, then the end marker.
const PROVIDER_LINES = [
  'data: {"delta":"Hello"}\n\n',
  'data: {"delta":", "}\n\n',
  'data: {"delta":"world"}\n\n',
  'data: [DONE]\n\n',
]

interface Provider {
  readonly origin: string
  readonly gate: Gate
  mode: 'stream' | 'refuse' | 'die'
  /** Resolves when a request's socket closed before `[DONE]` was written, in `stream` mode only. */
  readonly abandoned: Promise<void>
  close(): Promise<void>
}

// A model provider that streams one token at a time: each line after the first waits for the test to open its gate.
async function startProvider(): Promise<Provider> {
  const gate = new Gate()
  const abandoned = Promise.withResolvers<void>()

  const server: Server = createServer((req, res) => {
    req.resume()
    if (provider.mode === 'refuse') {
      res.writeHead(429).end()
      return
    }

    const gone = new AbortController()
    let finished = false
    res.on('close', () => {
      gone.abort()
      if (!finished && provider.mode === 'stream') {
        abandoned.resolve()
      }
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(PROVIDER_LINES[0]!)

    if (provider.mode === 'die') {
      // Destroyed once the second line is out: the head and two lines reach the relay, then the body is cut.
      res.write(PROVIDER_LINES[1]!, () => res.socket!.destroy())
      return
    }

    void (async () => {
      for (const line of PROVIDER_LINES.slice(1)) {
        await gate.wait(gone.signal)
        if (gone.signal.aborted) {
          return
        }
        res.write(line)
      }
      finished = true
      res.end()
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

  const provider: Provider = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    gate,
    mode: 'stream',
    abandoned: abandoned.promise,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
  return provider
}

interface MessageRow {
  readonly id: string
  readonly event: 'message'
  readonly data: string
}

// A room's history, in memory: ids count from 1.
class MessageStore {
  readonly #rows: MessageRow[] = []
  held = false
  readonly gate = new Gate()

  add(text: string): MessageRow {
    const row = { id: String(this.#rows.length + 1), event: 'message', data: text } as const
    this.#rows.push(row)
    return row
  }

  // Reads the live array, so a row added while the history is read is yielded too.
  async *after(last: number): AsyncGenerator<MessageRow> {
    for (let at = last; at < this.#rows.length; at++) {
      if (this.held) {
        await this.gate.wait()
      }
      yield this.#rows[at]!
    }
  }
}

// Resolves a wait for a count once the count was reached.
class Milestone {
  #count = 0
  readonly #waiters: { readonly count: number; readonly resolve: () => void }[] = []

  add(): void {
    this.#count++
    for (const waiter of this.#waiters.filter(w => w.count <= this.#count)) {
      this.#waiters.splice(this.#waiters.indexOf(waiter), 1)
      waiter.resolve()
    }
  }

  reached(count: number): Promise<void> {
    if (this.#count >= count) {
      return Promise.resolve()
    }

    return new Promise<void>(resolve => this.#waiters.push({ count, resolve }))
  }
}

interface Room {
  readonly channel: SSEChannel
  readonly store: MessageStore
  /** A member opened with `?slow=1` waits on it before each live frame. */
  readonly slow: Gate
  /** Resolves when `count` members have subscribed, in all. */
  subscribed(count: number): Promise<void>
  /** Resolves when `count` members have finished replaying history, in all. */
  live(count: number): Promise<void>
  /** Resolves when every member that subscribed has left. */
  empty(): Promise<void>
}

class RoomState implements Room {
  readonly channel = new SSEChannel({ maxBuffered: 8 })
  readonly store = new MessageStore()
  readonly slow = new Gate()
  readonly #subscribed = new Milestone()
  readonly #live = new Milestone()
  readonly #emptied: (() => void)[] = []
  #members = 0

  subscribed(count: number): Promise<void> {
    return this.#subscribed.reached(count)
  }

  live(count: number): Promise<void> {
    return this.#live.reached(count)
  }

  empty(): Promise<void> {
    if (this.#members === 0) {
      return Promise.resolve()
    }

    return new Promise<void>(resolve => this.#emptied.push(resolve))
  }

  joined(): void {
    this.#members++
    this.#subscribed.add()
  }

  caughtUp(): void {
    this.#live.add()
  }

  left(): void {
    this.#members--
    if (this.#members === 0) {
      for (const resolve of this.#emptied.splice(0)) {
        resolve()
      }
    }
  }

  release(): void {
    this.slow.close()
    this.store.gate.close()
  }
}

interface ChatFixture {
  readonly origin: string
  readonly provider: Provider
  /** The room named `name`, made on first use by a route or a test. */
  room(name: string): Room
  /** Opens every gate, so nothing a failed test left waiting holds the close. */
  release(): void
  close(): Promise<void>
}

function unauthorized(token: string | undefined): Response | undefined {
  if (token === `Bearer ${TOKEN}`) {
    return undefined
  }

  return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } })
}

async function startChat(): Promise<ChatFixture> {
  const provider = await startProvider()
  const rooms = new Map<string, RoomState>()
  const room = (name: string): RoomState => {
    let state = rooms.get(name)
    if (state === undefined) {
      state = new RoomState()
      rooms.set(name, state)
    }
    return state
  }

  const routers: Router<any, any, any, any, any>[] = [
    new Router('/chat').post('/completions').handler(async ctx => {
      const denied = unauthorized(ctx.req.header('authorization'))
      if (denied !== undefined) {
        return denied
      }

      const upstream = await fetch(provider.origin, { signal: ctx.signal })
      if (upstream.status !== 200) {
        await upstream.body?.cancel()
        throw new ErrHTTPBadGateway()
      }

      return SSE(async function* () {
        const reader = upstream.body!.getReader()
        const decoder = new TextDecoder()
        const data: string[] = []
        const parser = createParser({ onEvent: event => data.push(event.data) })
        // The user stopped generating: the provider is told, which ends the read below.
        const stop = (): void => void reader.cancel().catch(() => undefined)
        ctx.signal.addEventListener('abort', stop, { once: true })
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) {
              return
            }

            parser.feed(decoder.decode(value, { stream: true }))
            for (const text of data.splice(0)) {
              if (text === '[DONE]') {
                yield { event: 'done', data: {} }
                return
              }
              yield { event: 'token', data: { text: (JSON.parse(text) as { delta: string }).delta } }
            }
          }
        } catch {
          if (!ctx.signal.aborted) {
            yield { event: 'error', data: { message: 'upstream failed' } }
          }
        } finally {
          ctx.signal.removeEventListener('abort', stop)
          await reader.cancel().catch(() => undefined)
        }
      })
    }),
    new Router('/rooms')
      .post('/:room/messages')
      .status(201)
      .handler(ctx => {
        const { text } = ctx.req.body() as { text: string }
        const target = room(ctx.req.param('room')!)
        const message = target.store.add(text)
        target.channel.publish(message)
        return message
      }),
    new Router('/rooms').get('/:room/events').handler(ctx => {
      const denied = unauthorized(ctx.req.header('authorization'))
      if (denied !== undefined) {
        return denied
      }

      const target = room(ctx.req.param('room')!)
      const cursor = Number(lastEventID(ctx) ?? 0)
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        throw new ErrHTTPBadRequest()
      }

      const slow = ctx.req.query('slow') === '1'
      return SSE(async function* (signal) {
        // Before the history is read, so nothing published meanwhile is lost.
        const live = target.channel.subscribe(signal)
        target.joined()
        try {
          let last = cursor
          for await (const message of target.store.after(last)) {
            last = Number(message.id)
            yield message
          }
          target.caughtUp()
          for await (const frame of live) {
            if (slow) {
              await target.slow.wait(signal)
            }
            // The history sent the ones before.
            if (Number(frame.id) > last) {
              yield frame
            }
          }
        } finally {
          target.left()
        }
      })
    }),
  ]

  const running = await startApp(app => app.mount(...routers))
  let closed: Promise<void> | undefined

  return {
    origin: running.origin,
    provider,
    room,
    release: () => {
      provider.gate.close()
      for (const state of rooms.values()) {
        state.release()
      }
    },
    // The application first, then the provider it relays from.
    close: () => (closed ??= running.close().then(() => provider.close())),
  }
}

describe('chat over server-sent events', () => {
  let fixture: ChatFixture
  const streams: EventStream[] = []
  const reconnects: AbortController[] = []

  beforeEach(async () => {
    fixture = await startChat()
  })

  afterEach(async () => {
    for (const stream of streams.splice(0)) {
      stream.close()
    }
    for (const controller of reconnects.splice(0)) {
      controller.abort()
    }
    fixture.release()
    await fixture.close()
  })

  // A client the test closes when it ends.
  function open(path: string, init?: RequestInit): EventStream {
    const stream = openEventStream(`${fixture.origin}${path}`, init)
    streams.push(stream)
    return stream
  }

  function chat(): EventStream {
    return open('/chat/completions', {
      method: 'POST',
      headers: { ...BEARER, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    })
  }

  function member(room: string, options: { slow?: boolean; from?: string } = {}): EventStream {
    return open(`/rooms/${room}/events${options.slow ? '?slow=1' : ''}`, {
      headers: options.from === undefined ? BEARER : { ...BEARER, 'last-event-id': options.from },
    })
  }

  async function post(room: string, text: string): Promise<void> {
    const res = await fetch(`${fixture.origin}/rooms/${room}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    expect(res.status).toBe(201)
    await res.arrayBuffer()
  }

  const message = (id: string, data: string) => ({ kind: 'event', id, event: 'message', data })
  const token = (text: string) => ({
    kind: 'event',
    id: undefined,
    event: 'token',
    data: JSON.stringify({ text }),
  })

  it("streams a model's tokens to the client one by one", async () => {
    const stream = chat()

    expect(await stream.nextEvent()).toEqual(token('Hello'))
    // The provider writes the next token only once the test lets it: each one was read before the next existed.
    fixture.provider.gate.open()
    expect(await stream.nextEvent()).toEqual(token(', '))
    fixture.provider.gate.open()
    expect(await stream.nextEvent()).toEqual(token('world'))
    fixture.provider.gate.open()
    expect(await stream.nextEvent()).toEqual({ kind: 'event', id: undefined, event: 'done', data: '{}' })
    expect(await stream.nextEvent()).toBe(undefined)
  })

  it("answers a provider's refusal as an HTTP error, not as a stream", async () => {
    fixture.provider.mode = 'refuse'

    const res = await fetch(`${fixture.origin}/chat/completions`, { method: 'POST', headers: BEARER })

    expect(res.status).toBe(502)
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res.json()).toMatchObject({ status: 502 })
  })

  it('tells the client in-band when the provider dies mid-answer', async () => {
    fixture.provider.mode = 'die'
    const stream = chat()

    expect(await stream.nextEvent()).toEqual(token('Hello'))
    expect(await stream.nextEvent()).toEqual(token(', '))
    expect(await stream.nextEvent()).toEqual({
      kind: 'event',
      id: undefined,
      event: 'error',
      data: JSON.stringify({ message: 'upstream failed' }),
    })
    expect(await stream.nextEvent()).toBe(undefined)
  })

  it("stops the provider's work when the user stops generating", async () => {
    const stream = chat()

    expect(await stream.nextEvent()).toEqual(token('Hello'))
    fixture.provider.gate.open()
    expect(await stream.nextEvent()).toEqual(token(', '))
    stream.close()

    await fixture.provider.abandoned
  })

  it('refuses a subscriber without a token before any stream opens', async () => {
    const res = await fetch(`${fixture.origin}/rooms/no-token/events`)

    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer')
    expect(res.headers.get('content-type')).toBe(null)
    await res.arrayBuffer()
  })

  it('delivers a posted message to every member of the room, in order', async () => {
    const room = fixture.room('delivers-in-order')
    const first = member('delivers-in-order')
    const second = member('delivers-in-order')
    await room.live(2)

    await post('delivers-in-order', 'a')
    await post('delivers-in-order', 'b')

    for (const stream of [first, second]) {
      expect(await stream.nextEvent()).toEqual(message('1', 'a'))
      expect(await stream.nextEvent()).toEqual(message('2', 'b'))
    }
  })

  it('resumes a reconnecting member from its last id, with no gap and no duplicate', async () => {
    const room = fixture.room('resumes')
    room.store.add('one')
    room.store.add('two')
    room.store.add('three')
    room.store.held = true

    const stream = member('resumes', { from: '1' })
    await room.subscribed(1)
    await post('resumes', 'four')
    room.store.gate.open()
    room.store.gate.open()
    room.store.held = false
    room.store.gate.close()

    expect(await stream.nextEvent()).toEqual(message('2', 'two'))
    expect(await stream.nextEvent()).toEqual(message('3', 'three'))
    expect(await stream.nextEvent()).toEqual(message('4', 'four'))
    await room.live(1)
    await post('resumes', 'five')
    expect(await stream.nextEvent()).toEqual(message('5', 'five'))
  })

  it('refuses a cursor that is not a number', async () => {
    const res = await fetch(`${fixture.origin}/rooms/bad-cursor/events`, {
      headers: { ...BEARER, 'last-event-id': 'abc' },
    })

    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')?.startsWith('text/event-stream')).toBe(false)
    await res.arrayBuffer()
  })

  it('delivers a message that looks like protocol as plain text', async () => {
    const room = fixture.room('protocol-text')
    const stream = member('protocol-text')
    await room.live(1)

    await post('protocol-text', 'x\n\nevent: admin\ndata: y')

    expect(await stream.nextEvent()).toEqual(message('1', 'x\n\nevent: admin\ndata: y'))
  })

  it('drops a member whose connection does not drain, and lets it catch up', async () => {
    const room = fixture.room('slow-member')
    const slow = member('slow-member', { slow: true })
    const fast = member('slow-member')
    await room.live(2)

    // The slow member's generator holds the first, eight wait in its queue, and the tenth drops it.
    for (let n = 1; n <= 10; n++) {
      await post('slow-member', `m${n}`)
      expect(await fast.nextEvent()).toEqual(message(String(n), `m${n}`))
    }
    expect(room.channel.subscribers).toBe(1)

    room.slow.close()
    expect(await slow.nextEvent()).toEqual(message('1', 'm1'))
    expect(await slow.nextEvent()).toBe(undefined)

    const resumed = member('slow-member', { from: '1' })
    for (let n = 2; n <= 10; n++) {
      expect(await resumed.nextEvent()).toEqual(message(String(n), `m${n}`))
    }
  })

  it('reconnects through a dropped connection and misses nothing', async () => {
    const room = fixture.room('dropped-connection')
    const proxy = await startProxy({ host: '127.0.0.1', port: Number(new URL(fixture.origin).port) })
    const controller = new AbortController()
    reconnects.push(controller)
    const events = reconnectingEvents(`http://127.0.0.1:${proxy.port}/rooms/dropped-connection/events`, {
      headers: BEARER,
      signal: controller.signal,
    })

    try {
      const first = events.next()
      await room.subscribed(1)
      await post('dropped-connection', 'one')
      expect((await first).value).toEqual(message('1', 'one'))

      proxy.dropConnections()
      await post('dropped-connection', 'two')
      expect((await events.next()).value).toEqual(message('2', 'two'))

      await post('dropped-connection', 'three')
      expect((await events.next()).value).toEqual(message('3', 'three'))
    } finally {
      controller.abort()
      await events.return()
      await proxy.close()
    }
  })

  it('serves 200 members at once, with no listener-leak warning', async () => {
    const warnings: string[] = []
    const onWarning = (warning: Error): void => void warnings.push(warning.name)
    process.on('warning', onWarning)

    try {
      const room = fixture.room('crowd')
      // Opened in waves of 25: a burst of 200 connects overflows the listen backlog of a default macOS (128), which
      // resets the surplus before the server accepts them. All 200 are open together once the last wave is.
      const members: EventStream[] = []
      for (let wave = 0; wave < 8; wave++) {
        const opened = Array.from({ length: 25 }, () => member('crowd'))
        members.push(...opened)
        await Promise.all(opened.map(stream => stream.response))
      }
      await room.live(200)

      await post('crowd', 'hello')
      for (const stream of members) {
        expect(await stream.nextEvent()).toEqual(message('1', 'hello'))
      }

      for (const stream of members) {
        stream.close()
      }
      await room.empty()
      expect(room.channel.subscribers).toBe(0)
      expect(warnings.filter(name => name === 'MaxListenersExceededWarning')).toEqual([])
    } finally {
      process.off('warning', onWarning)
    }
  })

  it('lets every member go when the server shuts down', { timeout: 10_000 }, async () => {
    const room = fixture.room('shutdown-members')
    const members = [member('shutdown-members'), member('shutdown-members'), member('shutdown-members')]
    await room.live(3)

    const closed = fixture.close()

    for (const stream of members) {
      expect(await stream.nextEvent()).toBe(undefined)
    }
    await closed
  })

  it("finishes a model's answer in flight when the server shuts down", { timeout: 10_000 }, async () => {
    const stream = chat()
    expect(await stream.nextEvent()).toEqual(token('Hello'))

    const closed = fixture.close()
    fixture.provider.gate.close()

    expect(await stream.nextEvent()).toEqual(token(', '))
    expect(await stream.nextEvent()).toEqual(token('world'))
    expect(await stream.nextEvent()).toEqual({ kind: 'event', id: undefined, event: 'done', data: '{}' })
    expect(await stream.nextEvent()).toBe(undefined)
    await closed
  })
})
