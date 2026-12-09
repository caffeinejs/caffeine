import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'

import { $t } from '@caffeinejs/application/schema'
import { formatDuration, Second } from '@caffeinejs/std/duration'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { kHTTPContext } from '../../context.js'
import { compression } from '../compress/compress.js'
import { ErrConfiguration } from '../error/common.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { ErrInvalidPayloadType } from '../server/answer.js'
import { MAX_TIMEOUT } from '../server/settings.js'
import { parseStream, readStream, type StreamItem } from './_tests/read.js'
import { SSEChannel } from './channel.js'
import { lastEventID, SSE } from './sse.js'

const PREAMBLE = ':\n\n'
const COMMENT: StreamItem = { kind: 'comment', text: '' }

function item(data: string, id?: string, event?: string): StreamItem {
  return { kind: 'event', id, event, data }
}

/** Yields each of `events` as the source's events, whatever its shape. */
async function* emit(events: readonly unknown[]): AsyncGenerator<never, void> {
  for (const event of events) {
    yield event as never
  }
}

/** A source that yields `value` once, then waits until its stream's signal aborts. */
function hold(value: string): (signal: AbortSignal) => AsyncIterable<string> {
  return async function* (signal) {
    yield value
    await aborted(signal)
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
}

function latch(): PromiseWithResolvers<void> {
  return Promise.withResolvers<void>()
}

const encodings: readonly { readonly title: string; readonly events: readonly unknown[]; readonly text: string }[] = [
  { title: "writes a string as the event's data", events: ['hi'], text: 'data: hi\n\n' },
  {
    title: 'writes one data line per line, whatever the line break',
    events: ['a\nb\r\nc\rd'],
    text: 'data: a\ndata: b\ndata: c\ndata: d\n\n',
  },
  { title: 'keeps a trailing line break', events: ['a\n'], text: 'data: a\ndata: \n\n' },
  { title: 'keeps a leading space', events: [' a'], text: 'data:  a\n\n' },
  {
    title: 'writes any other data as JSON',
    events: [{ data: { n: 1 } }, { data: null }, { data: 7 }],
    text: 'data: {"n":1}\n\ndata: null\n\ndata: 7\n\n',
  },
  {
    title: 'writes an empty data line for empty data',
    events: [{ id: '1', data: '' }],
    text: 'id: 1\ndata: \n\n',
  },
  {
    title: 'writes comment, event, id, retry, then data',
    events: [{ data: 'x', retry: 5 * Second, id: '7', event: 'price', comment: 'note' }],
    text: ': note\nevent: price\nid: 7\nretry: 5000\ndata: x\n\n',
  },
  { title: 'rounds a retry up to whole milliseconds', events: [{ retry: 1.2 }], text: 'retry: 2\n\n' },
  { title: "writes an id of nothing, which resets the client's", events: [{ id: '' }], text: 'id: \n\n' },
  {
    title: 'writes each line of a comment as a comment, whatever the line break',
    events: [{ comment: 'a\nb\rc\r\nd' }],
    text: ': a\n: b\n: c\n: d\n\n',
  },
]

class Row {
  data = 'x'
}

const circular: Record<string, unknown> = {}
circular['self'] = circular

const refusals: readonly (readonly [string, unknown])[] = [
  ['an event name with \\n', { event: 'a\nb' }],
  ['an event name with \\r', { event: 'a\rb' }],
  ['a non-string event name', { event: 1 }],
  ['an id with \\n', { id: 'a\nb' }],
  ['an id with \\r', { id: 'a\rb' }],
  ['an id with \\0', { id: 'a\0b' }],
  ['a numeric id', { id: 1 }],
  ['a retry of -1', { retry: -1 }],
  ['a retry of NaN', { retry: NaN }],
  ['a retry of Infinity', { retry: Infinity }],
  ["a retry of '5'", { retry: '5' }],
  ['a non-string comment', { comment: 1 }],
  ['an unknown member', { id: '1', text: 'x' }],
  ['a symbol key', { data: 'x', [Symbol.iterator]: () => [][Symbol.iterator]() }],
  ['an empty object', {}],
  ['a bigint as data', { data: 1n }],
  ['a function as data', { data: () => 1 }],
  ['circular data', { data: circular }],
  ['bytes as data', { data: new Uint8Array(1) }],
  ['a SharedArrayBuffer as data', { data: new SharedArrayBuffer(1) }],
  [
    'data whose getter throws',
    {
      get data(): string {
        throw new Error('boom')
      },
    },
  ],
  [
    'an event whose Proxy throws on its prototype',
    new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('prototype trap')
        },
      },
    ),
  ],
  ['a Uint8Array item', new Uint8Array(1)],
  ['a number item', 5],
  ['an undefined item', undefined],
  ['a null item', null],
  ['an array item', ['x']],
  ['a class instance item', new Row()],
  [
    'a nested async generator item',
    (async function* () {
      yield 1
    })(),
  ],
]

const signals: Record<string, AbortSignal | undefined> = {}
const flags: Record<string, boolean> = { headSourceStarted: false, signalAbortedOnOpen: true }

const gated = latch()
const releases = {
  signal: latch(),
  finalized: latch(),
  syncGenerator: latch(),
  iterator: latch(),
  nodeStream: latch(),
  webStream: latch(),
  channel: latch(),
}
const channelOpened = latch()
const framePair = { opened: 0, both: latch() }

const channel = new SSEChannel()
const frameChannel = new SSEChannel()
const pairChannel = new SSEChannel()

const routes = new Router('/s')

routes.get('/plain').handler(() => SSE(emit(['a'])))
routes.get('/cache-set').handler(ctx => {
  ctx.header('cache-control', 'no-cache')
  return SSE(emit(['a']))
})
routes.get('/accel-set').handler(ctx => {
  ctx.header('x-accel-buffering', 'yes')
  return SSE(emit(['a']))
})
routes.get('/length-set').handler(ctx => {
  ctx.header('content-length', '5')
  return SSE(emit(['a']))
})
routes
  .get('/declared-text')
  .produces('text/plain')
  .handler(() => SSE(emit(['a'])))
routes
  .get('/sse-only')
  .schema({ response: { 200: { content: { 'text/event-stream': { schema: $t.String() } } } } })
  .produces('text/event-stream')
  .handler(() => SSE(emit(['a'])))

routes.get('/gated').handler(() =>
  SSE(
    (async function* () {
      await gated.promise
      yield 'x'
    })(),
  ),
)
routes.get('/signal').handler(() =>
  SSE(async function* (signal) {
    signals['open'] = signal
    flags['signalAbortedOnOpen'] = signal.aborted
    yield 'x'
  }),
)
routes.get('/head-source').handler(() =>
  SSE(() => {
    flags['headSourceStarted'] = true
    return emit(['x'])
  }),
)

for (const [index, row] of encodings.entries()) {
  routes.get(`/encode/${index}`).handler(() => SSE(emit(row.events)))
}
routes.get('/utf8').handler(() => SSE(emit(['é☕𝄞'])))
routes.get('/bom').handler(() => SSE(emit(['﻿x'])))
routes.get('/sync').handler(() =>
  SSE(
    (function* () {
      yield '1'
      yield '2'
    })(),
  ),
)
routes.get('/node-stream').handler(() => SSE(Readable.from(['1', '2'])))
routes.get('/web-stream').handler(() =>
  SSE(
    new ReadableStream<string>({
      start(controller) {
        controller.enqueue('1')
        controller.enqueue('2')
        controller.close()
      },
    }),
  ),
)
routes.get('/frame').handler(() =>
  SSE(signal => {
    const subscription = frameChannel.subscribe(signal)
    channelOpened.resolve()
    return subscription
  }),
)
routes.get('/own-bytes').handler(() =>
  SSE(signal => {
    const subscription = pairChannel.subscribe(signal)
    framePair.opened++
    if (framePair.opened === 2) {
      framePair.both.resolve()
    }
    return subscription
  }),
)

for (const [index, [, bad]] of refusals.entries()) {
  routes.get(`/refuse/${index}`).handler(() => SSE(emit(['ok', bad])))
}
const refusedItems = { webStream: latch(), nodeStream: latch(), response: latch() }
let refusedGenerator: AsyncGenerator<number> | undefined

routes
  .get('/refuse-held/web-stream')
  .handler(() => SSE(emit(['ok', new ReadableStream({ cancel: () => refusedItems.webStream.resolve() })])))
routes.get('/refuse-held/node-stream').handler(() => {
  const stream = new Readable({ objectMode: true, read: () => undefined })
  stream.once('close', () => refusedItems.nodeStream.resolve())
  return SSE(emit(['ok', stream]))
})
routes
  .get('/refuse-held/response')
  .handler(() => SSE(emit(['ok', new Response(new ReadableStream({ cancel: () => refusedItems.response.resolve() }))])))
routes.get('/refuse-held/generator').handler(() => {
  refusedGenerator = (async function* () {
    yield 1
  })()
  return SSE(emit(['ok', refusedGenerator]))
})
// A sync generator hands its value over as it is: an async one would read the Proxy's `then` itself.
routes.get('/refuse-held/get-trap').handler(() =>
  SSE(
    (function* () {
      yield 'ok'
      yield new Proxy(
        { data: 'x' },
        {
          get: () => {
            throw new Error('get trap')
          },
        },
      ) as never
    })(),
  ),
)
routes.get('/no-source').handler(() => SSE(() => 5 as never))
routes.get('/forge-data').handler(() => SSE(emit(['x\n\nevent: admin\ndata: y'])))
routes.get('/forge-comment').handler(() => SSE(emit([{ comment: 'x\rdata: evil', data: 'ok' }])))

routes.get('/ka/silent').handler(() => SSE(signal => silent(signal), { keepAlive: 10 * Second }))
routes.get('/ka/default').handler(() => SSE(signal => silent(signal)))
routes.get('/ka/flowing').handler(() =>
  SSE(
    async function* (signal) {
      await kaGate.promise
      yield 'e'
      await aborted(signal)
    },
    { keepAlive: 10 * Second },
  ),
)
routes.get('/ka/ends').handler(() => SSE(emit(['a']), { keepAlive: 10 * Second }))
routes.get('/ka/leaves').handler(() =>
  SSE(
    signal => {
      signal.addEventListener('abort', () => kaLeft.resolve(), { once: true })
      return hold('a')(signal)
    },
    { keepAlive: 10 * Second },
  ),
)

routes.get('/release/signal').handler(() =>
  SSE(async function* (signal) {
    signal.addEventListener('abort', () => releases.signal.resolve())
    yield 'a'
    await new Promise(() => undefined)
  }),
)
routes.get('/release/finally').handler(() =>
  SSE(async function* (signal) {
    try {
      yield 'a'
      await aborted(signal)
    } finally {
      releases.finalized.resolve()
    }
  }),
)
routes.get('/release/sync').handler(() =>
  SSE(
    (function* () {
      try {
        for (;;) {
          yield 'a'
        }
      } finally {
        releases.syncGenerator.resolve()
      }
    })(),
  ),
)
routes.get('/release/iterator').handler(() => {
  const source: AsyncIterable<string> = {
    [Symbol.asyncIterator]() {
      let reads = 0
      return {
        next: () => (reads++ === 0 ? Promise.resolve({ done: false, value: 'a' }) : new Promise(() => undefined)),
        return: () => {
          releases.iterator.resolve()
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
  return SSE(source)
})
routes.get('/release/node-stream').handler(() => {
  const stream = new Readable({ objectMode: true, read: () => undefined })
  stream.push('a')
  stream.on('close', () => releases.nodeStream.resolve())
  return SSE(stream)
})
routes.get('/release/web-stream').handler(() =>
  SSE(
    new ReadableStream<string>({
      start(controller) {
        controller.enqueue('a')
      },
      cancel() {
        releases.webStream.resolve()
      },
    }),
  ),
)
routes.get('/release/channel').handler(() =>
  SSE(signal => {
    const subscription = channel.subscribe(signal)
    signal.addEventListener('abort', () => releases.channel.resolve(), { once: true })
    channelOpened.resolve()
    return subscription
  }),
)

routes.get('/end/ends').handler(() =>
  SSE(async function* (signal) {
    signals['ends'] = signal
    yield 'a'
  }),
)
routes.get('/end/fails').handler(() =>
  SSE(
    (async function* () {
      yield 'a'
      throw new Error('source failed')
    })(),
  ),
)
// A sync generator throws from `next()` itself, before any promise exists.
const syncFailure = new Error('sync source failed')
routes.get('/end/sync-fails').handler(() =>
  SSE(
    (function* () {
      yield 'a'
      throw syncFailure
    })(),
  ),
)
routes.get('/release/left-before-open').handler(() =>
  SSE(signal => {
    flags['leftBeforeOpen'] = signal.aborted
    return emit(['a'])
  }),
)

routes.get('/last-event-id/absent').handler(ctx => ({ absent: lastEventID(ctx) === undefined }))
routes.get('/last-event-id').handler(ctx => ({ id: lastEventID(ctx) ?? null }))
routes
  .get('/last-event-id-number')
  .schema({ headers: $t.Object({ 'last-event-id': $t.Number() }) })
  .handler(ctx => ({ id: lastEventID(ctx) ?? null }))

async function* silent(signal: AbortSignal): AsyncGenerator<never, void> {
  await aborted(signal)
  yield* emit([])
}

const kaGate = latch()
const kaLeft = latch()
const kaWaiting = latch()
routes.get('/ka/waiting').handler(() =>
  SSE(
    async function* (signal) {
      await kaWaiting.promise
      yield 'e'
      await aborted(signal)
    },
    { keepAlive: 10 * Second },
  ),
)

// A fetch request whose client aborts: what the source's signal sees, and the first event once it is read.
const fetchLeft = latch()
routes.get('/release/fetch-abort').handler(() =>
  SSE(async function* (signal) {
    signal.addEventListener('abort', () => fetchLeft.resolve(), { once: true })
    yield 'a'
    await aborted(signal)
  }),
)

// Sources handed over as they are, waiting for their next event when a fetch request's client aborts.
const leftSources = { webStream: latch(), nodeStream: latch() }
routes.get('/release/fetch-abort/web-stream').handler(() =>
  SSE(
    new ReadableStream<string>({
      start(controller) {
        controller.enqueue('a')
      },
      cancel() {
        leftSources.webStream.resolve()
      },
    }),
  ),
)
routes.get('/release/fetch-abort/node-stream').handler(() => {
  const stream = new Readable({ objectMode: true, read: () => undefined })
  stream.push('a')
  stream.once('close', () => leftSources.nodeStream.resolve())
  return SSE(stream)
})

const app = createWebApplication().mount(routes)

function compressedRouter(handlerHeader: boolean) {
  return new Router('/s').get('/ok').handler(ctx => {
    if (handlerHeader) {
      ctx.header('cache-control', 'no-cache')
    }
    return SSE(emit(['a']))
  })
}

const identityApp = createWebApplication().use(compression()).mount(compressedRouter(false))
const compressedApp = createWebApplication()
  .use(compression(c => c.compressible(() => true)))
  .mount(compressedRouter(true))

beforeAll(async () => {
  await Promise.all([app.bootstrap(), identityApp.bootstrap(), compressedApp.bootstrap()])
})

afterAll(async () => {
  await Promise.all([app.close(), identityApp.close(), compressedApp.close()])
})

async function get(path: string, init?: RequestInit): Promise<Response> {
  return await app.fetch(new Request(`http://localhost/s${path}`, init))
}

/** The body of a stream that ends, past its preamble. */
async function bodyOf(res: Response): Promise<string> {
  const text = await res.text()
  expect(text.slice(0, PREAMBLE.length)).toBe(PREAMBLE)
  return text.slice(PREAMBLE.length)
}

/** Opens a stream and reads its preamble. */
async function started(path: string): Promise<ReturnType<typeof readStream>> {
  const stream = readStream(await get(path))
  expect(await stream.next()).toStrictEqual(COMMENT)
  return stream
}

describe('SSE() headers', () => {
  it('answers 200 under text/event-stream, without a charset', async () => {
    const res = await get('/plain')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    await res.body?.cancel()
  })

  it('forbids caching and transformation by default', async () => {
    const res = await get('/plain')

    expect(res.headers.get('cache-control')).toBe('no-store, no-transform')
    await res.body?.cancel()
  })

  it('keeps the Cache-Control a handler set', async () => {
    const res = await get('/cache-set')

    expect(res.headers.get('cache-control')).toBe('no-cache')
    await res.body?.cancel()
  })

  it('tells a buffering proxy to pass events on, unless the handler said otherwise', async () => {
    const byDefault = await get('/plain')
    const set = await get('/accel-set')

    expect(byDefault.headers.get('x-accel-buffering')).toBe('no')
    expect(set.headers.get('x-accel-buffering')).toBe('yes')
    await byDefault.body?.cancel()
    await set.body?.cancel()
  })

  it('drops a Content-Length the handler set', async () => {
    const res = await get('/length-set')

    expect(res.headers.get('content-length')).toBe(null)
    expect(await res.text()).toBe(`${PREAMBLE}data: a\n\n`)
  })

  it('sets no Connection header', async () => {
    const res = await get('/plain')

    expect(res.headers.get('connection')).toBe(null)
    await res.body?.cancel()
  })

  it('stands over the type a route declared', async () => {
    const res = await get('/declared-text')

    expect(res.headers.get('content-type')).toBe('text/event-stream')
    await res.body?.cancel()
  })

  it('opens for a route whose response lists only text/event-stream with a schema', async () => {
    const res = await get('/sse-only')

    expect(res.status).toBe(200)
    expect(await bodyOf(res)).toBe('data: a\n\n')
  })

  it('is left as identity under compression()', async () => {
    const res = await identityApp.fetch(
      new Request('http://localhost/s/ok', { headers: { 'accept-encoding': 'gzip' } }),
    )

    expect(res.headers.get('content-encoding')).toBe(null)
    expect(await bodyOf(res)).toBe('data: a\n\n')
  })

  it('is compressed only when the application selects the type and the handler replaced Cache-Control', async () => {
    const res = await compressedApp.fetch(
      new Request('http://localhost/s/ok', { headers: { 'accept-encoding': 'gzip' } }),
    )

    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(`${PREAMBLE}data: a\n\n`)
  })
})

describe('SSE() opening', () => {
  it('opens the stream before the source yields, so a client connects at once', async () => {
    const res = await get('/gated')

    expect(res.status).toBe(200)
    const stream = readStream(res)
    expect(await stream.next()).toStrictEqual(COMMENT)

    gated.resolve()
    expect(await stream.next()).toStrictEqual(item('x'))
    expect(await stream.next()).toBe(undefined)
  })

  it("hands a function source the stream's signal", async () => {
    const res = await get('/signal')

    expect(await bodyOf(res)).toBe('data: x\n\n')
    expect(signals['open']).toBeInstanceOf(AbortSignal)
    expect(flags['signalAbortedOnOpen']).toBe(false)
  })

  it('does not start the source of a HEAD request', async () => {
    const res = await get('/head-source', { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform')
    expect(await res.text()).toBe('')
    await new Promise(resolve => setImmediate(resolve))
    expect(flags['headSourceStarted']).toBe(false)
  })

  it('opens with an aborted signal when the server began closing first, and still sends what the source yields', async () => {
    let abortedOnOpen: boolean | undefined
    const closing = createWebApplication()
      .shutdown(s => s.drainDelay(0))
      .mount(
        new Router('/c')
          .get('/probe', () => 'ok')
          .get('/events', () =>
            SSE(signal => {
              abortedOnOpen = signal.aborted
              return emit(['x'])
            }),
          ),
      )
    await closing.bootstrap()
    const res = await closing.fetch(new Request('http://localhost/c/events'))

    const closed = closing.close()
    // A request after the close began is refused: the stream opens only after that.
    await vi.waitFor(async () => {
      expect((await closing.fetch(new Request('http://localhost/c/probe'))).status).toBe(503)
    })

    expect(await res.text()).toBe(`${PREAMBLE}data: x\n\n`)
    expect(abortedOnOpen).toBe(true)
    await closed
  })
})

describe('SSE() encoding', () => {
  it.each(encodings.map((row, index) => [row.title, index, row.text] as const))('%s', async (_title, index, text) => {
    const res = await get(`/encode/${index}`)

    expect(await bodyOf(res)).toBe(text)
  })

  it('sends text as UTF-8', async () => {
    const res = await get('/utf8')

    expect(new Uint8Array(await res.arrayBuffer())).toStrictEqual(new TextEncoder().encode(`${PREAMBLE}data: é☕𝄞\n\n`))
  })

  it('never starts the stream with a byte order mark', async () => {
    const res = await get('/bom')
    const bytes = new Uint8Array(await res.arrayBuffer())

    expect(bytes.slice(0, PREAMBLE.length)).toStrictEqual(new TextEncoder().encode(PREAMBLE))
    expect([...bytes.slice(PREAMBLE.length, PREAMBLE.length + 9)]).toStrictEqual([
      ...new TextEncoder().encode('data: '),
      0xef,
      0xbb,
      0xbf,
    ])
  })

  it.each(['sync', 'node-stream', 'web-stream'])('sends the events of a %s source', async path => {
    const res = await get(`/${path}`)

    expect(await bodyOf(res)).toBe('data: 1\n\ndata: 2\n\n')
  })

  it('sends a frame a channel encoded', async () => {
    const stream = await started('/frame')

    const read = stream.next()
    await channelOpened.promise
    frameChannel.publish('x')

    expect(await read).toStrictEqual(item('x'))
    await stream.cancel()
  })

  it('gives each subscriber its own bytes', async () => {
    const first = (await get('/own-bytes')).body!.getReader()
    const second = (await get('/own-bytes')).body!.getReader()
    await first.read()
    await second.read()

    const firstEvent = first.read()
    const secondEvent = second.read()
    await framePair.both.promise
    pairChannel.publish('x')
    const chunk = (await firstEvent).value!
    const other = (await secondEvent).value!
    expect(new TextDecoder().decode(chunk)).toBe('data: x\n\n')
    chunk.fill(0)

    expect(parseStream(new TextDecoder().decode(other))).toStrictEqual([item('x')])
    await first.cancel()
    await second.cancel()
  })
})

describe('SSE() refusals', () => {
  it.each(refusals.map(([title], index) => [title, index] as const))(
    'cuts the stream after the events before it, and keeps serving: %s',
    async (_title, index) => {
      const stream = await started(`/refuse/${index}`)

      expect(await stream.next()).toStrictEqual(item('ok'))
      await expect(stream.next()).rejects.toBeInstanceOf(ErrInvalidPayloadType)

      const next = await get('/plain')
      expect(next.status).toBe(200)
      await next.body?.cancel()
    },
  )

  it.each([
    ['web-stream', refusedItems.webStream],
    ['node-stream', refusedItems.nodeStream],
    ['response', refusedItems.response],
  ] as const)('releases a %s it refuses', async (name, released) => {
    const stream = await started(`/refuse-held/${name}`)

    expect(await stream.next()).toStrictEqual(item('ok'))
    await expect(stream.next()).rejects.toBeInstanceOf(ErrInvalidPayloadType)

    await released.promise
  })

  it('returns an async generator it refuses', async () => {
    const stream = await started('/refuse-held/generator')

    expect(await stream.next()).toStrictEqual(item('ok'))
    await expect(stream.next()).rejects.toBeInstanceOf(ErrInvalidPayloadType)

    expect(await refusedGenerator!.next()).toStrictEqual({ done: true, value: undefined })
  })

  it('refuses an event whose Proxy throws on every read, and keeps serving', async () => {
    const stream = await started('/refuse-held/get-trap')

    expect(await stream.next()).toStrictEqual(item('ok'))
    await expect(stream.next()).rejects.toBeInstanceOf(ErrInvalidPayloadType)

    const next = await get('/plain')
    expect(next.status).toBe(200)
    await next.body?.cancel()
  })

  it('cuts the stream after the preamble when a function source returns no source', async () => {
    const stream = await started('/no-source')

    await expect(stream.next()).rejects.toBeInstanceOf(ErrConfiguration)
    const next = await get('/plain')
    expect(next.status).toBe(200)
    await next.body?.cancel()
  })

  it('does not let data forge an event', async () => {
    const res = await get('/forge-data')

    expect(parseStream(await res.text())).toStrictEqual([COMMENT, item('x\n\nevent: admin\ndata: y')])
  })

  it('does not let a comment forge an event', async () => {
    const res = await get('/forge-comment')

    expect(parseStream(await res.text())).toStrictEqual([
      COMMENT,
      { kind: 'comment', text: 'x' },
      { kind: 'comment', text: 'data: evil' },
      item('ok'),
    ])
  })
})

describe('SSE() keep-alive', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends a comment once the stream was silent for keepAlive', async () => {
    const stream = await started('/ka/silent')
    let settled = false
    const read = stream.next().then(next => {
      settled = true
      return next
    })

    await vi.advanceTimersByTimeAsync(9_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await read).toStrictEqual(COMMENT)
    await stream.cancel()
  })

  it('keeps a comment back while events flow', async () => {
    const stream = await started('/ka/flowing')
    const first = stream.next()

    await vi.advanceTimersByTimeAsync(5_000)
    kaGate.resolve()
    expect(await first).toStrictEqual(item('e'))

    let settled = false
    const second = stream.next().then(next => {
      settled = true
      return next
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(await second).toStrictEqual(COMMENT)
    await stream.cancel()
  })

  it('defaults to 15 seconds', async () => {
    const stream = await started('/ka/default')
    let settled = false
    const read = stream.next().then(next => {
      settled = true
      return next
    })

    await vi.advanceTimersByTimeAsync(14_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await read).toStrictEqual(COMMENT)
    await stream.cancel()
  })

  it('leaves no timer behind when the stream ends', async () => {
    const stream = await started('/ka/ends')

    expect(await stream.next()).toStrictEqual(item('a'))
    expect(await stream.next()).toBe(undefined)

    expect(vi.getTimerCount()).toBe(0)
  })

  it('sends an event that came while the client read nothing at its next read, without waiting for a period', async () => {
    const stream = await started('/ka/waiting')
    // Silent periods while the client reads nothing: comments wait for it, until the connection takes no more.
    await vi.advanceTimersByTimeAsync(30_000)
    kaWaiting.resolve()
    // Runs what the event's arrival queued, and moves the clock no further.
    await vi.advanceTimersByTimeAsync(0)

    const items: (StreamItem | undefined)[] = []
    let next: StreamItem | undefined
    do {
      next = await stream.next()
      items.push(next)
    } while (next?.kind === 'comment')

    expect(items).toStrictEqual([...Array.from({ length: items.length - 1 }, () => COMMENT), item('e')])
    await stream.cancel()
  })

  it('leaves no timer behind when the client leaves', async () => {
    const stream = await started('/ka/leaves')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()
    await kaLeft.promise

    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('SSE() options', () => {
  function refused(build: () => unknown): ErrConfiguration {
    try {
      build()
    } catch (err) {
      expect(err).toBeInstanceOf(ErrConfiguration)
      expect((err as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
      return err as ErrConfiguration
    }
    throw new Error('Expected SSE() to refuse')
  }

  it.each([0, -1, NaN, Infinity, MAX_TIMEOUT + 1, '15s'])(
    'refuses a keepAlive no timer can wait out: %s',
    keepAlive => {
      const err = refused(() => SSE(emit([]), { keepAlive: keepAlive as never }))

      expect(err.message.split('\n')[0]).toBe(
        `Cannot build SSE(): "keepAlive" must be a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
      )
    },
  )

  it('refuses an option it does not know', () => {
    const err = refused(() => SSE(emit([]), { keepalive: 1 } as never))

    expect(err.message.split('\n')[0]).toBe('Cannot build SSE(): its options have a member that is not "keepAlive"')
  })

  it.each([null, 5])('refuses options that are not an object: %s', options => {
    const err = refused(() => SSE(emit([]), options as never))

    expect(err.message.split('\n')[0]).toBe('Cannot build SSE(): its options are not an object')
  })

  it.each([[[]], ['text'], [null], [{}], [5]])('refuses events that are not a source or a function: %j', events => {
    const err = refused(() => SSE(events as never))

    expect(err.message.split('\n')[0]).toBe(
      'Cannot build SSE(): its events are not an async iterable, a generator or a function that returns one',
    )
  })
})

describe('SSE() release', () => {
  it("aborts the stream's signal when the client leaves", async () => {
    const stream = await started('/release/signal')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()

    await releases.signal.promise
  })

  it("runs the finally of a generator that waits on the stream's signal", async () => {
    const stream = await started('/release/finally')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()

    await releases.finalized.promise
  })

  it('returns a sync generator', async () => {
    const stream = await started('/release/sync')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()

    await releases.syncGenerator.promise
  })

  it("calls return() on an iterable's iterator", async () => {
    const stream = await started('/release/iterator')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()

    await releases.iterator.promise
  })

  it('destroys a Node stream', async () => {
    const stream = await started('/release/node-stream')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()

    await releases.nodeStream.promise
  })

  it('cancels a web stream', async () => {
    const stream = await started('/release/web-stream')
    expect(await stream.next()).toStrictEqual(item('a'))

    await stream.cancel()

    await releases.webStream.promise
  })

  it('leaves the channel', async () => {
    const stream = await started('/release/channel')
    const read = stream.next()
    await channelOpened.promise
    channel.publish('a')
    expect(await read).toStrictEqual(item('a'))
    expect(channel.subscribers).toBe(1)

    await stream.cancel()

    await releases.channel.promise
    await new Promise(resolve => setImmediate(resolve))
    expect(channel.subscribers).toBe(0)
  })
})

describe('SSE() and a client that leaves without cancelling the body', () => {
  it('cuts the body and never calls its source function when the client left before the stream opened', async () => {
    const client = new AbortController()
    const res = await get('/release/left-before-open', { signal: client.signal })
    const reason = new Error('client left')

    client.abort(reason)

    await expect(res.text()).rejects.toBe(reason)
    expect(flags['leftBeforeOpen']).toBe(undefined)
  })

  it("aborts the stream's signal when a fetch request's client aborts", async () => {
    const client = new AbortController()
    const res = await get('/release/fetch-abort', { signal: client.signal })
    const stream = readStream(res)
    expect(await stream.next()).toStrictEqual(COMMENT)
    expect(await stream.next()).toStrictEqual(item('a'))

    client.abort()

    await fetchLeft.promise
    await expect(stream.next()).rejects.toBe(client.signal.reason)
  })

  it.each([
    ['web stream', 'web-stream', leftSources.webStream],
    ['Node stream', 'node-stream', leftSources.nodeStream],
  ] as const)('releases a %s waiting for its next event when the client aborts', async (_, path, released) => {
    const client = new AbortController()
    const stream = readStream(await get(`/release/fetch-abort/${path}`, { signal: client.signal }))
    expect(await stream.next()).toStrictEqual(COMMENT)
    expect(await stream.next()).toStrictEqual(item('a'))
    const pending = stream.next().catch(() => undefined)

    client.abort()

    await released.promise
    await pending
  })

  describe('on an application of its own', () => {
    let own: WebApplication<any, any, any> | undefined

    afterEach(async () => {
      await own?.close()
      own = undefined
    })

    async function serveOwn(build: (application: WebApplication<any, any, any>) => WebApplication<any, any, any>) {
      own = build(createWebApplication())
      await own.bootstrap()
      return own
    }

    // Handed over as they are, with nothing read past the preamble when the client aborts: no pull is pending.
    it.each([
      [
        'web stream',
        (released: () => void) =>
          new ReadableStream<string>({
            start(controller) {
              controller.enqueue('a')
            },
            cancel: released,
          }),
      ],
      [
        'Node stream',
        (released: () => void) => {
          const stream = new Readable({ objectMode: true, read: () => undefined })
          stream.push('a')
          stream.once('close', released)
          return stream
        },
      ],
    ] as const)('releases a %s when the client aborts before reading anything', async (_, source) => {
      const released = latch()
      const served = await serveOwn(a => a.mount(new Router('/n').get('/', () => SSE(source(released.resolve)))))
      const client = new AbortController()
      const res = await served.fetch(new Request('http://localhost/n', { signal: client.signal }))

      client.abort()

      await released.promise
      await expect(res.text()).rejects.toBe(client.signal.reason)
    })

    it("releases a source in its request's frame when the client aborts before reading anything", async () => {
      const inFrame = Promise.withResolvers<boolean>()
      const served = await serveOwn(a =>
        a.mount(
          new Router('/n').get('/', ctx => {
            const source: AsyncIterableIterator<string> = {
              [Symbol.asyncIterator]() {
                return this
              },
              next: () => new Promise<IteratorResult<string>>(() => undefined),
              return() {
                inFrame.resolve(served.container.get(kHTTPContext) === (ctx as unknown))
                return Promise.resolve({ done: true, value: undefined })
              },
            }
            return SSE(source)
          }),
        ),
      )
      const client = new AbortController()
      const res = await served.fetch(new Request('http://localhost/n', { signal: client.signal }))

      client.abort()

      expect(await inFrame.promise).toBe(true)
      await expect(res.text()).rejects.toBe(client.signal.reason)
    })

    // An onSend hook reads the body before the platform is handed it: nothing but the stream itself can end that read.
    it('releases the source an onSend hook is waiting on when the client aborts', async () => {
      const waiting = latch()
      const left = latch()
      const read = Promise.withResolvers<{ readonly done: boolean; readonly value?: Uint8Array }>()
      const served = await serveOwn(a =>
        a
          .onSend(async (_ctx, payload) => {
            const reader = (payload as ReadableStream<Uint8Array>).getReader()
            // The preamble, then the first event, which the source holds until its signal aborts.
            await reader.read()
            const next = reader.read()
            waiting.resolve()
            read.resolve(await next)
            reader.releaseLock()
          })
          .mount(
            new Router('/n').get('/', () =>
              SSE(async function* (signal) {
                signal.addEventListener('abort', () => left.resolve(), { once: true })
                await aborted(signal)
                yield* emit([])
              }),
            ),
          ),
      )
      const client = new AbortController()
      const answered = Promise.resolve(
        served.fetch(new Request('http://localhost/n', { signal: client.signal })),
      ).catch(() => undefined)
      await waiting.promise

      client.abort()

      await left.promise
      expect(await read.promise).toEqual({ done: true, value: undefined })
      await answered
    })

    // A source that waits on something else than its signal would hold the hook's read for as long as it waits.
    it('never calls its source function when the client left before an onSend hook asks for the first event', async () => {
      const paused = latch()
      const resume = latch()
      let called = false
      const read = Promise.withResolvers<{ readonly done: boolean; readonly value?: Uint8Array }>()
      const served = await serveOwn(a =>
        a
          .onSend(async (_ctx, payload) => {
            const reader = (payload as ReadableStream<Uint8Array>).getReader()
            // The preamble; the first event is asked for once the client has left.
            await reader.read()
            paused.resolve()
            await resume.promise
            read.resolve(await reader.read())
            reader.releaseLock()
          })
          .mount(
            new Router('/n').get('/', () =>
              SSE(() => {
                called = true
                return (async function* () {
                  // Waits on nothing its signal can end.
                  await new Promise<never>(() => undefined)
                  yield* emit([])
                })()
              }),
            ),
          ),
      )
      const client = new AbortController()
      const answered = Promise.resolve(
        served.fetch(new Request('http://localhost/n', { signal: client.signal })),
      ).catch(() => undefined)
      await paused.promise

      client.abort()
      resume.resolve()

      expect(await read.promise).toEqual({ done: true, value: undefined })
      expect(called).toBe(false)
      await answered
    })
  })
})

describe('SSE() under a forced close', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['before its onSend hook read the body', 0],
    ['after its onSend hook read the first event', 2],
  ] as const)('leaves no keep-alive timer behind when a forced close takes the answer back %s', async (_, reads) => {
    const sending = latch()
    const sendFails = latch()
    const forced = createWebApplication()
      .shutdown(s => s.drainDelay(0).shutdownTimeout(1 * Second))
      .onSend(async (_ctx, payload) => {
        // The preamble, then the first event: the body is being sent, and lets go of its reader.
        const reader = (payload as ReadableStream<Uint8Array>).getReader()
        for (let read = 0; read < reads; read++) {
          await reader.read()
        }
        reader.releaseLock()
        sending.resolve()
        await sendFails.promise
      })
      .mount(new Router('/held').get('/', () => SSE(hold('a'))))
    await forced.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const answered = Promise.resolve(forced.fetch(new Request('http://localhost/held'))).catch(() => undefined)
    await sending.promise
    let closed = false
    void forced.close().then(
      () => (closed = true),
      () => (closed = true),
    )
    while (!closed) {
      await vi.advanceTimersByTimeAsync(1 * Second)
      await new Promise(resolve => setImmediate(resolve))
    }
    sendFails.reject(new Error('the onSend hook failed after the close'))
    await answered
    await new Promise(resolve => setImmediate(resolve))

    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('SSE() end and failure', () => {
  it("ends the body when the source ends, and aborts the stream's signal", async () => {
    const stream = await started('/end/ends')

    expect(await stream.next()).toStrictEqual(item('a'))
    expect(await stream.next()).toBe(undefined)

    expect(signals['ends']?.aborted).toBe(true)
  })

  it('cuts the stream with the failure of a sync generator that throws, and keeps serving', async () => {
    const stream = await started('/end/sync-fails')

    expect(await stream.next()).toStrictEqual(item('a'))
    await expect(stream.next()).rejects.toBe(syncFailure)

    const next = await get('/plain')
    expect(next.status).toBe(200)
    await next.body?.cancel()
  })

  it('cuts the stream when the source fails, and keeps serving', async () => {
    const stream = await started('/end/fails')

    expect(await stream.next()).toStrictEqual(item('a'))
    await expect(stream.next()).rejects.toThrow('source failed')

    const next = await get('/plain')
    expect(next.status).toBe(200)
    await next.body?.cancel()
  })
})

describe('lastEventID()', () => {
  async function idOf(path: string, header?: string): Promise<unknown> {
    const res = await get(path, header === undefined ? {} : { headers: { 'last-event-id': header } })
    return ((await res.json()) as { id: unknown }).id
  }

  /** A header value as the wire carries it: one character per byte of the UTF-8 text. */
  function wire(text: string): string {
    return Buffer.from(text, 'utf8').toString('latin1')
  }

  it('is undefined for a request without the header', async () => {
    const res = await get('/last-event-id/absent')

    expect(await res.json()).toEqual({ absent: true })
  })

  it('reads an ASCII id as it is', async () => {
    expect(await idOf('/last-event-id', '42')).toBe('42')
  })

  it('decodes the id as UTF-8', async () => {
    expect(await idOf('/last-event-id', wire('é☕'))).toBe('é☕')
  })

  it('keeps a byte order mark that starts the id', async () => {
    expect(await idOf('/last-event-id', wire('﻿id'))).toBe('﻿id')
  })

  it('reads an empty header as an empty id', async () => {
    expect(await idOf('/last-event-id', '')).toBe('')
  })

  it("reads the id as sent, whatever the route's header schema makes of it", async () => {
    expect(await idOf('/last-event-id-number', '007')).toBe('007')
  })
})
