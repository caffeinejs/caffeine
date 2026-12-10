import { newNoopLogger } from '@caffeinejs/application/logger'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { TestProject } from 'vitest/node'

import { createWebApplication } from '../../../application.js'
import type { IContext } from '../../../context.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { cors } from '../../cors/cors.js'
import { Router } from '../../routing/programmatic/programmatic.js'
import { SSE, type SSEEvent } from '../sse.js'

// The origins the browser tests reach, injected with `inject('sseOrigins')`: the page's, and the one the event
// streams come from, which lets the page's origin read them with credentials.
interface SSEOrigins {
  readonly streams: string
  readonly pages: string
}

declare module 'vitest' {
  export interface ProvidedContext {
    sseOrigins: SSEOrigins
  }
}

// The page the tests load in an iframe: it opens the `EventSource` named by its query, and posts what happens to the
// framing page. `src` is the stream's URL, `events` the names of the events to listen for besides `message`, and
// `credentials` is `1` to send the cookies along.
const PAGE = `
const parentOrigin = new URL(document.referrer).origin
const post = message => parent.postMessage(message, parentOrigin)
addEventListener('message', e => { if (e.data === 'ping') post('pong') })
const params = new URL(location.href).searchParams
const source = new EventSource(params.get('src'), { withCredentials: params.get('credentials') === '1' })
const forward = e => post({ type: 'event', event: e.type, data: e.data, id: e.lastEventId })
source.addEventListener('open', () => post({ type: 'open' }))
source.addEventListener('message', forward)
for (const name of (params.get('events') ?? '').split(',')) {
  if (name !== '') {
    source.addEventListener(name, forward)
  }
}
source.addEventListener('error', () => post({ type: 'error', readyState: source.readyState }))
`

function html(ctx: IContext, body: string): string {
  ctx.header('content-type', 'text/html; charset=utf-8')
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`
}

const page = (ctx: IContext): string => html(ctx, `<script>${PAGE}</script>`)

const pageRoutes = [new Router('/page').get('/').handler(page)]

// State is per client: a key a test makes, so engines running at once do not share any.
const connections = new Map<string, number>()
const latches = new Map<string, PromiseWithResolvers<void>>()

function latch(key: string): PromiseWithResolvers<void> {
  let held = latches.get(key)
  if (held === undefined) {
    held = Promise.withResolvers<void>()
    latches.set(key, held)
  }
  return held
}

/** How many connections the key has made, this one included. */
function connect(ctx: IContext): number {
  const key = ctx.req.query('k') ?? ''
  const count = (connections.get(key) ?? 0) + 1
  connections.set(key, count)
  return count
}

function until(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve()
    } else {
      signal.addEventListener('abort', () => resolve(), { once: true })
    }
  })
}

// A stream whose first connection yields `first` and ends, and whose later ones yield what the client sent as its
// last id and stay open.
function reconnecting(first: readonly SSEEvent[]) {
  return (ctx: IContext) => {
    const opening = connect(ctx) === 1
    const resumed = ctx.req.header('last-event-id')
    return SSE(async function* (signal) {
      if (opening) {
        yield* first
        return
      }
      yield { data: resumed ?? 'none' }
      await until(signal)
    })
  }
}

const RETRY = { retry: 10 * Millisecond }

const streamRoutes = [
  new Router('/release').get('/').handler(ctx => {
    latch(ctx.req.query('k') ?? '').resolve()
    return html(ctx, '')
  }),
  new Router('/stream/basic').get('/').handler(ctx => {
    const held = latch(ctx.req.query('k') ?? '')
    return SSE(async function* (signal) {
      await Promise.race([held.promise, until(signal)])
      yield 'hi'
      yield 'a\nb'
      yield { data: { n: 1 } }
      yield { event: 'price', data: '7' }
      yield { id: '42', data: 'with id' }
      yield 'after id'
      await until(signal)
    })
  }),
  new Router('/stream/resume').get('/').handler(reconnecting([RETRY, { id: 'r-1', data: 'first' }])),
  new Router('/stream/prime').get('/').handler(reconnecting([RETRY, { id: 'p1', data: '' }])),
  new Router('/stream/idonly').get('/').handler(reconnecting([RETRY, { id: 'p2' }])),
  new Router('/stream/gone').get('/').handler(ctx => {
    if (connect(ctx) > 1) {
      ctx.status(204)
      return undefined
    }
    return SSE(async function* () {
      yield RETRY
      yield 'bye'
    })
  }),
  new Router('/stream/comments').get('/').handler(() =>
    SSE(async function* (signal) {
      yield { comment: 'ping' }
      yield 'one'
      await until(signal)
    }),
  ),
  new Router('/stream/forged').get('/').handler(() =>
    SSE(async function* (signal) {
      yield 'x\n\nevent: admin\ndata: y'
      await until(signal)
    }),
  ),
  new Router('/cookie').get('/').handler(ctx => {
    ctx.cookie('sse_sid', 'abc')
    return html(ctx, '')
  }),
  new Router('/stream/cookie').get('/').handler(ctx =>
    SSE(async function* (signal) {
      yield { data: ctx.req.cookie('sse_sid') === 'abc' ? 'match' : 'none' }
      await until(signal)
    }),
  ),
  ...pageRoutes,
]

// Starts the two Caffeine servers the browser tests use, and provides their origins. They end with the returned
// function.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const started: { close(): Promise<void> }[] = []

  async function close(): Promise<void> {
    await Promise.all(started.splice(0).map(app => app.close()))
    connections.clear()
    latches.clear()
  }

  const build = () =>
    createWebApplication({ adapter: adapter() })
      .logger(b => b.use(newNoopLogger()))
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .shutdown(s => s.shutdownTimeout(1 * Second))

  try {
    const pages = build().mount(...pageRoutes)
    started.push(pages)
    await pages.run()

    const streams = build()
      .use(cors(c => c.origins(pages.address!.origin).credentials()))
      .mount(...streamRoutes)
    started.push(streams)
    await streams.run()

    project.provide('sseOrigins', { streams: streams.address!.origin, pages: pages.address!.origin })
  } catch (error) {
    await close()
    throw error
  }

  return close
}
