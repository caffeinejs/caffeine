import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import { connect, type Socket } from 'node:net'
import { Readable } from 'node:stream'

import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { $i, CaffeineIoC, Profile, Scopes, type Provider } from '@caffeinejs/di'
import {
  Body,
  Catch,
  Controller,
  createWebApplication,
  ErrHTTPForbidden,
  ErrHTTPNotFound,
  ErrHTTPServiceUnavailable,
  ErrInvalidPayloadType,
  Get,
  IContext,
  Post,
  Router,
  constraint,
  type ConstraintStrategy,
  version,
  type ActionResult,
  type ErrorHandler,
  type HTTPPlugin,
  type WebApplication,
} from '@caffeinejs/http'
import { hijack, node } from '@caffeinejs/http-node'
import { compression } from '@caffeinejs/http/compress'
import { multipart, multipartBody } from '@caffeinejs/http/multipart'
import { KiB } from '@caffeinejs/std/bytes'
import { Hour, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrIdempotencyConfiguration, ErrIdempotencyKeyReused } from '../errors.js'
import { Idempotency } from '../feature.js'
import type {
  IdempotencyAcquireResult,
  IdempotencyClaim,
  IdempotencyCompleteOptions,
  IdempotencyLease,
  IdempotencyStoreCallOptions,
} from '../store.js'
import { MemoryIdempotencyStore } from '../store/memory/memory.js'
import { ErrHTTPIdempotencyKeyReused } from './errors.js'
import {
  HTTPIdempotencyContext,
  HTTPIdempotent,
  idempotency,
  type HTTPIdempotentExecution,
  type IdempotencyHTTPBuilder,
} from './http.js'

const opened: WebApplication[] = []

// The execution as the class reads it, without a container: these tests are about what the execution does.
function executionIn(ctx: IContext): HTTPIdempotentExecution | undefined {
  return new HTTPIdempotencyContext(ctx).execution
}

// A singleton that reaches the request-scoped class through a provider, as a controller does.
class Charges {
  constructor(private readonly idempotency: Provider<HTTPIdempotencyContext>) {}

  key(): string | undefined {
    return this.idempotency.get().execution?.key
  }
}

afterEach(async () => {
  vi.useRealTimers()
  for (const app of opened.splice(0)) {
    await app.close().catch(() => {})
  }
})

/** A memory store that counts `acquire` calls and can be made to reject or wait on a gate. */
class CountingStore extends MemoryIdempotencyStore {
  acquires = 0
  failAcquire = false
  gate: Promise<void> | undefined

  override async acquire(
    claim: IdempotencyClaim,
    options?: IdempotencyStoreCallOptions,
  ): Promise<IdempotencyAcquireResult> {
    this.acquires++
    if (this.failAcquire) {
      throw new Error('store down')
    }

    await this.gate
    return super.acquire(claim, options)
  }
}

/** A counting store that opens `settled` each time a record is completed or released. */
class SettlingStore extends CountingStore {
  settled = latch()

  override async complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: number,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    const done = await super.complete(lease, outcome, ttl, options)
    this.settled.open()
    return done
  }

  override async release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    const done = await super.release(lease, options)
    this.settled.open()
    return done
  }
}

/** A plugin whose `onSend` throws while `broken.on` is true, so the hooks after it never run. */
function brokenSend(broken: { on: boolean }): HTTPPlugin {
  return ({ server }) => {
    server.onSend(async (_ctx, payload) => {
      if (broken.on) {
        throw new Error('cannot sign the response')
      }

      return payload
    })
  }
}

/** A plugin whose `onSend` throws on the first answer only, so the error answer that replaces it passes. */
function failingSendOnce(): HTTPPlugin {
  let failed = false
  return ({ server }) => {
    server.onSend(async (_ctx, payload) => {
      if (!failed) {
        failed = true
        throw new Error('cannot sign the response')
      }

      return payload
    })
  }
}

/** What a handler throws when it never reached the payment provider. */
class ProviderUnreachable extends Error {}

interface Start {
  store?: CountingStore
  plugin?: (i: IdempotencyHTTPBuilder) => void
  profiles?: string[]
  decorators?: boolean
  before?: (app: WebApplication) => void
  after?: (app: WebApplication) => void
  maxOutcomeSize?: number
  lockTTL?: number
  retryAfter?: number
  logger?: Logger
}

async function start(routers: Router[], options: Start = {}): Promise<{ app: WebApplication; store: CountingStore }> {
  const store = options.store ?? new CountingStore()
  const container =
    options.profiles === undefined && options.decorators !== true
      ? new CaffeineIoC({ decorators: false })
      : new CaffeineIoC(options.profiles === undefined ? {} : { profiles: options.profiles })
  const app = createWebApplication({ adapter: node(), container, logger: options.logger }).install(
    Idempotency(i => {
      i.store(store)
      if (options.maxOutcomeSize !== undefined) {
        i.maxOutcomeSize(options.maxOutcomeSize)
      }
      if (options.lockTTL !== undefined) {
        i.lockTTL(options.lockTTL).storeTimeout(options.lockTTL / 4)
      }
      if (options.retryAfter !== undefined) {
        i.retryAfter(options.retryAfter)
      }
    }),
  )
  options.before?.(app)
  app.use(idempotency(options.plugin ?? (i => i.scope(false))))
  options.after?.(app)
  app.mount(...routers)
  opened.push(app)
  await app.bootstrap()
  return { app, store }
}

function post(app: WebApplication, path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

/** Sends `{}` to `path` under the key `k1`, on a socket the test destroys as a client that hangs up does. */
async function postOnSocket(app: WebApplication, path: string): Promise<Socket> {
  const { address } = await app.run({ host: '127.0.0.1', port: 0 })
  const socket = connect(address!.port, '127.0.0.1')
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\nIdempotency-Key: k1\r\n\r\n{}`,
  )
  return socket
}

/** Sends `{}` to `path` under the key `k1`, for a client that leaves once the returned controller aborts. */
function postAndLeave(app: WebApplication, path: string): AbortController {
  const client = new AbortController()
  void app
    .request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'k1' },
      body: '{}',
      signal: client.signal,
    })
    .catch(() => undefined)
  return client
}

function latch(): { promise: Promise<void>; open(): void } {
  let open!: () => void
  const promise = new Promise<void>(resolve => {
    open = resolve
  })
  return { promise, open }
}

/** A `POST` route whose first run opens `started`, waits for `gate` and ends as `first` does; a later one answers. */
function heldPayments(first: (ctx: IContext) => unknown, idempotencyOptions: object = {}, path = '/payments') {
  const started = latch()
  const gate = latch()
  const counter = { runs: 0 }
  const router = new Router('')
  router
    .post(path)
    .config({ idempotency: idempotencyOptions })
    .handler(async ctx => {
      counter.runs++
      if (counter.runs === 1) {
        started.open()
        await gate.promise
        return first(ctx)
      }

      return { ok: true }
    })
  return { router, started, gate, counter }
}

/** A `POST /export` that `storeIf` never keeps: it takes its response over, writes `part` and works until `gate`. */
function takenOver() {
  const gate = latch()
  const counter = { runs: 0 }
  const router = new Router('')
  router
    .post('/export')
    .config({ idempotency: { storeIf: () => false } })
    .handler(async ctx => {
      counter.runs++
      const outgoing = hijack(ctx).outgoing as ServerResponse
      outgoing.write('part')
      await gate.promise
    })
  return { router, gate, counter }
}

/** A logger, its children included, that records each warning's message and hands it to `onWarn`. */
function recordingLogger(warnings: string[], onWarn: (message: string) => void = () => {}): Logger {
  const logger: Logger = {
    ...newNoopLogger(),
    warn: (...args: unknown[]) => {
      const message = String(args.at(-1))
      warnings.push(message)
      onWarn(message)
    },
    child: () => logger,
  }
  return logger
}

/** A constraint strategy that derives its value from the request header `x-<name>`. */
function headerStrategy(name: string): ConstraintStrategy {
  return {
    name,
    mustMatchWhenDerived: true,
    storage: () => {
      const stores = new Map<unknown, unknown>()
      return { get: value => stores.get(value) ?? null, set: (value, store) => void stores.set(value, store) }
    },
    deriveConstraint: req => req.header(`x-${name}`) ?? null,
  } as ConstraintStrategy
}

async function hexOf(response: Response): Promise<string> {
  return Buffer.from(await response.arrayBuffer()).toString('hex')
}

function form(amount: string): FormData {
  const body = new FormData()
  body.set('amount', amount)
  return body
}

/** The reasons of the rejections nothing handled while `work` ran. */
async function unhandledDuring(work: () => unknown): Promise<unknown[]> {
  const unhandled: unknown[] = []
  const track = (reason: unknown) => void unhandled.push(reason)
  process.on('unhandledRejection', track)
  try {
    await work()
    // Reported once the microtasks of the turn that rejected have run.
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    process.off('unhandledRejection', track)
  }

  return unhandled
}

async function codeOf(response: Response): Promise<string | undefined> {
  return ((await response.json()) as { code?: string }).code
}

async function startupCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    return (error as { code?: string }).code
  }

  return undefined
}

function payments(counter: { runs: number }, idempotencyOptions: object = {}): Router {
  const router = new Router('')
  router
    .post('/payments')
    .status(201)
    .config({ idempotency: idempotencyOptions })
    .handler(ctx => {
      counter.runs++
      return { id: `p-${counter.runs}`, body: ctx.req.body() }
    })
  return router
}

describe('idempotency()', () => {
  it('replays the first response, byte for byte, and runs the handler once', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)])

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const firstBody = await first.text()
    const second = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(201)
    expect(first.headers.get('idempotent-replayed')).toBe(null)
    expect(second.status).toBe(201)
    expect(await second.text()).toBe(firstBody)
    expect(second.headers.get('content-type')).toBe(first.headers.get('content-type'))
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(counter.runs).toBe(1)
  })

  it('replays what an onBeforeSerialization hook left of the first response, without running it again', async () => {
    const hook = vi.fn((_ctx: IContext, value: unknown) => ({ wrapped: value }))
    const router = new Router('')
    router
      .post('/payments')
      .config({ idempotency: {} })
      .onBeforeSerialization(hook)
      .handler(ctx => ctx.status(201).body({ id: 'p-1' }))
    const { app } = await start([router])

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const second = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(await first.text()).toBe('{"wrapped":{"id":"p-1"}}')
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(second.status).toBe(201)
    expect(await second.text()).toBe('{"wrapped":{"id":"p-1"}}')
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('refuses a request without a key, unless the route makes the key optional', async () => {
    const strict = { runs: 0 }
    const { app } = await start([payments(strict)])

    const refused = await post(app, '/payments', { amount: 10 })

    expect(refused.status).toBe(400)
    expect(await codeOf(refused)).toBe('ERR_HTTP_IDEMPOTENCY_KEY_REQUIRED')
    expect(strict.runs).toBe(0)

    const loose = { runs: 0 }
    const optional = await start([payments(loose, { required: false })])
    expect((await post(optional.app, '/payments', { amount: 10 })).status).toBe(201)
    expect((await post(optional.app, '/payments', { amount: 10 })).status).toBe(201)
    expect(loose.runs).toBe(2)
  })

  it('refuses a key that is too long or outside printable ASCII', async () => {
    const { app } = await start([payments({ runs: 0 })])

    const long = await post(app, '/payments', {}, { 'idempotency-key': 'k'.repeat(256) })
    const accented = await post(app, '/payments', {}, { 'idempotency-key': 'café' })

    expect([long.status, await codeOf(long)]).toEqual([400, 'ERR_HTTP_IDEMPOTENCY_KEY_INVALID'])
    expect([accented.status, await codeOf(accented)]).toEqual([400, 'ERR_HTTP_IDEMPOTENCY_KEY_INVALID'])
  })

  it('answers 400 for an invalid key on a route whose own fingerprint works', async () => {
    const { app } = await start([payments({ runs: 0 }, { fingerprint: () => 'f' })])

    const long = await post(app, '/payments', {}, { 'idempotency-key': 'k'.repeat(300) })

    expect([long.status, await codeOf(long)]).toEqual([400, 'ERR_HTTP_IDEMPOTENCY_KEY_INVALID'])
  })

  it('reads a quoted key as the same key', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)])

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': '"abc"' })
    const second = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'abc' })

    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(counter.runs).toBe(1)
  })

  it('reads the key from the route option in place of the header', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter, { key: (ctx: IContext) => ctx.req.query('k') })])

    await post(app, '/payments?k=q1', { amount: 10 }, { 'idempotency-key': 'h1' })
    const second = await post(app, '/payments?k=q1', { amount: 10 }, { 'idempotency-key': 'h2' })

    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(counter.runs).toBe(1)
  })

  it('refuses the same key with another body, route or query, and replays reordered JSON', async () => {
    const counter = { runs: 0 }
    const router = payments(counter)
    router
      .post('/refunds')
      .config({ idempotency: {} })
      .handler(() => ({ ok: true }))
    const { app } = await start([router])

    await post(app, '/payments', { amount: 10, currency: 'EUR' }, { 'idempotency-key': 'k1' })
    const otherBody = await post(app, '/payments', { amount: 20, currency: 'EUR' }, { 'idempotency-key': 'k1' })
    const otherRoute = await post(app, '/refunds', { amount: 10, currency: 'EUR' }, { 'idempotency-key': 'k1' })
    const otherQuery = await post(app, '/payments?x=1', { amount: 10, currency: 'EUR' }, { 'idempotency-key': 'k1' })
    const reordered = await post(app, '/payments', { currency: 'EUR', amount: 10 }, { 'idempotency-key': 'k1' })

    expect([otherBody.status, await codeOf(otherBody)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
    expect(otherRoute.status).toBe(422)
    expect(otherQuery.status).toBe(422)
    expect(reordered.headers.get('idempotent-replayed')).toBe('true')
    expect(counter.runs).toBe(1)
  })

  it('answers a concurrent duplicate 409 with a Retry-After rounded up to whole seconds', async () => {
    const gate = latch()
    const slow = async (path: string, options: Start = {}) => {
      const started = latch()
      const router = new Router('')
      router
        .post(path)
        .config({ idempotency: {} })
        .handler(async () => {
          started.open()
          await gate.promise
          return { ok: true }
        })
      const { app } = await start([router], options)
      const first = post(app, path, {}, { 'idempotency-key': 'k1' })
      await started.promise
      return { first, duplicate: await post(app, path, {}, { 'idempotency-key': 'k1' }) }
    }

    const byDefault = await slow('/slow')
    const advised = await slow('/slow-advised', { retryAfter: 2500 * Millisecond })
    gate.open()
    await Promise.all([byDefault.first, advised.first])

    expect([byDefault.duplicate.status, await codeOf(byDefault.duplicate)]).toEqual([
      409,
      'ERR_HTTP_IDEMPOTENCY_KEY_IN_FLIGHT',
    ])
    expect(byDefault.duplicate.headers.get('retry-after')).toBe('1')
    expect(advised.duplicate.headers.get('retry-after')).toBe('3')
  })

  it('holds a route on the lock settings it sets, and another on those of the instance', async () => {
    const slow = heldPayments(
      () => ({ ok: true }),
      { lockTTL: 30 * Minute, maxLockHold: 3 * Hour, retryAfter: 30 * Second },
      '/exports',
    )
    const plain = heldPayments(() => ({ ok: true }))
    const { app } = await start([slow.router, plain.router], { lockTTL: 3 * Minute })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const send = (path: string) => post(app, path, {}, { 'idempotency-key': path })

    const first = [send('/exports'), send('/payments')]
    await Promise.all([slow.started.promise, plain.started.promise])
    await vi.advanceTimersByTimeAsync(59 * Minute)
    const beforeOneHour = [await send('/exports'), await send('/payments')]
    await vi.advanceTimersByTimeAsync(4 * Minute)
    const pastOneHour = [await send('/exports'), await send('/payments')]
    await vi.advanceTimersByTimeAsync(2 * Hour)
    // No longer renewed, the lease lasts the route's own lockTTL from its last renewal.
    const pastThreeHours = await send('/exports')
    await vi.advanceTimersByTimeAsync(30 * Minute)
    const lapsed = await send('/exports')
    slow.gate.open()
    plain.gate.open()
    await Promise.all(first)

    expect(beforeOneHour.map(response => [response.status, response.headers.get('retry-after')])).toEqual([
      [409, '30'],
      [409, '1'],
    ])
    expect(pastOneHour.map(response => response.status)).toEqual([409, 200])
    expect([pastThreeHours.status, lapsed.status]).toEqual([409, 200])
    expect([slow.counter.runs, plain.counter.runs]).toEqual([2, 2])
  })

  it('aborts the signal of a handler at the maxLockHold of its route, and still replays what it answers', async () => {
    const started = latch()
    let signal!: AbortSignal
    const router = new Router('')
    router
      .post('/slow')
      .config({ idempotency: { maxLockHold: 2 * Second } })
      .handler(async ctx => {
        signal = executionIn(ctx)!.signal
        started.open()
        await once(signal, 'abort')
        return { id: 1 }
      })
    const { app } = await start([router])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const first = post(app, '/slow', {}, { 'idempotency-key': 'k1' })
    await started.promise
    await vi.advanceTimersByTimeAsync(2 * Second - 1 * Millisecond)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)

    expect(signal.aborted).toBe(true)
    expect((await first).status).toBe(200)
    expect((await post(app, '/slow', {}, { 'idempotency-key': 'k1' })).headers.get('idempotent-replayed')).toBe('true')
  })

  it('replays a 500 the handler threw, unless storeIf keeps server errors out', async () => {
    const runs = { sticky: 0, retried: 0 }
    const router = new Router('')
    router
      .post('/sticky')
      .config({ idempotency: {} })
      .handler(() => {
        runs.sticky++
        throw new Error('charge failed after the provider took the money')
      })
    router
      .post('/retried')
      .config({ idempotency: { storeIf: (ctx: IContext) => ctx.statusCode < 500 } })
      .handler(() => {
        runs.retried++
        throw new Error('boom')
      })
    const { app } = await start([router])

    const first = await post(app, '/sticky', {}, { 'idempotency-key': 'k1' })
    const firstBody = await first.text()
    const second = await post(app, '/sticky', {}, { 'idempotency-key': 'k1' })
    await post(app, '/retried', {}, { 'idempotency-key': 'k2' })
    await post(app, '/retried', {}, { 'idempotency-key': 'k2' })

    expect(first.status).toBe(500)
    expect(second.status).toBe(500)
    expect(await second.text()).toBe(firstBody)
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(runs).toEqual({ sticky: 1, retried: 2 })
  })

  it('runs the retry of the one failure storeIf releases, and replays any other', async () => {
    const runs = { unreachable: 0, charged: 0 }
    const router = new Router('')
    router
      .post('/unreachable')
      .config({ idempotency: { storeIf: (_ctx, error) => !(error instanceof ProviderUnreachable) } })
      .handler(() => {
        runs.unreachable++
        if (runs.unreachable === 1) {
          throw new ProviderUnreachable('no connection')
        }

        return { ok: true }
      })
    router
      .post('/charged')
      .config({ idempotency: { storeIf: (_ctx, error) => !(error instanceof ProviderUnreachable) } })
      .handler(() => {
        runs.charged++
        throw new Error('failed after the provider took the money')
      })
    const { app } = await start([router])

    const unreachable = await post(app, '/unreachable', {}, { 'idempotency-key': 'k1' })
    const released = await post(app, '/unreachable', {}, { 'idempotency-key': 'k1' })
    const charged = await post(app, '/charged', {}, { 'idempotency-key': 'k2' })
    const replayed = await post(app, '/charged', {}, { 'idempotency-key': 'k2' })

    expect([unreachable.status, released.status, released.headers.get('idempotent-replayed')]).toEqual([500, 200, null])
    expect([charged.status, replayed.status, replayed.headers.get('idempotent-replayed')]).toEqual([500, 500, 'true'])
    expect(runs).toEqual({ unreachable: 2, charged: 1 })
  })

  it('hands the plugin storeIf the error the handler threw, and undefined for a 503 it answered', async () => {
    const failure = new Error('charge failed')
    const seen: unknown[] = []
    const router = new Router('')
    router
      .post('/thrown')
      .config({ idempotency: {} })
      .handler(() => {
        throw failure
      })
    router
      .post('/answered')
      .config({ idempotency: {} })
      .handler(ctx => ctx.status(503).body({ reason: 'closed for the night' }))
    const { app } = await start([router], {
      plugin: i =>
        i.scope(false).storeIf((_ctx, error) => {
          seen.push(error)
          return true
        }),
    })

    await post(app, '/thrown', {}, { 'idempotency-key': 'k1' })
    await post(app, '/answered', {}, { 'idempotency-key': 'k2' })

    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(failure)
    expect(seen[1]).toBe(undefined)
  })

  it('hands storeIf the error of an onSend hook that failed a response the handler had answered', async () => {
    const failure = new Error('cannot sign the response')
    const seen: unknown[] = []
    const store = new SettlingStore()
    const failing: HTTPPlugin = ({ server }) => {
      server.onSend(async () => {
        throw failure
      })
    }
    const { app } = await start([payments({ runs: 0 })], {
      store,
      before: a => a.use(failing),
      plugin: i =>
        i.scope(false).storeIf((_ctx, error) => {
          seen.push(error)
          return true
        }),
    })

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    await store.settled.promise

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(failure)
  })

  it('gives storeIf the error of its own request when another of the route fails beside it', async () => {
    const seen = new Map<string | undefined, unknown>()
    const failure = new Error('charge failed')
    const started = latch()
    const held = latch()
    const storeIf = (ctx: IContext, error?: Error) => {
      seen.set(ctx.req.header('idempotency-key'), error)
      return true
    }
    const router = new Router('')
    router
      .post('/payments')
      .config({ idempotency: { storeIf } })
      .handler(async ctx => {
        if (ctx.req.header('idempotency-key') === 'fails') {
          throw failure
        }

        started.open()
        await held.promise
        return { ok: true }
      })
    const { app } = await start([router])

    const answered = post(app, '/payments', {}, { 'idempotency-key': 'answers' })
    await started.promise
    await post(app, '/payments', {}, { 'idempotency-key': 'fails' })
    held.open()
    await answered

    expect(seen.size).toBe(2)
    expect(seen.get('fails')).toBe(failure)
    expect(seen.get('answers')).toBe(undefined)
  })

  it('hands storeIf what kept the answer of a handler from being written', async () => {
    const failure = new Error('the export stopped')
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    const seen: unknown[] = []
    const router = new Router('')
    router
      .post('/circular')
      .config({ idempotency: {} })
      .handler(() => circular)
    router
      .post('/stream')
      .config({ idempotency: {} })
      .handler(
        () =>
          new Readable({
            read() {
              this.destroy(failure)
            },
          }),
      )
    const { app } = await start([router], {
      plugin: i =>
        i.scope(false).storeIf((_ctx, error) => {
          seen.push(error)
          return true
        }),
    })

    await post(app, '/circular', {}, { 'idempotency-key': 'k1' })
    await post(app, '/stream', {}, { 'idempotency-key': 'k2' })

    expect(seen).toHaveLength(2)
    expect(seen[0]).toBeInstanceOf(TypeError)
    expect(seen[1]).toBe(failure)
  })

  it('hands storeIf the error the handler threw, not the answer an error handler gave for it', async () => {
    const failure = new ProviderUnreachable('no connection')
    const seen: { status: number; error: unknown }[] = []
    const router = new Router('')
    router
      .post('/payments')
      .config({ idempotency: {} })
      .handler(() => {
        throw failure
      })
    const { app } = await start([router], {
      profiles: ['idempotency-unreachable-handler'],
      before: a => a.errorHandling(e => e.globalHandlers(UnreachableHandler)),
      plugin: i =>
        i.scope(false).storeIf((ctx, error) => {
          seen.push({ status: ctx.statusCode, error })
          return true
        }),
    })

    await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect(seen).toHaveLength(1)
    expect(seen[0].status).toBe(424)
    expect(seen[0].error).toBe(failure)
  })

  it('hands storeIf the timeout of a handler that timed out', async () => {
    const started = latch()
    const seen: unknown[] = []
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(async () => {
        started.open()
        await new Promise<never>(() => {})
      })
    const { app } = await start([router], {
      plugin: i =>
        i.scope(false).storeIf((_ctx, error) => {
          seen.push(error)
          return true
        }),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    await started.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    await pending

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
  })

  // The error answer then passes, so the plugin's last onSend settles the record, not onRequestEnd.
  it('runs the handler again when storeIf releases every failure and an onSend hook failed once', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], {
      before: a => a.use(failingSendOnce()),
      plugin: i => i.scope(false).storeIf((_ctx, error) => error === undefined),
    })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(500)
    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([201, null])
    expect(counter.runs).toBe(2)
  })

  it('refuses the retry of a request whose storeIf threw, without running the handler again', async () => {
    const counter = { runs: 0 }
    const storeIf = (): boolean => {
      throw new Error('storeIf is broken')
    }
    const warnings: string[] = []
    const { app } = await start([payments(counter, { storeIf })], { logger: recordingLogger(warnings) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(201)
    expect(retry.status).toBe(409)
    expect(await codeOf(retry)).toBe('ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE')
    expect(counter.runs).toBe(1)
    expect(warnings.filter(w => w.startsWith('Cannot decide how to store'))).toEqual([
      'Cannot decide how to store the response of "POST /payments"; a retry is refused',
    ])
  })

  // Hooks added from onRoute run last: an earlier onSend that throws keeps this plugin's from running at all.
  it('refuses the retry of a request whose response an earlier onSend hook kept from being stored', async () => {
    const counter = { runs: 0 }
    const broken = { on: true }
    const store = new SettlingStore()
    const { app } = await start([payments(counter)], { store, before: a => a.use(brokenSend(broken)) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    await store.settled.promise
    broken.on = false
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(500)
    expect(retry.status).toBe(409)
    expect(await codeOf(retry)).toBe('ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE')
    expect(counter.runs).toBe(1)
  })

  // The failed answer is taken back and the error answer gets an onSend pass of its own: what it captures there is not
  // what the handler answered, and must not be replayed in its place.
  it('refuses the retry of a request whose onSend failed once, though the error answer then passed', async () => {
    const counter = { runs: 0 }
    const store = new SettlingStore()
    const { app } = await start([payments(counter)], { store, before: a => a.use(failingSendOnce()) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    await store.settled.promise
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(500)
    expect(retry.status).toBe(409)
    expect(await codeOf(retry)).toBe('ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE')
    expect(counter.runs).toBe(1)
  })

  // Placed first by a plugin registered earlier, the failing hook runs ahead of this plugin's capture: the error answer's
  // pass is the first the capture sees.
  it('refuses the retry of a request whose onSend placed first failed once, though the error answer then passed', async () => {
    const counter = { runs: 0 }
    const broken = { on: true }
    const store = new SettlingStore()
    const failsOnceFirst: HTTPPlugin = ({ server }) => {
      server.onRoute(route => {
        route.onSend(
          async (_ctx, payload) => {
            if (broken.on) {
              broken.on = false
              throw new Error('cannot sign the response')
            }

            return payload
          },
          { position: 'first' },
        )
      })
    }
    const { app } = await start([payments(counter)], { store, before: a => a.use(failsOnceFirst) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    await store.settled.promise
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(500)
    expect(retry.status).toBe(409)
    expect(await codeOf(retry)).toBe('ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE')
    expect(counter.runs).toBe(1)
  })

  it('runs the retry of a request whose response an earlier onSend hook kept, when storeIf answers false', async () => {
    const counter = { runs: 0 }
    const broken = { on: true }
    const store = new SettlingStore()
    const { app } = await start([payments(counter, { storeIf: () => false })], {
      store,
      before: a => a.use(brokenSend(broken)),
    })

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    await store.settled.promise
    broken.on = false
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(retry.status).toBe(201)
    expect(retry.headers.get('idempotent-replayed')).toBe(null)
    expect(counter.runs).toBe(2)
  })

  it('replays a 404 the handler answered', async () => {
    const counter = { runs: 0 }
    const router = new Router('')
    router
      .post('/missing')
      .config({ idempotency: {} })
      .handler(ctx => {
        counter.runs++
        return ctx.notFound({ reason: 'no such order' })
      })
    const { app } = await start([router])

    await post(app, '/missing', {}, { 'idempotency-key': 'k1' })
    const second = await post(app, '/missing', {}, { 'idempotency-key': 'k1' })

    expect(second.status).toBe(404)
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(counter.runs).toBe(1)
  })

  // Validation answers 422 before any onBeforeHandler of the plugin runs.
  it('never claims a key for a request whose body fails validation', async () => {
    const router = new Router('')
    router
      .post('/validated')
      .schema({ body: $t.Object({ amount: $t.Number() }) })
      .config({ idempotency: {} })
      .handler(() => ({ ok: true }))
    const { app, store } = await start([router])

    const first = await post(app, '/validated', { amount: 'ten' }, { 'idempotency-key': 'k1' })
    const second = await post(app, '/validated', { amount: 'ten' }, { 'idempotency-key': 'k1' })

    expect([first.status, second.status]).toEqual([422, 422])
    expect(store.acquires).toBe(0)
  })

  it('keeps scopes apart, and answers 500 without running when the scope function returns nothing', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], { plugin: i => i.scope(ctx => ctx.req.header('x-tenant')) })

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1', 'x-tenant': 'a' })
    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1', 'x-tenant': 'b' })
    const anonymous = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(counter.runs).toBe(2)
    expect(anonymous.status).toBe(500)
  })

  // Read as text, each of these is one scope for every caller: one tenant's retry received another's response.
  for (const [label, scope, what] of [
    ['a Promise', () => Promise.resolve('a'), 'a Promise'],
    ['an object', () => ({ id: 'a' }), 'an object'],
    ['NaN', () => Number.NaN, 'NaN'],
    ['Infinity', () => Number.POSITIVE_INFINITY, 'Infinity'],
  ] as const) {
    it(`answers 500 without claiming or running when the scope function returns ${label}`, async () => {
      const counter = { runs: 0 }
      const errors: Error[] = []
      const { app, store } = await start([payments(counter)], {
        plugin: i => i.scope(scope as unknown as () => string),
        before: a => a.onError((_ctx, error) => void errors.push(error as Error)),
      })

      const response = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

      expect(response.status).toBe(500)
      expect(errors.map(error => error.message.split('\n')[0])).toEqual([
        `Cannot scope the idempotency key for "POST /payments": the scope function returned ${what}`,
      ])
      expect([counter.runs, store.acquires]).toEqual([0, 0])
    })
  }

  // Two listeners may bind one path to different handlers: the second replayed the first one's response.
  it('refuses a key first used on another listener, without running its handler', async () => {
    const runs: string[] = []
    const report = (name: string) => {
      const router = new Router('')
      router
        .post('/report')
        .config({ idempotency: {} })
        .handler(() => {
          runs.push(name)
          return { from: name }
        })
      return router
    }
    const { app } = await start([report('primary')], {
      before: a =>
        a.listener('admin', l =>
          l
            .server(() => ({ listen: { port: 0 } }))
            .use(idempotency(i => i.scope(false)))
            .mount(report('admin')),
        ),
    })

    const first = await post(app, '/report', {}, { 'idempotency-key': 'k1' })
    const second = await app.listeners.get('admin')!.fetch(
      new Request('http://localhost/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'k1' },
        body: '{}',
      }),
    )

    expect(await first.json()).toEqual({ from: 'primary' })
    expect([second.status, await codeOf(second)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
    expect(runs).toEqual(['primary'])
  })

  it('tells a request with no body from one whose body is null', async () => {
    const router = new Router('')
    router
      .post('/maybe')
      .config({ idempotency: {} })
      .handler(ctx => ({ absent: ctx.req.body() === undefined }))
    const { app } = await start([router])

    const absent = await app.request('/maybe', { method: 'POST', headers: { 'idempotency-key': 'k1' } })
    const nulled = await post(app, '/maybe', null, { 'idempotency-key': 'k1' })

    expect(await absent.json()).toEqual({ absent: true })
    expect([nulled.status, await codeOf(nulled)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
  })

  // multipart() leaves the body unread for the handler: every form fingerprinted alike, and one replayed another's.
  it('refuses a multipart body on a route with no fingerprint of its own, warning once, and still takes JSON', async () => {
    const warnings: string[] = []
    const counter = { runs: 0 }
    const { app, store } = await start([payments(counter)], {
      logger: recordingLogger(warnings),
      before: a => a.use(multipart()),
    })
    const send = (amount: string) =>
      app.request('/payments', { method: 'POST', headers: { 'idempotency-key': 'k1' }, body: form(amount) })

    const first = await send('5')
    const second = await send('10')

    expect([first.status, await codeOf(first)]).toEqual([415, 'ERR_HTTP_UNSUPPORTED_MEDIA_TYPE'])
    expect(second.status).toBe(415)
    expect([counter.runs, store.acquires]).toEqual([0, 0])
    expect(warnings.filter(w => w.startsWith('Cannot fingerprint a multipart body of "POST /payments"'))).toHaveLength(
      1,
    )

    const json = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k2' })
    expect([json.status, counter.runs]).toEqual([201, 1])
  })

  it('answers 415 to a multipart body even when the logger throws on the warning', async () => {
    const { app } = await start([payments({ runs: 0 })], {
      logger: recordingLogger([], () => {
        throw new Error('the log is full')
      }),
      before: a => a.use(multipart()),
    })

    const response = await app.request('/payments', {
      method: 'POST',
      headers: { 'idempotency-key': 'k1' },
      body: form('5'),
    })

    expect(response.status).toBe(415)
  })

  // multipart() decides from the header as it was sent, so a schema that rewrites it must not hide the form.
  it('refuses a multipart body whose content type a headers schema rewrites', async () => {
    const rewriting = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: (value: unknown) => ({ value: { ...(value as object), 'content-type': 'form' } }),
      },
    }
    let runs = 0
    const router = new Router('')
    router
      .post('/rewritten')
      .schema({ headers: rewriting })
      .config({ idempotency: {} })
      .handler(() => ({ runs: ++runs }))
    const { app } = await start([router], { before: a => a.use(multipart()) })

    const response = await app.request('/rewritten', {
      method: 'POST',
      headers: { 'idempotency-key': 'k1' },
      body: form('5'),
    })

    expect([response.status, runs]).toEqual([415, 0])
  })

  // A query builder is a thenable, not a Promise: hashed unawaited, two of them could read alike.
  for (const [label, later] of [
    ['an async fingerprint', async (value: unknown) => value],
    // eslint-disable-next-line unicorn/no-thenable -- the thenable a query builder is
    ['a thenable fingerprint', (value: unknown) => ({ then: (ok: (v: unknown) => void) => ok(value) })],
  ] as const) {
    it(`awaits ${label}: the same value replays, another is refused`, async () => {
      const counter = { runs: 0 }
      const fingerprint = (ctx: IContext) => later((ctx.req.body() as { amount: number }).amount)
      const { app } = await start([payments(counter, { fingerprint })])
      const send = (amount: number) => post(app, '/payments', { amount }, { 'idempotency-key': 'k1' })

      const statuses = [(await send(5)).status, (await send(10)).status]
      const replay = await send(5)

      expect(statuses).toEqual([201, 422])
      expect(replay.headers.get('idempotent-replayed')).toBe('true')
      expect(counter.runs).toBe(1)
    })
  }

  // Awaited, a synchronous fingerprint was hashed after the next request had changed the object both share.
  it('hashes a synchronous fingerprint before another request can change the object it returned', async () => {
    const shared = { amount: 0 }
    const counter = { runs: 0 }
    const fingerprint = (ctx: IContext) => {
      shared.amount = (ctx.req.body() as { amount: number }).amount
      return shared
    }
    const { app } = await start([payments(counter, { fingerprint })])
    const send = (key: string, amount: number) => post(app, '/payments', { amount }, { 'idempotency-key': key })

    await Promise.all([send('a', 5), send('b', 10)])
    const retry = await send('a', 10)

    expect([retry.status, await codeOf(retry)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
  })

  it('answers the error an async fingerprint rejects with, claiming and running nothing', async () => {
    const counter = { runs: 0 }
    const fingerprint = async () => {
      throw new ErrHTTPNotFound('No such order')
    }
    const { app, store } = await start([payments(counter, { fingerprint })])
    let status: number | undefined

    const unhandled = await unhandledDuring(async () => {
      status = (await post(app, '/payments', { amount: 5 }, { 'idempotency-key': 'k1' })).status
    })

    expect([status, counter.runs, store.acquires]).toEqual([404, 0, 0])
    expect(unhandled).toEqual([])
  })

  // The client was told 503 and retries: a claim the dead request took would answer that retry 409.
  it('claims nothing for a request the handler timeout ended while its async fingerprint was pending', async () => {
    const asked = latch()
    const held = latch()
    const fingerprint = async () => {
      asked.open()
      await held.promise
      return 'f'
    }
    let runs = 0
    const router = new Router('')
    router
      .post('/slow')
      .timeout(1 * Second)
      .config({ idempotency: { fingerprint } })
      .handler(() => ({ runs: ++runs }))
    const { app, store } = await start([router])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/slow', {}, { 'idempotency-key': 'k1' })
    await asked.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    const first = await pending
    held.open()
    await vi.advanceTimersByTimeAsync(0)

    expect(first.status).toBe(503)
    expect([store.acquires, runs]).toEqual([0, 0])
  })

  it('fingerprints a multipart body by a field an async fingerprint reads, and leaves the form to the handler', async () => {
    const router = new Router('')
    router
      .post('/upload')
      .config({ idempotency: { fingerprint: async ctx => (await multipartBody(ctx).formData()).get('amount') } })
      .handler(async ctx => ({ amount: (await multipartBody(ctx).formData()).get('amount') }))
    const { app } = await start([router], { before: a => a.use(multipart()) })
    const send = (amount: string) =>
      app.request('/upload', { method: 'POST', headers: { 'idempotency-key': 'k1' }, body: form(amount) })

    const first = await send('5')
    const replay = await send('5')
    const other = await send('10')

    expect(await first.json()).toEqual({ amount: '5' })
    expect([replay.status, replay.headers.get('idempotent-replayed'), other.status]).toEqual([200, 'true', 422])
  })

  it('takes a multipart body on a route whose own fingerprint tells two apart', async () => {
    const router = new Router('')
    router
      .post('/upload')
      .config({ idempotency: { fingerprint: ctx => ctx.req.header('content-digest') } })
      .handler(() => ({ ok: true }))
    const { app } = await start([router], { before: a => a.use(multipart()) })
    const send = (amount: string) =>
      app.request('/upload', {
        method: 'POST',
        headers: { 'idempotency-key': 'k1', 'content-digest': amount },
        body: form(amount),
      })

    expect([(await send('5')).status, (await send('10')).status]).toEqual([200, 422])
  })

  it('replays only the allowed headers, Set-Cookie never', async () => {
    const router = new Router('')
    router
      .post('/headers')
      .config({ idempotency: {} })
      .handler(ctx => {
        ctx
          .header('location', '/payments/1')
          .header('x-payment-id', 'pay_1')
          .header('x-debug', 'first-only')
          .cookie('session', 'abc')
        return { ok: true }
      })
    const { app } = await start([router], { plugin: i => i.scope(false).replayHeaders('x-payment-id') })

    const first = await post(app, '/headers', {}, { 'idempotency-key': 'k1' })
    const second = await post(app, '/headers', {}, { 'idempotency-key': 'k1' })

    expect(first.headers.get('set-cookie')).not.toBe(null)
    expect(second.headers.get('set-cookie')).toBe(null)
    expect(second.headers.get('x-debug')).toBe(null)
    expect(second.headers.get('location')).toBe('/payments/1')
    expect(second.headers.get('x-payment-id')).toBe('pay_1')
  })

  it('refuses to replay a streamed response, and one over maxOutcomeSize, without running again', async () => {
    const runs = { stream: 0, large: 0 }
    const router = new Router('')
    router
      .post('/stream')
      .config({ idempotency: {} })
      .handler(ctx => {
        runs.stream++
        ctx.header('content-type', 'text/plain')
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('chunk'))
            controller.close()
          },
        })
      })
    router
      .post('/large')
      .config({ idempotency: {} })
      .handler(() => {
        runs.large++
        return { data: 'x'.repeat(4 * KiB) }
      })
    const { app } = await start([router], { maxOutcomeSize: 1 * KiB })

    const streamed = await post(app, '/stream', {}, { 'idempotency-key': 'k1' })
    await streamed.text()
    const streamedAgain = await post(app, '/stream', {}, { 'idempotency-key': 'k1' })
    const large = await post(app, '/large', {}, { 'idempotency-key': 'k2' })
    await large.text()
    const largeAgain = await post(app, '/large', {}, { 'idempotency-key': 'k2' })

    expect(streamed.status).toBe(200)
    expect([streamedAgain.status, await codeOf(streamedAgain)]).toEqual([
      409,
      'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE',
    ])
    expect(large.status).toBe(200)
    expect([largeAgain.status, await codeOf(largeAgain)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(runs).toEqual({ stream: 1, large: 1 })
  })

  it('stores the identity body when registered before compression, and replays it coded or not', async () => {
    const router = new Router('')
    router
      .post('/report')
      .config({ idempotency: {} })
      .handler(() => ({ data: 'x'.repeat(4 * KiB) }))
    const { app } = await start([router], { after: a => a.use(compression()) })

    const first = await post(app, '/report', {}, { 'idempotency-key': 'k1', 'accept-encoding': 'gzip' })
    await first.arrayBuffer()
    const plain = await post(app, '/report', {}, { 'idempotency-key': 'k1' })
    const coded = await post(app, '/report', {}, { 'idempotency-key': 'k1', 'accept-encoding': 'gzip' })

    expect(first.headers.get('content-encoding')).toBe('gzip')
    expect(plain.headers.get('idempotent-replayed')).toBe('true')
    expect(plain.headers.get('content-encoding')).toBe(null)
    expect(((await plain.json()) as { data: string }).data).toBe('x'.repeat(4 * KiB))
    expect(coded.headers.get('content-encoding')).toBe('gzip')
  })

  // The plugin captures the body before every other onSend hook: compression codes the first response and each replay
  // for its own request, wherever it was registered.
  it('stores the identity body when compression is registered first, and replays it coded or not', async () => {
    const router = new Router('')
    router
      .post('/report')
      .config({ idempotency: {} })
      .handler(() => ({ data: 'x'.repeat(4 * KiB) }))
    const { app } = await start([router], { before: a => a.use(compression()) })

    const first = await post(app, '/report', {}, { 'idempotency-key': 'k1', 'accept-encoding': 'gzip' })
    await first.arrayBuffer()
    const plain = await post(app, '/report', {}, { 'idempotency-key': 'k1' })
    const coded = await post(app, '/report', {}, { 'idempotency-key': 'k1', 'accept-encoding': 'gzip' })

    expect(first.headers.get('content-encoding')).toBe('gzip')
    expect(plain.status).toBe(200)
    expect(plain.headers.get('idempotent-replayed')).toBe('true')
    expect(plain.headers.get('content-encoding')).toBe(null)
    expect(((await plain.json()) as { data: string }).data).toBe('x'.repeat(4 * KiB))
    expect(coded.headers.get('content-encoding')).toBe('gzip')
  })

  it('answers 503, without running the handler, when the store fails at claim time', async () => {
    const counter = { runs: 0 }
    const store = new CountingStore()
    store.failAcquire = true
    const { app } = await start([payments(counter)], { store })

    const response = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect([response.status, await codeOf(response)]).toEqual([503, 'ERR_HTTP_IDEMPOTENCY_UNAVAILABLE'])
    expect(counter.runs).toBe(0)
  })

  // Stored as given, a database row would replay its private fields to the retry while the first response, written
  // by the route's serializer, left them out.
  it('stores what execution.complete was given as the route serializer writes it, and sends the same bytes', async () => {
    const router = new Router('')
    router
      .post('/completed')
      .schema({ response: { 201: $t.Object({ id: $t.Number() }) } })
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        const row = { id: 1, secret: 'never sent' }
        await executionIn(ctx)!.complete(row, { status: 201 })
        return row
      })
    const { app } = await start([router])

    const first = await post(app, '/completed', {}, { 'idempotency-key': 'k1' })
    const second = await post(app, '/completed', {}, { 'idempotency-key': 'k1' })

    expect(second.status).toBe(201)
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(await first.text()).toBe('{"id":1}')
    expect(await second.text()).toBe('{"id":1}')
  })

  it('stores the body as the serializer of its media type writes it', async () => {
    const router = new Router('')
    router
      .post('/vnd')
      .schema({
        response: { 201: { content: { 'application/vnd.v1+json': { schema: $t.Object({ id: $t.Number() }) } } } },
      })
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        const row = { id: 1, x: 2 }
        ctx.header('content-type', 'application/vnd.v1+json')
        await executionIn(ctx)!.complete(row, { status: 201 })
        return row
      })
    const { app } = await start([router])

    const first = await post(app, '/vnd', {}, { 'idempotency-key': 'k1' })
    const second = await post(app, '/vnd', {}, { 'idempotency-key': 'k1' })

    expect([first.status, first.headers.get('content-type'), await first.text()]).toEqual([
      201,
      'application/vnd.v1+json; charset=utf-8',
      '{"id":1}',
    ])
    expect([second.status, second.headers.get('content-type'), await second.text()]).toEqual([
      201,
      'application/vnd.v1+json; charset=utf-8',
      '{"id":1}',
    ])
    expect(second.headers.get('idempotent-replayed')).toBe('true')
  })

  it('refuses to complete where its media type would bypass a schema', async () => {
    let refused: (Error & { cause?: unknown }) | undefined
    const router = new Router('')
    router
      .post('/vnd')
      .schema({
        response: { 201: { content: { 'application/vnd.v1+json': { schema: $t.Object({ id: $t.Number() }) } } } },
      })
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        ctx.header('content-type', 'application/hal+json')
        try {
          await executionIn(ctx)!.complete({ id: 1, x: 2 }, { status: 201 })
        } catch (error) {
          refused = error as Error
        }
        return 'done'
      })
    const { app } = await start([router])

    await post(app, '/vnd', {}, { 'idempotency-key': 'k1' })

    expect(refused).toBeInstanceOf(ErrIdempotencyConfiguration)
    expect(refused?.message.split('\n')[0]).toBe(
      'Cannot complete "POST /vnd" as "application/hal+json": the route\'s response content for 201 does not list it',
    )
    expect(refused?.cause).toBeInstanceOf(ErrInvalidPayloadType)
  })

  it('completes under a JSON type in any case', async () => {
    const router = new Router('')
    router
      .post('/any-case')
      .schema({ response: { 201: $t.Object({ id: $t.Number() }) } })
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        const row = { id: 1, x: 2 }
        ctx.header('content-type', 'Application/JSON')
        await executionIn(ctx)!.complete(row, { status: 201 })
        return row
      })
    const { app } = await start([router])

    await post(app, '/any-case', {}, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/any-case', {}, { 'idempotency-key': 'k1' })

    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect(await replay.text()).toBe('{"id":1}')
  })

  // A route package may resolve its own copy of the plugin: without the execution, its handler could not complete the key.
  it('finds the execution of a request through another loaded copy of the package', async () => {
    vi.resetModules()
    const copy = await import('./http.js')
    const router = new Router('')
    let key: string | undefined
    router
      .post('/copies')
      .config({ idempotency: {} })
      .handler(ctx => {
        key = new copy.HTTPIdempotencyContext(ctx).execution?.key
        return { id: 1 }
      })
    const { app } = await start([router])

    await post(app, '/copies', {}, { 'idempotency-key': 'k1' })

    expect(copy.HTTPIdempotencyContext).not.toBe(HTTPIdempotencyContext)
    expect(key).toBe('k1')
  })

  // The first response sent the stored body but not the stored headers: a retry carried a Location the first lacked.
  it('sends the headers execution.complete stored on the first response too', async () => {
    const router = new Router('')
    router
      .post('/located')
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        ctx.header('location', '/located/1')
        await executionIn(ctx)!.complete({ id: 1 }, { status: 201 })
        return { id: 1 }
      })
    const { app } = await start([router])

    const first = await post(app, '/located', {}, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/located', {}, { 'idempotency-key': 'k1' })

    expect(first.headers.get('location')).toBe('/located/1')
    expect(retry.headers.get('location')).toBe('/located/1')
  })

  // The handler's transaction may still hold the record when the response goes out: the final write must not hold
  // the response back until storeTimeout.
  it('sends the response of a handler that completed in a transaction without waiting for the final write', async () => {
    class TransactionalStore extends CountingStore {
      override complete(
        lease: IdempotencyLease,
        outcome: Uint8Array,
        ttl: number,
        options?: IdempotencyCompleteOptions,
      ): Promise<boolean> {
        return options?.transaction === undefined ? new Promise<boolean>(() => {}) : super.complete(lease, outcome, ttl)
      }
    }
    const router = new Router('')
    router
      .post('/payments')
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        await executionIn(ctx)!.complete({ id: 'p-1' }, { transaction: {} })
        return { id: 'p-1' }
      })
    const { app } = await start([router], { store: new TransactionalStore(), lockTTL: 120 * Second })

    const first = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(201)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await retry.json()).toEqual({ id: 'p-1' })
  })

  it('keeps the replayHeaders names on a response stored through execution.complete', async () => {
    const router = new Router('')
    router
      .post('/completed-headers')
      .config({ idempotency: {} })
      .handler(async ctx => {
        ctx.header('x-payment-id', 'pay_1').header('x-debug', 'first-only')
        await executionIn(ctx)!.complete({ id: 1 }, { status: 201 })
        return { id: 1 }
      })
    const { app } = await start([router], { plugin: i => i.scope(false).replayHeaders('x-payment-id') })

    await post(app, '/completed-headers', {}, { 'idempotency-key': 'k1' })
    const second = await post(app, '/completed-headers', {}, { 'idempotency-key': 'k1' })

    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(second.headers.get('x-payment-id')).toBe('pay_1')
    expect(second.headers.get('x-debug')).toBe(null)
  })

  // Stored as JSON, each would replay a body the first response never had.
  for (const [label, body, type] of [
    ['a string', 'text', undefined],
    ['bytes', new Uint8Array([1]), undefined],
    ['an ArrayBuffer', new Uint8Array([1]).buffer, undefined],
    ['a DataView', new DataView(new ArrayBuffer(1)), undefined],
    ['a web stream', new ReadableStream(), undefined],
    ['a Node stream', Readable.from(['a']), undefined],
    ['a Blob', new Blob(['receipt']), undefined],
    ['a File', new File(['receipt'], 'receipt.txt'), undefined],
    ['a Response', new Response('receipt'), undefined],
    ['a Promise', Promise.resolve({ id: 1 }), undefined],
    ['another thenable', { then: (resolve: (value: unknown) => void) => resolve({ id: 1 }) }, undefined],
    ['an object under a content type that is not JSON', { id: 1 }, 'text/csv'],
  ] as const) {
    it(`refuses execution.complete with ${label}`, async () => {
      let code: string | undefined
      const router = new Router('')
      router
        .post('/refused')
        .config({ idempotency: {} })
        .handler(async ctx => {
          if (type !== undefined) {
            ctx.header('content-type', type)
          }
          code = await executionIn(ctx)!
            .complete(body)
            .then(
              () => undefined,
              (error: { code?: string }) => error.code,
            )
          return 'done'
        })
      const { app } = await start([router])

      await post(app, '/refused', {}, { 'idempotency-key': 'k1' })

      expect(code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    })
  }

  // `complete` returns a promise: whatever it refuses comes back as a rejection, for a `.catch` to see.
  for (const [label, body, expected] of [
    ['a body JSON cannot write', { amount: 10n }, 'TypeError'],
    ['undefined, which would replay an empty body', undefined, 'ERR_IDEMPOTENCY_CONFIGURATION'],
    ['a body whose toJSON writes nothing', { toJSON: () => undefined }, 'ERR_IDEMPOTENCY_CONFIGURATION'],
  ] as const) {
    it(`rejects execution.complete with ${label}`, async () => {
      let refused: string | undefined
      const router = new Router('')
      router
        .post('/refused')
        .config({ idempotency: {} })
        .handler(async ctx => {
          let completing: Promise<void> | undefined
          try {
            completing = executionIn(ctx)!.complete(body)
          } catch {
            refused = 'thrown'
          }
          await completing?.catch((error: Error & { code?: string }) => {
            refused = error.code ?? error.name
          })
          return { ok: true }
        })
      const { app } = await start([router])

      await post(app, '/refused', {}, { 'idempotency-key': 'k1' })

      expect(refused).toBe(expected)
    })
  }

  // The status would be refused on replay: a committed payment's receipt could never be sent again.
  for (const status of [199, 200.5, 600, 700]) {
    it(`rejects execution.complete with status ${status}`, async () => {
      let refused: string | undefined
      const router = new Router('')
      router
        .post('/status')
        .config({ idempotency: {} })
        .handler(async ctx => {
          await executionIn(ctx)!
            .complete({ ok: true }, { status })
            .catch((error: { code?: string }) => {
              refused = error.code
            })
          return { ok: true }
        })
      const { app } = await start([router])

      await post(app, '/status', {}, { 'idempotency-key': 'k1' })

      expect(refused).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    })
  }

  it('replays text with the byte order mark it starts with', async () => {
    const router = new Router('')
    router
      .post('/marked')
      .config({ idempotency: {} })
      .handler(() => '\uFEFFdata')
    const { app } = await start([router])

    const first = await post(app, '/marked', {}, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/marked', {}, { 'idempotency-key': 'k1' })

    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect([await hexOf(first), await hexOf(retry)]).toEqual(['efbbbf64617461', 'efbbbf64617461'])
  })

  it('gives no execution to a route without the option, and never calls the store for it', async () => {
    let execution: unknown = 'unset'
    const router = new Router('')
    router.post('/open').handler(ctx => {
      execution = executionIn(ctx)
      return { ok: true }
    })
    const { app, store } = await start([router])

    await post(app, '/open', {}, { 'idempotency-key': 'k1' })
    await post(app, '/open', {}, { 'idempotency-key': 'k1' })

    expect(execution).toBe(undefined)
    expect(store.acquires).toBe(0)
  })

  it('replays the 503 of a handler that timed out, and refuses its late completion', async () => {
    const started = latch()
    const gate = latch()
    const settled = latch()
    let late: string | undefined
    let runs = 0
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(async ctx => {
        runs++
        started.open()
        await gate.promise
        late = await executionIn(ctx)!
          .complete({ ok: true })
          .then(
            () => undefined,
            (error: { code?: string }) => error.code,
          )
        settled.open()
        return { ok: true }
      })
    const { app } = await start([router])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    await started.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    const first = await pending
    const duplicate = await post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    gate.open()
    await settled.promise

    expect(first.status).toBe(503)
    expect(duplicate.status).toBe(503)
    expect(duplicate.headers.get('idempotent-replayed')).toBe('true')
    expect(runs).toBe(1)
    expect(late).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
  })

  it('hands back a claim the handler timeout overtook, so a later request runs', async () => {
    const counter = { runs: 0 }
    const store = new CountingStore()
    const gate = latch()
    store.gate = gate.promise
    const router = new Router('')
    router
      .post('/claim')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(() => {
        counter.runs++
        return { ok: true }
      })
    const { app } = await start([router], { store })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/claim', {}, { 'idempotency-key': 'k1' })
    await vi.advanceTimersByTimeAsync(1 * Second)
    const first = await pending
    gate.open()
    await vi.advanceTimersByTimeAsync(0)
    store.gate = undefined
    const later = await post(app, '/claim', {}, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(503)
    expect(later.status).toBe(200)
    expect(later.headers.get('idempotent-replayed')).toBe(null)
    expect(counter.runs).toBe(1)
  })

  // The timeout aborts the request at once, but an async onError hook keeps its 503 unsent: a claim that resolves in
  // between must not start the handler.
  it('never starts the handler of a request whose claim resolved after the timeout, while its 503 was still written', async () => {
    const counter = { runs: 0 }
    const store = new CountingStore()
    const acquired = latch()
    store.gate = acquired.promise
    const erring = latch()
    const answered = latch()
    const router = new Router('')
    router
      .post('/claim')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(() => {
        counter.runs++
        return { ok: true }
      })
    const slowOnError: HTTPPlugin = ({ server }) => {
      server.onError(async () => {
        erring.open()
        await answered.promise
      })
    }
    const { app } = await start([router], { store, before: a => a.use(slowOnError) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/claim', {}, { 'idempotency-key': 'k1' })
    await vi.advanceTimersByTimeAsync(1 * Second)
    await erring.promise
    acquired.open()
    await vi.advanceTimersByTimeAsync(0)
    answered.open()
    const first = await pending
    store.gate = undefined
    const later = await post(app, '/claim', {}, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(503)
    expect(later.status).toBe(200)
    expect(later.headers.get('idempotent-replayed')).toBe(null)
    expect(counter.runs).toBe(1)
  })

  it('lets the lease of a request cut by a forced shutdown lapse, so another instance runs it', async () => {
    const lockTTL = 3 * Second
    const store = new CountingStore()
    const started = latch()
    const counter = { runs: 0 }
    const held = new Router('')
    held
      .post('/payments')
      .config({ idempotency: {} })
      .handler(async () => {
        counter.runs++
        started.open()
        await new Promise<never>(() => {})
      })
    const first = await start([held], {
      store,
      lockTTL,
      before: a => a.shutdown(s => s.shutdownTimeout(50 * Millisecond)),
    })
    const second = await start([payments(counter)], { store, lockTTL })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    void post(first.app, '/payments', {}, { 'idempotency-key': 'k1' }).catch(() => {})
    await started.promise
    const closing = first.app.close().then(
      () => undefined,
      (error: unknown) => error,
    )
    await vi.advanceTimersByTimeAsync(50)
    const closed = await closing
    opened.splice(opened.indexOf(first.app), 1)
    const inFlight = await post(second.app, '/payments', {}, { 'idempotency-key': 'k1' })
    await vi.advanceTimersByTimeAsync(lockTTL)
    const taken = await post(second.app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect(closed).toBeUndefined()
    expect(inFlight.status).toBe(409)
    expect(taken.status).toBe(201)
    expect(counter.runs).toBe(2)
  })

  // The handler answered, so its work ran, but its onSend chain was still running when the shutdown cut it: a retry,
  // on another instance too, is refused rather than run again.
  it('refuses the retry of a request a forced shutdown cut after it was answered, while an earlier onSend hook ran', async () => {
    const lockTTL = 3 * Second
    const store = new SettlingStore()
    const sending = latch()
    const counter = { runs: 0 }
    const pendingSend: HTTPPlugin = ({ server }) => {
      server.onSend(async () => {
        sending.open()
        await new Promise<never>(() => {})
      })
    }
    const first = await start([payments(counter)], {
      store,
      lockTTL,
      before: a => a.shutdown(s => s.shutdownTimeout(50 * Millisecond)).use(pendingSend),
    })
    const second = await start([payments(counter)], { store, lockTTL })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    void post(first.app, '/payments', {}, { 'idempotency-key': 'k1' }).catch(() => {})
    await sending.promise
    const closing = first.app.close().catch(() => undefined)
    await vi.advanceTimersByTimeAsync(50)
    await closing
    opened.splice(opened.indexOf(first.app), 1)
    await store.settled.promise
    await vi.advanceTimersByTimeAsync(lockTTL)
    const retry = await post(second.app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect(retry.status).toBe(409)
    expect(await codeOf(retry)).toBe('ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE')
    expect(counter.runs).toBe(1)
  })

  // The shutdown settles the request in onResponse. The onSend chain it cut goes on when its earlier hook resolves, and
  // the execution stays open while its record is written: the request was then settled twice.
  it('asks storeIf once for a request a forced shutdown cut while its record is being written', async () => {
    const sending = latch()
    const sendHeld = latch()
    const writing = latch()
    const writeHeld = latch()
    class HeldStore extends CountingStore {
      override async complete(
        lease: IdempotencyLease,
        outcome: Uint8Array,
        ttl: number,
        options?: IdempotencyCompleteOptions,
      ): Promise<boolean> {
        writing.open()
        await writeHeld.promise
        return super.complete(lease, outcome, ttl, options)
      }
    }
    let asks = 0
    const heldSend: HTTPPlugin = ({ server }) => {
      server.onSend(async () => {
        sending.open()
        await sendHeld.promise
      })
    }
    const storeIf = () => {
      asks++
      return true
    }
    const { app } = await start([payments({ runs: 0 }, { storeIf })], {
      store: new HeldStore(),
      before: a => a.shutdown(s => s.shutdownTimeout(50 * Millisecond)).use(heldSend),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    void post(app, '/payments', {}, { 'idempotency-key': 'k1' }).catch(() => {})
    await sending.promise
    const closing = app.close().catch(() => undefined)
    await vi.advanceTimersByTimeAsync(50)
    await closing
    opened.splice(opened.indexOf(app), 1)
    await writing.promise
    sendHeld.open()
    await vi.advanceTimersByTimeAsync(0)
    const counted = asks
    writeHeld.open()
    await vi.advanceTimersByTimeAsync(0)

    expect(counted).toBe(1)
  })

  // The timeout aborts the request, then its 503 is answered: an earlier onSend that throws on it keeps this plugin's
  // from running, and the handler may have done its work, so a retry is refused rather than run again.
  it('refuses the retry of a timed-out request whose 503 an earlier onSend hook kept from being stored', async () => {
    const store = new SettlingStore()
    const started = latch()
    const gate = latch()
    const counter = { runs: 0 }
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(async () => {
        counter.runs++
        started.open()
        await gate.promise
        return { ok: true }
      })
    const broken = { on: true }
    const { app } = await start([router], { store, before: a => a.use(brokenSend(broken)) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    await started.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    const first = await pending
    await store.settled.promise
    broken.on = false
    const retry = await post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    gate.open()

    expect(first.status).toBe(500)
    expect(retry.status).toBe(409)
    expect(await codeOf(retry)).toBe('ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE')
    expect(counter.runs).toBe(1)
  })

  // The timeout marks the request expired, then awaits the onError hooks before its 503 goes out: a handler that
  // resumed in between committed its payment while the caller was told 503, and its retry received the 201.
  it("refuses the completion of a handler that resumes while the timeout's onError hooks still run", async () => {
    const started = latch()
    const erring = latch()
    const errorHeld = latch()
    const settled = latch()
    let late: string | undefined
    let runs = 0
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(async ctx => {
        runs++
        started.open()
        await erring.promise
        late = await executionIn(ctx)!
          .complete({ ok: true })
          .then(
            () => 'stored',
            (error: { code?: string }) => error.code,
          )
        settled.open()
        return { ok: true }
      })
    const { app } = await start([router], {
      before: a =>
        a.onError(async () => {
          erring.open()
          await errorHeld.promise
        }),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    await started.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    await settled.promise
    errorHeld.open()
    const first = await pending
    const retry = await post(app, '/timed', {}, { 'idempotency-key': 'k1' })

    expect(late).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(first.status).toBe(503)
    expect(retry.status).toBe(503)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(runs).toBe(1)
  })

  // The timeout fired while the transactional write was pending: a completion that resolved let the handler commit
  // its payment while the caller was told 503.
  it('refuses a transactional completion whose write the handler timeout overtook', async () => {
    const writing = latch()
    const writeHeld = latch()
    const settled = latch()
    class HeldStore extends CountingStore {
      override async complete(
        lease: IdempotencyLease,
        outcome: Uint8Array,
        ttl: number,
        options?: IdempotencyCompleteOptions,
      ): Promise<boolean> {
        if (options?.transaction === undefined) {
          return super.complete(lease, outcome, ttl, options)
        }

        writing.open()
        await writeHeld.promise
        return super.complete(lease, outcome, ttl)
      }
    }
    // Cleared while the write is pending: the write went out with the transaction, so the refusal still holds.
    const options: { transaction?: object } = { transaction: {} }
    let late: string | undefined
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(async ctx => {
        late = await executionIn(ctx)!
          .complete({ ok: true }, options)
          .then(
            () => 'stored',
            (error: { code?: string }) => error.code,
          )
        settled.open()
        return { ok: true }
      })
    const { app } = await start([router], { store: new HeldStore() })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    await writing.promise
    options.transaction = undefined
    await vi.advanceTimersByTimeAsync(1 * Second)
    writeHeld.open()
    await settled.promise
    const first = await pending

    expect(late).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(first.status).toBe(503)
  })

  // Released, the key let a retry run beside a handler the timeout cut but that may still be charging.
  it('never releases a timed-out request, whatever storeIf answers', async () => {
    const started = latch()
    const gate = latch()
    let runs = 0
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: { storeIf: () => false } })
      .handler(async () => {
        runs++
        if (runs === 1) {
          started.open()
          await gate.promise
        }
        return { ok: true }
      })
    const { app } = await start([router])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    await started.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    const first = await pending
    const retry = await post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    gate.open()

    expect(first.status).toBe(503)
    expect([retry.status, await codeOf(retry)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(runs).toBe(1)
  })

  // How an outage often looks: the provider hangs, the client gives up first, and the handler fails after it.
  it('runs the retry of a failure storeIf releases, though the client hung up before the handler failed', async () => {
    const started = latch()
    const store = new SettlingStore()
    let runs = 0
    const router = new Router('')
    router
      .post('/payments')
      .config({ idempotency: { storeIf: (_ctx, error) => !(error instanceof ProviderUnreachable) } })
      .handler(async ctx => {
        runs++
        if (runs === 1) {
          started.open()
          await once(ctx.signal, 'abort')
          throw new ProviderUnreachable('no connection')
        }

        return { ok: true }
      })
    const { app } = await start([router], { store })

    const socket = await postOnSocket(app, '/payments')
    await started.promise
    socket.destroy()
    await store.settled.promise
    const retry = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([200, null])
    expect(runs).toBe(2)
  })

  // The client gives up first, then the handler timeout fires: the handler may still be charging.
  it('never releases a timed-out request whose client had already left', async () => {
    const started = latch()
    const left = latch()
    const gate = latch()
    const store = new SettlingStore()
    let runs = 0
    const router = new Router('')
    router
      .post('/timed')
      .timeout(1 * Second)
      .config({ idempotency: { storeIf: () => false } })
      .handler(async ctx => {
        runs++
        if (runs === 1) {
          started.open()
          await once(ctx.signal, 'abort')
          left.open()
          await gate.promise
        }
        return { ok: true }
      })
    const { app } = await start([router], { store })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const client = postAndLeave(app, '/timed')
    await started.promise
    client.abort()
    await left.promise
    await vi.advanceTimersByTimeAsync(1 * Second)
    await store.settled.promise
    const retry = await post(app, '/timed', {}, { 'idempotency-key': 'k1' })
    gate.open()

    expect([retry.status, await codeOf(retry)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(runs).toBe(1)
  })

  // Taken over with hijack(), the response ends when its client leaves, while the handler may still be working.
  it('never releases a response its handler took over and its client left, whatever storeIf answers', async () => {
    const store = new SettlingStore()
    const taken = takenOver()
    const { app } = await start([taken.router], { store })

    const socket = await postOnSocket(app, '/export')
    await once(socket, 'data')
    socket.destroy()
    await store.settled.promise
    const retry = await post(app, '/export', {}, { 'idempotency-key': 'k1' })
    taken.gate.open()

    expect([retry.status, await codeOf(retry)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(taken.counter.runs).toBe(1)
  })

  // The client gave up, the handler did not: a retry runs only once the handler has ended.
  it('refuses a retry while the handler of a client that left runs, and runs it once storeIf releases its 503', async () => {
    const store = new SettlingStore()
    const held = heldPayments(ctx => ctx.status(503).body({ ok: false }), {
      storeIf: (ctx: IContext) => ctx.statusCode !== 503,
    })
    const { app } = await start([held.router], { store })

    const client = postAndLeave(app, '/payments')
    await held.started.promise
    client.abort()
    const beside = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })
    const runsBeside = held.counter.runs
    held.gate.open()
    await store.settled.promise
    const retry = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect([beside.status, await codeOf(beside), runsBeside]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_KEY_IN_FLIGHT', 1])
    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([200, null])
    expect(held.counter.runs).toBe(2)
  })

  it('replays what the handler answered after its client left, on a route without storeIf', async () => {
    const store = new SettlingStore()
    const held = heldPayments(() => ({ id: 'p-1' }))
    const { app } = await start([held.router], { store })

    const client = postAndLeave(app, '/payments')
    await held.started.promise
    client.abort()
    held.gate.open()
    await store.settled.promise
    const retry = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([200, 'true'])
    expect(await retry.json()).toEqual({ id: 'p-1' })
    expect(held.counter.runs).toBe(1)
  })

  // How an application keeps a failure that the client's leaving may have caused.
  it('replays a failure that came after the client left, when storeIf keeps it for ctx.signal.aborted', async () => {
    const store = new SettlingStore()
    const held = heldPayments(
      () => {
        throw new ProviderUnreachable('no connection')
      },
      { storeIf: (ctx: IContext, error?: Error) => ctx.signal.aborted || !(error instanceof ProviderUnreachable) },
    )
    const { app } = await start([held.router], { store })

    const client = postAndLeave(app, '/payments')
    await held.started.promise
    client.abort()
    held.gate.open()
    await store.settled.promise
    const retry = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([500, 'true'])
    expect(held.counter.runs).toBe(1)
  })

  it('refuses the retry of a request whose client left before its onSend failed once, whatever storeIf answers', async () => {
    const store = new SettlingStore()
    const held = heldPayments(() => ({ ok: true }), { storeIf: () => false })
    const { app } = await start([held.router], { store, before: a => a.use(failingSendOnce()) })

    const client = postAndLeave(app, '/payments')
    await held.started.promise
    client.abort()
    held.gate.open()
    await store.settled.promise
    const retry = await post(app, '/payments', {}, { 'idempotency-key': 'k1' })

    expect([retry.status, await codeOf(retry)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(held.counter.runs).toBe(1)
  })

  // The shutdown ends the response, not the handler that took it over: another instance must not run beside it.
  it('never releases a response its handler took over and a forced shutdown cut, whatever storeIf answers', async () => {
    const lockTTL = 3 * Second
    const store = new SettlingStore()
    const taken = takenOver()
    const first = await start([taken.router], {
      store,
      lockTTL,
      before: a => a.shutdown(s => s.shutdownTimeout(50 * Millisecond)),
    })
    const second = await start([taken.router], { store, lockTTL })
    const socket = await postOnSocket(first.app, '/export')
    // The shutdown may reset the connection.
    socket.on('error', () => {})
    await once(socket, 'data')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const closing = first.app.close().catch(() => undefined)
    await vi.advanceTimersByTimeAsync(50)
    await closing
    opened.splice(opened.indexOf(first.app), 1)
    await store.settled.promise
    await vi.advanceTimersByTimeAsync(lockTTL)
    const retry = await post(second.app, '/export', {}, { 'idempotency-key': 'k1' })
    taken.gate.open()

    expect([retry.status, await codeOf(retry)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(taken.counter.runs).toBe(1)
  })

  // Two versions of one route answer one method and path: the second version's request is another operation.
  it('refuses a key first used on another version of the route', async () => {
    const runs = { v1: 0, v2: 0 }
    const v1 = new Router('').name('PayV1').config(version('1.0.0'))
    v1.post('/pay')
      .config({ idempotency: {} })
      .handler(() => ({ version: 1, run: ++runs.v1 }))
    const v2 = new Router('').name('PayV2').config(version('2.0.0'))
    v2.post('/pay')
      .config({ idempotency: {} })
      .handler(() => ({ version: 2, run: ++runs.v2 }))
    const { app } = await start([v1, v2])

    const first = await post(app, '/pay', { amount: 10 }, { 'idempotency-key': 'k1', 'accept-version': '1.x' })
    const other = await post(app, '/pay', { amount: 10 }, { 'idempotency-key': 'k1', 'accept-version': '2.x' })

    expect(first.status).toBe(200)
    expect([other.status, await codeOf(other)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
    expect(runs).toEqual({ v1: 1, v2: 0 })
  })

  // A custom strategy can tell 1 from '1': written as text alone, the two variants shared a fingerprint.
  it('refuses a key first used on a route variant whose constraint differs only in type', async () => {
    const tier: ConstraintStrategy<unknown> = {
      name: 'tier',
      mustMatchWhenDerived: true,
      storage: () => {
        const stores = new Map<unknown, unknown>()
        return { get: value => stores.get(value) ?? null, set: (value, store) => void stores.set(value, store) }
      },
      deriveConstraint: req => (req.header('x-tier') === 'number' ? 1 : '1'),
    }
    const runs = { number: 0, text: 0 }
    const numeric = new Router('').name('TierNumber').config(constraint('tier', 1))
    numeric
      .post('/pay')
      .config({ idempotency: {} })
      .handler(() => ({ run: ++runs.number }))
    const text = new Router('').name('TierText').config(constraint('tier', '1'))
    text
      .post('/pay')
      .config({ idempotency: {} })
      .handler(() => ({ run: ++runs.text }))
    const { app } = await start([numeric, text], {
      before: a => a.server(() => ({ constraints: [tier as ConstraintStrategy] })),
    })

    const first = await post(app, '/pay', {}, { 'idempotency-key': 'k1', 'x-tier': 'number' })
    const other = await post(app, '/pay', {}, { 'idempotency-key': 'k1', 'x-tier': 'text' })

    expect(first.status).toBe(200)
    expect([other.status, await codeOf(other)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
    expect(runs).toEqual({ number: 1, text: 0 })
  })

  // Replayed as bytes, a body first sent as text skipped every transform that reads text.
  it('replays a body to the onSend hooks in the form it was first sent', async () => {
    const counter = { runs: 0 }
    const shout = (_ctx: IContext, payload: unknown) => (typeof payload === 'string' ? payload.toUpperCase() : payload)
    const { app } = await start([payments(counter)], { before: a => a.onSend(shout as never) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const firstBody = await first.text()
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(firstBody).toBe('{"ID":"P-1","BODY":{"AMOUNT":10}}')
    expect(await retry.text()).toBe(firstBody)
  })

  // Captured by reference, bytes a later hook changed in place were stored changed, and changed again on replay.
  it('stores the bytes the handler answered, whatever a later hook does to them in place', async () => {
    const router = new Router('')
    router
      .post('/bytes')
      .config({ idempotency: {} })
      .handler(ctx => {
        ctx.header('content-type', 'application/octet-stream')
        return new Uint8Array([1, 2, 3])
      })
    const bump: HTTPPlugin = ({ server }) => {
      server.onRoute(route => {
        route.onSend((_ctx, payload) => {
          if (payload instanceof Uint8Array) {
            payload[0] = payload[0]! + 10
          }
          return payload
        })
      })
    }
    const { app } = await start([router], { after: a => a.use(bump) })

    const first = new Uint8Array(await (await post(app, '/bytes', {}, { 'idempotency-key': 'k1' })).arrayBuffer())
    const retry = new Uint8Array(await (await post(app, '/bytes', {}, { 'idempotency-key': 'k1' })).arrayBuffer())

    expect([...first]).toEqual([11, 2, 3])
    expect([...retry]).toEqual([11, 2, 3])
  })

  // The handler's own Location went out first, and the stored one on every retry.
  it('sends the headers execution.complete stored over the ones the handler set', async () => {
    const router = new Router('')
    router
      .post('/located')
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        ctx.header('location', '/located/1')
        await executionIn(ctx)!.complete({ id: 1 }, { status: 201 })
        ctx.header('location', '/elsewhere')
        return { id: 1 }
      })
    const { app } = await start([router])

    const first = await post(app, '/located', {}, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/located', {}, { 'idempotency-key': 'k1' })

    expect(first.headers.get('location')).toBe('/located/1')
    expect(retry.headers.get('location')).toBe('/located/1')
  })

  // A replay answered ahead of an access check a later plugin adds handed a stored receipt to a caller that check now
  // refuses, and a refusal of the first request was stored and replayed after access was granted.
  it('claims and replays only after the access checks of plugins registered after it', async () => {
    const counter = { runs: 0 }
    const denied = { on: false }
    const access: HTTPPlugin = ({ server }) => {
      server.onRoute(route => {
        route.onBeforeHandler(() => {
          if (denied.on) {
            throw new ErrHTTPForbidden('Access revoked')
          }
        })
      })
    }
    const { app } = await start([payments(counter)], { after: a => a.use(access) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    denied.on = true
    const revoked = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const refused = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k2' })
    denied.on = false
    const granted = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k2' })

    expect(first.status).toBe(201)
    expect(revoked.status).toBe(403)
    expect(refused.status).toBe(403)
    expect(granted.status).toBe(201)
    expect(granted.headers.get('idempotent-replayed')).toBe(null)
    expect(counter.runs).toBe(2)
  })

  // Stored after a transforming onSend, the body was transformed again on every replay.
  it('replays a body that a server onSend hook transforms, transformed once', async () => {
    const counter = { runs: 0 }
    const decoder = new TextDecoder()
    const wrap = (_ctx: IContext, payload: unknown) => {
      const text =
        typeof payload === 'string' ? payload : payload instanceof Uint8Array ? decoder.decode(payload) : undefined
      return text === undefined ? payload : `{"data":${text}}`
    }
    const { app } = await start([payments(counter)], { before: a => a.onSend(wrap as never) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const firstBody = await first.text()
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(firstBody).toBe('{"data":{"id":"p-1","body":{"amount":10}}}')
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await retry.text()).toBe(firstBody)
  })

  // Stored before a later onSend hook threw, the record replayed a 201 to the retry of a request answered 500.
  it('refuses the retry of a request whose response an onSend hook added after it failed', async () => {
    const counter = { runs: 0 }
    const broken = { on: true }
    const store = new SettlingStore()
    const failing: HTTPPlugin = ({ server }) => {
      server.onRoute(route => {
        route.onSend((_ctx, payload) => {
          if (broken.on) {
            throw new Error('cannot sign the response')
          }

          return payload
        })
      })
    }
    const { app } = await start([payments(counter)], { store, after: a => a.use(failing) })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    await store.settled.promise
    broken.on = false
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(500)
    expect([retry.status, await codeOf(retry)]).toEqual([409, 'ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE'])
    expect(counter.runs).toBe(1)
  })

  it('sends the plugin errors through the configured error handler, with their cause', async () => {
    seenByHandler.length = 0
    const { app } = await start([payments({ runs: 0 })], {
      profiles: ['idempotency-error-handler'],
      before: a => a.errorHandling(e => e.globalHandlers(ReusedHandler)),
    })

    await post(app, '/payments', { amount: 1 }, { 'idempotency-key': 'k1' })
    const reused = await post(app, '/payments', { amount: 2 }, { 'idempotency-key': 'k1' })

    expect(await reused.json()).toEqual({ handled: true })
    expect(seenByHandler).toHaveLength(1)
    expect(seenByHandler[0]).toBeInstanceOf(ErrHTTPIdempotencyKeyReused)
    expect((seenByHandler[0] as Error).cause).toBeInstanceOf(ErrIdempotencyKeyReused)
  })
})

const seenByHandler: unknown[] = []

@Profile('idempotency-error-handler')
@Catch(ErrHTTPIdempotencyKeyReused)
class ReusedHandler implements ErrorHandler<ErrHTTPIdempotencyKeyReused> {
  handle(ctx: IContext, error: ErrHTTPIdempotencyKeyReused): ActionResult {
    seenByHandler.push(error)
    ctx.status(422)
    return { handled: true }
  }
}

@Profile('idempotency-unreachable-handler')
@Catch(ProviderUnreachable)
class UnreachableHandler implements ErrorHandler<ProviderUnreachable> {
  handle(ctx: IContext): ActionResult {
    ctx.status(424)
    return { handled: true }
  }
}

let controllerRuns = { post: 0, get: 0, open: 0 }

@Profile('idempotency-controller')
@HTTPIdempotent()
@Controller('/orders')
class OrdersController {
  @Post('/')
  create(): ActionResult {
    controllerRuns.post++
    return { ok: true }
  }

  @Get('/')
  list(): ActionResult {
    controllerRuns.get++
    return { ok: true }
  }

  @HTTPIdempotent(false)
  @Post('/open')
  open(): ActionResult {
    controllerRuns.open++
    return { ok: true }
  }
}

@Profile('idempotency-store-if-controller')
@Controller('/charges')
class ChargesController {
  @HTTPIdempotent({ storeIf: (_ctx, error) => !(error instanceof ProviderUnreachable) })
  @Post('/')
  create(): ActionResult {
    throw new ProviderUnreachable('no connection')
  }
}

@Profile('idempotency-stream-body')
@Controller('/uploads')
class UploadsController {
  @HTTPIdempotent()
  @Body('stream')
  @Post('/')
  upload(): ActionResult {
    return { ok: true }
  }
}

@Profile('idempotency-stream-body-loose')
@Controller('/uploads')
class LooseUploadsController {
  @HTTPIdempotent({ fingerprint: false })
  @Body('stream')
  @Post('/')
  upload(): ActionResult {
    return { ok: true }
  }
}

@Profile('idempotency-bad-ttl')
@Controller('/bad')
class BadTTLController {
  @HTTPIdempotent({ ttl: 0 })
  @Post('/')
  create(): ActionResult {
    return { ok: true }
  }
}

@Profile('idempotency-named-controller')
@HTTPIdempotent({ instance: 'payments' })
@Controller('/invoices')
class InvoicesController {
  @Post('/')
  create(): ActionResult {
    return { ok: true }
  }

  @HTTPIdempotent({ ttl: 60 * Second })
  @Post('/void')
  void(): ActionResult {
    return { ok: true }
  }
}

void [
  ReusedHandler,
  UnreachableHandler,
  OrdersController,
  ChargesController,
  UploadsController,
  LooseUploadsController,
  BadTTLController,
  InvoicesController,
]

describe('@HTTPIdempotent', () => {
  it('on a controller protects its unsafe routes only, and false on a method leaves it open', async () => {
    controllerRuns = { post: 0, get: 0, open: 0 }
    const { app } = await start([], { profiles: ['idempotency-controller'] })

    await post(app, '/orders', {}, { 'idempotency-key': 'k1' })
    await post(app, '/orders', {}, { 'idempotency-key': 'k1' })
    const firstGet = await app.request('/orders?page=1', { headers: { 'idempotency-key': 'k2' } })
    const secondGet = await app.request('/orders?page=2', { headers: { 'idempotency-key': 'k2' } })
    await post(app, '/orders/open', {})
    await post(app, '/orders/open', {})

    expect(controllerRuns.post).toBe(1)
    expect([firstGet.status, secondGet.status]).toEqual([200, 200])
    expect(controllerRuns.get).toBe(2)
    expect(controllerRuns.open).toBe(2)
  })

  it('releases the failure its own storeIf names, where the storeIf of the plugin stores everything', async () => {
    const { app, store } = await start([], {
      profiles: ['idempotency-store-if-controller'],
      plugin: i => i.scope(false).storeIf(() => true),
    })

    await post(app, '/charges', {}, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/charges', {}, { 'idempotency-key': 'k1' })

    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([500, null])
    // Each request claimed the key: the route is protected, and the first one released it.
    expect(store.acquires).toBe(2)
  })
})

describe('idempotency() at start-up', () => {
  it('refuses to start without Idempotency()', async () => {
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) }).use(
      idempotency(i => i.scope(false)),
    )
    opened.push(app)

    expect(await startupCode(app.bootstrap())).toBe('ERR_FEATURE_NOT_INSTALLED')
  })

  it('refuses to start without a scope decision', async () => {
    expect(await startupCode(start([], { plugin: () => {} }))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('refuses to replay Set-Cookie', async () => {
    expect(await startupCode(start([], { plugin: i => i.scope(false).replayHeaders('Set-Cookie') }))).toBe(
      'ERR_IDEMPOTENCY_CONFIGURATION',
    )
  })

  it('refuses a streamed body with no fingerprint of its own, and accepts one that leaves the body out', async () => {
    expect(await startupCode(start([], { profiles: ['idempotency-stream-body'] }))).toBe(
      'ERR_IDEMPOTENCY_CONFIGURATION',
    )
    expect(await startupCode(start([], { profiles: ['idempotency-stream-body-loose'] }))).toBe(undefined)
  })

  // Without the plugin, or with it on another router only, the route would boot and run every retry unprotected.
  it('refuses to start when no idempotency() covers a route that declares idempotency', async () => {
    const boot = async (wire: (app: WebApplication, covered: Router, other: Router) => void) => {
      const covered = payments({ runs: 0 })
      const other = new Router('/other')
      other
        .post('/refunds')
        .config({ idempotency: {} })
        .handler(() => 'refunded')
      const app = createWebApplication({
        adapter: node(),
        container: new CaffeineIoC({ decorators: false }),
      }).install(Idempotency(i => i.store(new MemoryIdempotencyStore())))
      wire(app, covered, other)
      opened.push(app)
      return startupCode(app.bootstrap())
    }

    expect(await boot((app, covered, other) => app.mount(covered, other))).toBe('ERR_ROUTE_REQUIREMENT_UNMET')
    expect(
      await boot((app, covered, other) => {
        covered.use(idempotency(i => i.scope(false)))
        app.mount(covered, other)
      }),
    ).toBe('ERR_ROUTE_REQUIREMENT_UNMET')
    expect(
      await boot((app, covered) => {
        covered.use(idempotency(i => i.scope(false)))
        app.mount(covered)
      }),
    ).toBe(undefined)
  })

  // Each plugin claimed the key under an owner of its own: the second always found the first's lease, and every
  // request answered 409.
  it('refuses two idempotency() plugins covering one route', async () => {
    const covered = payments({ runs: 0 })
    covered.use(idempotency(i => i.scope(false)))

    expect(await startupCode(start([covered]))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('refuses a per-route ttl of zero', async () => {
    expect(await startupCode(start([], { profiles: ['idempotency-bad-ttl'] }))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('starts with a per-route lockTTL just above three times the storeTimeout of its instance', async () => {
    const { app } = await start([payments({ runs: 0 }, { lockTTL: 15 * Second + 1 * Millisecond })])

    expect((await post(app, '/payments', {}, { 'idempotency-key': 'k1' })).status).toBe(201)
  })

  for (const [label, bad] of [
    ['ttl of zero', { ttl: 0 }],
    ['lockTTL of three times the storeTimeout of its instance', { lockTTL: 15 * Second }],
    ['maxLockHold of zero', { maxLockHold: 0 }],
    ['retryAfter of zero', { retryAfter: 0 }],
  ] as const) {
    it(`refuses a per-route ${label}, and names the route`, async () => {
      await expect(start([payments({ runs: 0 }, bad)])).rejects.toMatchObject({
        code: 'ERR_IDEMPOTENCY_CONFIGURATION',
        message: expect.stringContaining('POST /payments') as string,
      })
    })
  }
})

describe('idempotency() on paths a request rarely takes', () => {
  it('lets a safe method through on a route that also takes POST, without a key or a claim', async () => {
    const router = new Router('')
    router
      .route(['GET', 'POST'], '/both')
      .config({ idempotency: {} })
      .handler(() => ({ ok: true }))
    const { app, store } = await start([router])

    const read = await app.request('/both')

    expect(read.status).toBe(200)
    expect(store.acquires).toBe(0)
  })

  it('leaves the stored response in place when the timeout overtook a claim that found it', async () => {
    const counter = { runs: 0 }
    const store = new CountingStore()
    const router = new Router('')
    router
      .post('/claim')
      .timeout(1 * Second)
      .config({ idempotency: {} })
      .handler(() => {
        counter.runs++
        return { ok: true }
      })
    const { app } = await start([router], { store })
    const stored = await post(app, '/claim', {}, { 'idempotency-key': 'k1' })
    const gate = latch()
    store.gate = gate.promise
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const pending = post(app, '/claim', {}, { 'idempotency-key': 'k1' })
    await vi.advanceTimersByTimeAsync(1 * Second)
    const overtaken = await pending
    gate.open()
    await vi.advanceTimersByTimeAsync(0)
    store.gate = undefined
    const replay = await post(app, '/claim', {}, { 'idempotency-key': 'k1' })

    expect([stored.status, overtaken.status]).toEqual([200, 503])
    expect([replay.status, replay.headers.get('idempotent-replayed')]).toEqual([200, 'true'])
    expect(counter.runs).toBe(1)
  })

  it('replays a route whose constraint value is a regular expression', async () => {
    const counter = { runs: 0 }
    const router = new Router('').config(constraint('host', /^api\./))
    router
      .post('/pay')
      .config({ idempotency: {} })
      .handler(() => ({ run: ++counter.runs }))
    const { app } = await start([router])
    const headers = { 'idempotency-key': 'k1', host: 'api.example.com' }

    await post(app, '/pay', {}, headers)
    const replay = await post(app, '/pay', {}, headers)

    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect(counter.runs).toBe(1)
  })

  it('leaves the body out of the fingerprint with fingerprint: false, so the key alone decides', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter, { fingerprint: false })])

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const other = await post(app, '/payments', { amount: 20 }, { 'idempotency-key': 'k1' })

    expect([other.status, other.headers.get('idempotent-replayed')]).toEqual([201, 'true'])
    expect(counter.runs).toBe(1)
  })

  it('calls a route fingerprint written as a method on its options object', async () => {
    const counter = { runs: 0 }
    const idempotency = {
      salt: 'payments',
      fingerprint(this: { salt: string }) {
        return this.salt
      },
    }
    const { app } = await start([payments(counter, idempotency)])

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/payments', { amount: 20 }, { 'idempotency-key': 'k1' })

    expect([first.status, replay.status, replay.headers.get('idempotent-replayed')]).toEqual([201, 201, 'true'])
    expect(counter.runs).toBe(1)
  })

  it('fingerprints the request with the route fingerprint function, not the body', async () => {
    const counter = { runs: 0 }
    const { app } = await start([
      payments(counter, { fingerprint: (ctx: IContext) => (ctx.req.body() as { amount: number }).amount }),
    ])

    await post(app, '/payments', { amount: 10, note: 'first' }, { 'idempotency-key': 'k1' })
    const sameAmount = await post(app, '/payments', { amount: 10, note: 'second' }, { 'idempotency-key': 'k1' })
    const otherAmount = await post(app, '/payments', { amount: 20, note: 'first' }, { 'idempotency-key': 'k1' })

    expect(sameAmount.headers.get('idempotent-replayed')).toBe('true')
    expect([otherAmount.status, await codeOf(otherAmount)]).toEqual([422, 'ERR_HTTP_IDEMPOTENCY_KEY_REUSED'])
    expect(counter.runs).toBe(1)
  })

  it('replays a header sent more than once as each value, and leaves one an earlier hook set alone', async () => {
    const router = new Router('')
    router
      .post('/multi')
      .config({ idempotency: {} })
      .handler(ctx => {
        ctx.header('x-multi', 'a').header('x-multi', 'b', { append: true })
        return { ok: true }
      })
    const { app } = await start([router], {
      plugin: i => i.scope(false).replayHeaders('x-multi'),
      before: a =>
        a.onBeforeHandler((ctx: IContext) => {
          if (ctx.req.header('x-pre') !== undefined) {
            ctx.header('x-multi', 'pre')
          }
        }),
    })

    const first = await post(app, '/multi', {}, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/multi', {}, { 'idempotency-key': 'k1' })
    const hooked = await post(app, '/multi', {}, { 'idempotency-key': 'k1', 'x-pre': '1' })

    expect(first.headers.get('x-multi')).toBe('a, b')
    expect([replay.headers.get('idempotent-replayed'), replay.headers.get('x-multi')]).toEqual(['true', 'a, b'])
    expect([hooked.headers.get('idempotent-replayed'), hooked.headers.get('x-multi')]).toEqual(['true', 'pre'])
  })

  it('replays a response that had no body', async () => {
    const router = new Router('')
    router
      .post('/empty')
      .status(204)
      .config({ idempotency: {} })
      .handler(() => undefined)
    const { app } = await start([router])

    await post(app, '/empty', {}, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/empty', {}, { 'idempotency-key': 'k1' })

    expect([replay.status, replay.headers.get('idempotent-replayed'), await replay.text()]).toEqual([204, 'true', ''])
  })

  it('stores a response whose content-encoding is identity, as uncoded', async () => {
    const router = new Router('')
    router
      .post('/identity')
      .config({ idempotency: {} })
      .handler(ctx => {
        ctx.header('content-encoding', 'Identity')
        return { ok: true }
      })
    const { app } = await start([router])

    await post(app, '/identity', {}, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/identity', {}, { 'idempotency-key': 'k1' })

    expect([replay.status, replay.headers.get('idempotent-replayed')]).toEqual([200, 'true'])
    expect(await replay.json()).toEqual({ ok: true })
  })

  it('warns once per route that it cannot store a streamed response', async () => {
    const warnings: string[] = []
    const router = new Router('')
    router
      .post('/stream')
      .config({ idempotency: {} })
      .handler(ctx => {
        ctx.header('content-type', 'text/plain')
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('chunk'))
            controller.close()
          },
        })
      })
    const { app } = await start([router], { logger: recordingLogger(warnings) })

    await (await post(app, '/stream', {}, { 'idempotency-key': 'k1' })).text()
    await (await post(app, '/stream', {}, { 'idempotency-key': 'k2' })).text()

    expect(warnings.filter(w => w.endsWith('the handler streamed or coded it'))).toEqual([
      'Cannot store the response of "POST /stream": the handler streamed or coded it',
    ])
  })

  it('sends the response and logs it when the store refuses to keep it', async () => {
    class RefusingStore extends CountingStore {
      override complete(): Promise<boolean> {
        return Promise.reject(new Error('store down'))
      }
    }
    const warnings: string[] = []
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], {
      store: new RefusingStore(),
      logger: recordingLogger(warnings),
    })

    const first = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(first.status).toBe(201)
    expect(warnings).toContain('Cannot store the response of "POST /payments"')
  })

  it('warns once when the onSend hooks before it fail, and logs a record it then cannot settle', async () => {
    class RefusingStore extends CountingStore {
      override complete(): Promise<boolean> {
        return Promise.reject(new Error('store down'))
      }
    }
    const warnings: string[] = []
    let unsettled = 0
    const settled = latch()
    const logger = recordingLogger(warnings, message => {
      if (message.startsWith('Cannot settle the record') && ++unsettled === 2) {
        settled.open()
      }
    })
    const { app } = await start([payments({ runs: 0 })], {
      store: new RefusingStore(),
      logger,
      before: a => a.use(brokenSend({ on: true })),
    })

    await (await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })).text()
    await (await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k2' })).text()
    await settled.promise

    expect(warnings.filter(w => w.endsWith('the onSend hooks before this one did not finish'))).toEqual([
      'Cannot store the response of "POST /payments": the onSend hooks before this one did not finish',
    ])
    expect(warnings.filter(w => w === 'Cannot settle the record of "POST /payments"')).toHaveLength(2)
  })

  it('sends the response unstored once the lease was taken over while the handler ran', async () => {
    class TakenOverStore extends CountingStore {
      completes = 0

      override extend(): Promise<boolean> {
        return Promise.resolve(false)
      }

      override complete(
        lease: IdempotencyLease,
        outcome: Uint8Array,
        ttl: number,
        options?: IdempotencyCompleteOptions,
      ): Promise<boolean> {
        this.completes++
        return super.complete(lease, outcome, ttl, options)
      }
    }
    const store = new TakenOverStore()
    const router = new Router('')
    router
      .post('/slow')
      .status(201)
      .config({ idempotency: {} })
      .handler(async ctx => {
        const signal = executionIn(ctx)!.signal
        if (!signal.aborted) {
          await once(signal, 'abort')
        }
        return { id: 'p-1' }
      })
    const { app } = await start([router], { store, lockTTL: 300 * Millisecond })

    const first = await post(app, '/slow', {}, { 'idempotency-key': 'k1' })

    expect([first.status, await first.json()]).toEqual([201, { id: 'p-1' }])
    expect(store.completes).toBe(0)
  })

  it('refuses at start-up a constraint value the fingerprint cannot tell apart', async () => {
    const router = new Router('').config(constraint('tier', { level: 1 } as never))
    router
      .post('/pay')
      .config({ idempotency: {} })
      .handler(() => ({ ok: true }))

    expect(
      await startupCode(start([router], { before: a => a.server(() => ({ constraints: [headerStrategy('tier')] })) })),
    ).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  // Each declaration orders its constraints its own way: a retry must match whichever instance receives it.
  it('replays a key across instances that declare the same constraints in another order', async () => {
    const counter = { runs: 0 }
    const store = new CountingStore()
    const instance = async (...names: string[]): Promise<WebApplication> => {
      const router = new Router('').config(...names.map(name => constraint(name, `${name}-1`)))
      router
        .post('/pay')
        .config({ idempotency: {} })
        .handler(() => ({ run: ++counter.runs }))
      const { app } = await start([router], {
        store,
        before: a => a.server(() => ({ constraints: names.map(headerStrategy) })),
      })
      return app
    }
    const first = await instance('zone', 'alpha', 'tier')
    const second = await instance('tier', 'zone', 'alpha')
    const headers = { 'idempotency-key': 'k1', 'x-zone': 'zone-1', 'x-alpha': 'alpha-1', 'x-tier': 'tier-1' }

    await post(first, '/pay', {}, headers)
    const retry = await post(second, '/pay', {}, headers)

    expect([retry.status, retry.headers.get('idempotent-replayed')]).toEqual([200, 'true'])
    expect(counter.runs).toBe(1)
  })

  it('answers 503 for a stored record it cannot read', async () => {
    class CorruptStore extends CountingStore {
      corrupt = false

      override async acquire(
        claim: IdempotencyClaim,
        options?: IdempotencyStoreCallOptions,
      ): Promise<IdempotencyAcquireResult> {
        const found = await super.acquire(claim, options)
        return this.corrupt && found.state === 'completed' ? { ...found, outcome: new Uint8Array([0x09]) } : found
      }
    }
    const store = new CorruptStore()
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], { store })

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    store.corrupt = true
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect([retry.status, await codeOf(retry)]).toEqual([503, 'ERR_HTTP_IDEMPOTENCY_UNAVAILABLE'])
    expect(counter.runs).toBe(1)
  })

  it('hands a fingerprint it cannot compute to the error handler as it is', async () => {
    const counter = { runs: 0 }
    const seen: Error[] = []
    const { app } = await start([payments(counter, { fingerprint: () => ({ call: () => 1 }) })], {
      before: a => a.onError((_ctx: IContext, error: Error) => void seen.push(error)),
    })

    const refused = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(refused.status).toBe(500)
    expect(seen.map(error => [error.name, (error as { code?: string }).code])).toEqual([
      ['ErrIdempotencyConfiguration', 'ERR_IDEMPOTENCY_CONFIGURATION'],
    ])
    expect(counter.runs).toBe(0)
  })

  // The server adds a charset to a JSON type as it sends: a replay carried one the first response did not.
  it('sends and replays one content type when complete is given a JSON type without a charset', async () => {
    const router = new Router('')
    router
      .post('/problem')
      .config({ idempotency: {} })
      .handler(async ctx => {
        ctx.header('content-type', 'application/problem+json')
        await executionIn(ctx)!.complete({ a: 1 })
        return { a: 1 }
      })
    const { app } = await start([router])

    const first = await post(app, '/problem', {}, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/problem', {}, { 'idempotency-key': 'k1' })

    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect([first.headers.get('content-type'), replay.headers.get('content-type')]).toEqual([
      'application/problem+json; charset=utf-8',
      'application/problem+json; charset=utf-8',
    ])
  })

  it('completes with JSON under its own content type through execution.complete and replays it', async () => {
    const type = 'application/vnd.x+json; charset=utf-8'
    const router = new Router('')
    router
      .post('/completed')
      .config({ idempotency: {} })
      .handler(async ctx => {
        ctx.header('content-type', type)
        await executionIn(ctx)!.complete({ a: 1 })
        return { a: 1 }
      })
    const { app } = await start([router])

    const first = await post(app, '/completed', {}, { 'idempotency-key': 'k1' })
    const replay = await post(app, '/completed', {}, { 'idempotency-key': 'k1' })

    expect([first.headers.get('content-type'), await first.json()]).toEqual([type, { a: 1 }])
    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect([replay.headers.get('content-type'), await replay.json()]).toEqual([type, { a: 1 }])
  })

  it('reads the key from the header the plugin names', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], { plugin: i => i.scope(false).header('x-key') })

    await post(app, '/payments', { amount: 10 }, { 'x-key': 'k1' })
    const replay = await post(app, '/payments', { amount: 10 }, { 'x-key': 'k1' })
    const standard = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect([standard.status, await codeOf(standard)]).toEqual([400, 'ERR_HTTP_IDEMPOTENCY_KEY_REQUIRED'])
    expect(counter.runs).toBe(1)
  })

  it('runs a request without a key when the plugin makes the key optional', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], { plugin: i => i.scope(false).required(false) })

    const first = await post(app, '/payments', { amount: 10 })
    const second = await post(app, '/payments', { amount: 10 })

    expect([first.status, second.status, counter.runs]).toEqual([201, 201, 2])
  })

  it('releases the key when the plugin storeIf answers false, so a retry runs again', async () => {
    const counter = { runs: 0 }
    const { app } = await start([payments(counter)], { plugin: i => i.scope(false).storeIf(() => false) })

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const retry = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect([retry.status, retry.headers.get('idempotent-replayed'), counter.runs]).toEqual([201, null, 2])
  })
})

describe('HTTPIdempotencyContext', () => {
  it('reads the key its request claimed, though resolved before the claim', async () => {
    let early: HTTPIdempotencyContext | undefined
    let earlyExecution: unknown = 'unread'
    let same = false
    let key: string | undefined
    const router = new Router('')
    router
      .post('/injected')
      .config({ idempotency: {} })
      .inject({ idempotency: HTTPIdempotencyContext })
      .handler((_ctx, deps) => {
        same = deps.idempotency === early
        key = deps.idempotency.execution?.key
        return { id: 1 }
      })
    const { app } = await start([router], {
      decorators: true,
      before: a =>
        a.onRequest(() => {
          early = a.container.get(HTTPIdempotencyContext)
          earlyExecution = early.execution
        }),
    })

    await post(app, '/injected', {}, { 'idempotency-key': 'k1' })

    expect(earlyExecution).toBe(undefined)
    expect(same).toBe(true)
    expect(key).toBe('k1')
  })

  it('reads no execution on a route idempotency() does not protect', async () => {
    let seen: unknown = 'unread'
    const router = new Router('')
    router
      .post('/open')
      .inject({ idempotency: HTTPIdempotencyContext })
      .handler((_ctx, deps) => {
        seen = deps.idempotency.execution
        return { id: 1 }
      })
    const { app } = await start([router], { decorators: true })

    await post(app, '/open', {}, { 'idempotency-key': 'k1' })

    expect(seen).toBe(undefined)
  })

  it('reaches a singleton through a provider, request by request', async () => {
    const keys: (string | undefined)[] = []
    const router = new Router('')
    router
      .post('/charges')
      .config({ idempotency: {} })
      .inject({ charges: Charges })
      .handler((_ctx, deps) => {
        keys.push(deps.charges.key())
        return { id: 1 }
      })
    const { app } = await start([router], {
      decorators: true,
      before: a =>
        a.container.bind(Charges, t => t.toSelf([$i.provide(HTTPIdempotencyContext)]).lifetime(Scopes.SINGLETON)),
    })

    await post(app, '/charges', {}, { 'idempotency-key': 'k1' })
    await post(app, '/charges', {}, { 'idempotency-key': 'k2' })

    expect(keys).toEqual(['k1', 'k2'])
  })

  it('reads no execution in a request scope that serves no HTTP request', async () => {
    const { app } = await start([], { decorators: true })

    const [execution, context] = await app.container.requestScopeManager.run(() => [
      app.container.get(HTTPIdempotencyContext).execution,
      app.container.get(IContext) as IContext | undefined,
    ])

    expect(execution).toBe(undefined)
    expect(context).toBe(undefined)
  })

  it('stays out of a container that serves no HTTP request', async () => {
    const container = new CaffeineIoC()

    await container.init()

    expect(container.has(HTTPIdempotencyContext)).toBe(false)
    await container.dispose()
  })

  it('gives a retry the key hash of the first try, and another caller or another key a different one', async () => {
    const hashes: string[] = []
    const router = new Router('')
    router
      .post('/charges')
      .config({ idempotency: { storeIf: () => false } })
      .handler(ctx => {
        hashes.push(executionIn(ctx)!.keyHash)
        return { id: 1 }
      })
    const { app } = await start([router], { plugin: i => i.scope(ctx => ctx.req.header('x-tenant')) })

    await post(app, '/charges', {}, { 'idempotency-key': 'k1', 'x-tenant': 'a' })
    await post(app, '/charges', {}, { 'idempotency-key': 'k1', 'x-tenant': 'a' })
    await post(app, '/charges', {}, { 'idempotency-key': 'k1', 'x-tenant': 'b' })
    await post(app, '/charges', {}, { 'idempotency-key': 'k2', 'x-tenant': 'a' })

    const sha256 = expect.stringMatching(/^[0-9a-f]{64}$/)
    expect(hashes).toEqual([sha256, sha256, sha256, sha256])
    expect(hashes[1]).toBe(hashes[0])
    expect(new Set(hashes).size).toBe(3)
  })

  it('keeps the key hash of two callers apart while both requests of one key run at once', async () => {
    const seen = new Map<string, (string | undefined)[]>()
    const both = latch()
    const router = new Router('')
    router
      .post('/charges')
      .config({ idempotency: {} })
      .handler(async ctx => {
        const execution = executionIn(ctx)!
        const before = execution.keyHash
        const tenant = ctx.req.header('x-tenant')!
        seen.set(tenant, [before])
        if (seen.size === 2) {
          both.open()
        }
        await both.promise
        seen.set(tenant, [before, execution.keyHash, executionIn(ctx)?.keyHash])
        return { id: tenant }
      })
    const { app } = await start([router], { plugin: i => i.scope(ctx => ctx.req.header('x-tenant')) })

    await Promise.all(
      ['a', 'b'].map(tenant => post(app, '/charges', {}, { 'idempotency-key': 'k1', 'x-tenant': tenant })),
    )

    const [a, b] = [seen.get('a')!, seen.get('b')!]
    expect(a[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(b[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(new Set(a)).toEqual(new Set([a[0]]))
    expect(new Set(b)).toEqual(new Set([b[0]]))
    expect(a[0]).not.toBe(b[0])
  })

  it('gives the instance that takes a cut request over the key hash of the first try', async () => {
    const lockTTL = 3 * Second
    const store = new CountingStore()
    const started = latch()
    const hashes: (string | undefined)[] = []
    const charges = (work: () => Promise<unknown>) => {
      const router = new Router('')
      router
        .post('/charges')
        .config({ idempotency: {} })
        .handler(ctx => {
          hashes.push(executionIn(ctx)?.keyHash)
          return work()
        })
      return router
    }
    const plugin = (i: IdempotencyHTTPBuilder) => void i.scope(ctx => ctx.req.header('x-tenant'))
    const first = await start(
      [
        charges(() => {
          started.open()
          return new Promise<never>(() => {})
        }),
      ],
      { store, lockTTL, plugin, before: a => a.shutdown(s => s.shutdownTimeout(50 * Millisecond)) },
    )
    const second = await start([charges(async () => ({ id: 1 }))], { store, lockTTL, plugin })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const headers = { 'idempotency-key': 'k1', 'x-tenant': 'a' }

    void post(first.app, '/charges', {}, headers).catch(() => {})
    await started.promise
    const closing = first.app.close()
    await vi.advanceTimersByTimeAsync(50)
    await closing
    opened.splice(opened.indexOf(first.app), 1)
    await vi.advanceTimersByTimeAsync(lockTTL)
    const taken = await post(second.app, '/charges', {}, headers)

    expect(taken.status).toBe(200)
    expect(hashes).toHaveLength(2)
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(hashes[1]).toBe(hashes[0])
  })

  it('tells callers apart in the key hash by the scope of the route, over a plugin that shares its keys', async () => {
    const hashes: (string | undefined)[] = []
    const router = new Router('')
    router
      .post('/charges')
      .config({ idempotency: { scope: (ctx: IContext) => ctx.req.header('x-tenant') } })
      .handler(ctx => {
        hashes.push(executionIn(ctx)?.keyHash)
        return { id: 1 }
      })
    const { app } = await start([router], { plugin: i => i.scope(false) })

    await post(app, '/charges', {}, { 'idempotency-key': 'k1', 'x-tenant': 'a' })
    await post(app, '/charges', {}, { 'idempotency-key': 'k1', 'x-tenant': 'b' })

    expect(hashes).toHaveLength(2)
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(hashes[1]).toMatch(/^[0-9a-f]{64}$/)
    expect(hashes[1]).not.toBe(hashes[0])
  })
})

// A trace names each hook after its function: one with no name says nothing about the plugin that was slow.
it('names every hook idempotency() adds after itself', async () => {
  const asked: string[] = []
  await start(
    [
      new Router('/orders')
        .config({ idempotency: {} })
        .post('/')
        .handler(() => 'placed') as unknown as Router,
    ],
    {
      after: app =>
        void app.onRoute(route => {
          route.trace = (point, name, run) => {
            asked.push(`${point} ${name}`)
            return run
          }
        }),
    },
  )

  expect(asked.toSorted()).toEqual([
    'onBeforeHandler idempotency',
    'onError idempotency',
    'onRequestEnd idempotency',
    'onSend idempotency',
    'onSend idempotency',
  ])
})

describe('idempotency() with named instances', () => {
  function appWith(stores: Record<string, CountingStore>, logger?: Logger): WebApplication {
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }), logger })
    for (const [name, store] of Object.entries(stores)) {
      app.install(Idempotency(name, i => i.store(store)))
    }
    opened.push(app)
    return app
  }

  it.each([
    { plugin: undefined, route: undefined, claimed: 'default' },
    { plugin: undefined, route: 'payments', claimed: 'payments' },
    { plugin: 'payments', route: undefined, claimed: 'payments' },
    { plugin: 'payments', route: 'default', claimed: 'default' },
  ])(
    'claims on the $claimed store when the plugin names $plugin and the route $route',
    async ({ plugin, route, claimed }) => {
      const stores = { default: new CountingStore(), payments: new CountingStore() }
      const counter = { runs: 0 }
      const app = appWith(stores)
      app.use(plugin === undefined ? idempotency(i => i.scope(false)) : idempotency(plugin, i => i.scope(false)))
      app.mount(payments(counter, route === undefined ? {} : { instance: route }))
      await app.bootstrap()

      await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
      const second = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

      const other = claimed === 'default' ? 'payments' : 'default'
      expect(stores[claimed as keyof typeof stores].acquires).toBe(2)
      expect(stores[other].acquires).toBe(0)
      expect(second.headers.get('idempotent-replayed')).toBe('true')
      expect(counter.runs).toBe(1)
    },
  )

  it.each([
    { who: 'the plugin', plugin: 'ghost', route: undefined },
    { who: 'a route', plugin: undefined, route: 'ghost' },
  ])('refuses to start when $who names an instance that is not installed', async ({ plugin, route }) => {
    const app = appWith({ default: new CountingStore() })
    app.use(plugin === undefined ? idempotency(i => i.scope(false)) : idempotency(plugin, i => i.scope(false)))
    app.mount(payments({ runs: 0 }, route === undefined ? {} : { instance: route }))

    const error = await app.bootstrap().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrFeatureNotInstalled)
    // The message is the only place that says which instance to install.
    expect((error as Error).message).toContain("Idempotency('ghost', ")
  })

  it('checks the lockTTL of a route against the storeTimeout of the instance it names', async () => {
    const boot = (lockTTL: number, instance?: string) => {
      const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .install(Idempotency(i => i.store(new CountingStore())))
        .install(Idempotency('fast', i => i.store(new CountingStore()).storeTimeout(1 * Second)))
        .install(
          Idempotency('slow', i =>
            i
              .store(new CountingStore())
              .lockTTL(2 * Minute)
              .storeTimeout(30 * Second),
          ),
        )
        .use(idempotency(i => i.scope(false)))
      app.mount(payments({ runs: 0 }, { lockTTL, instance }))
      opened.push(app)
      return app.bootstrap()
    }
    const refused = { code: 'ERR_IDEMPOTENCY_CONFIGURATION' }

    await expect(boot(5 * Second)).rejects.toMatchObject(refused)
    await boot(5 * Second, 'fast')
    await boot(1 * Minute)
    await expect(boot(1 * Minute, 'slow')).rejects.toMatchObject(refused)
  })

  it('serves an application that has named installs only', async () => {
    const stores = { payments: new CountingStore() }
    const counter = { runs: 0 }
    const app = appWith(stores)
    app.use(idempotency('payments', i => i.scope(false)))
    app.mount(payments(counter))
    await app.bootstrap()

    await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })
    const second = await post(app, '/payments', { amount: 10 }, { 'idempotency-key': 'k1' })

    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect([counter.runs, stores.payments.acquires]).toEqual([1, 2])
  })

  it('logs what happens on a route under the instance the route names', async () => {
    const warned: string[] = []
    const loggerNamed = (name: string): Logger => ({
      ...newNoopLogger(),
      warn: () => void warned.push(name),
      child: bindings => loggerNamed(String(bindings.name)),
    })
    const app = appWith({ default: new CountingStore(), payments: new CountingStore() }, loggerNamed('app'))
    app.use(idempotency(i => i.scope(false)))
    const router = new Router('')
    router
      .post('/export')
      .config({ idempotency: { instance: 'payments' } })
      .handler(() => Readable.from(['a streamed response is not stored']))
    app.mount(router)
    await app.bootstrap()

    await (await post(app, '/export', {}, { 'idempotency-key': 'k1' })).text()

    expect(warned.filter(name => name.startsWith('idempotency'))).toEqual(['idempotency:payments'])
  })

  it('refuses to start when no idempotency() covers a route, with named installs only', async () => {
    const app = appWith({ orders: new CountingStore(), payments: new CountingStore() })
    app.mount(payments({ runs: 0 }))

    expect(await startupCode(app.bootstrap())).toBe('ERR_ROUTE_REQUIREMENT_UNMET')
  })

  it('serves routes of several instances through one plugin, header and replayed headers shared', async () => {
    const stores = { default: new CountingStore(), orders: new CountingStore(), payments: new CountingStore() }
    const runs: string[] = []
    const app = appWith(stores)
    app.use(idempotency(i => i.scope(false).header('x-key').replayHeaders('x-run')))
    for (const [path, options] of [
      ['/plain', {}],
      ['/orders', { instance: 'orders' }],
      ['/payments', { instance: 'payments' }],
    ] as const) {
      const router = new Router('')
      router
        .post(path)
        .config({ idempotency: options })
        .handler(ctx => {
          runs.push(path)
          ctx.header('x-run', path)
          return { path }
        })
      app.mount(router)
    }
    await app.bootstrap()

    const replayed: unknown[] = []
    for (const _round of [1, 2]) {
      for (const path of ['/plain', '/orders', '/payments']) {
        const response = await post(app, path, {}, { 'x-key': 'k1' })
        replayed.push([response.headers.get('idempotent-replayed'), response.headers.get('x-run')])
      }
    }

    expect(runs).toEqual(['/plain', '/orders', '/payments'])
    expect(replayed).toEqual([
      [null, '/plain'],
      [null, '/orders'],
      [null, '/payments'],
      ['true', '/plain'],
      ['true', '/orders'],
      ['true', '/payments'],
    ])
    expect([stores.default.acquires, stores.orders.acquires, stores.payments.acquires]).toEqual([2, 2, 2])
  })

  it('refuses to start when its own instance is not installed, also when every route names another', async () => {
    const app = appWith({ payments: new CountingStore() })
    app.use(idempotency(i => i.scope(false)))
    app.mount(payments({ runs: 0 }, { instance: 'payments' }))

    expect(await startupCode(app.bootstrap())).toBe('ERR_FEATURE_NOT_INSTALLED')
  })

  it('refuses two plugins covering one route, also when each names another instance', async () => {
    const app = appWith({ default: new CountingStore(), payments: new CountingStore() })
    const covered = payments({ runs: 0 })
    covered.use(idempotency('payments', i => i.scope(false)))
    app.use(idempotency(i => i.scope(false)))
    app.mount(covered)

    expect(await startupCode(app.bootstrap())).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it("claims a controller's routes on the instance it names, and a method's own options replace it whole", async () => {
    const stores = { default: new CountingStore(), payments: new CountingStore() }
    const app = createWebApplication({
      adapter: node(),
      container: new CaffeineIoC({ profiles: ['idempotency-named-controller'] }),
    }).use(idempotency(i => i.scope(false)))
    for (const [name, store] of Object.entries(stores)) {
      app.install(Idempotency(name, i => i.store(store)))
    }
    opened.push(app)
    await app.bootstrap()

    await post(app, '/invoices', {}, { 'idempotency-key': 'k1' })
    expect([stores.default.acquires, stores.payments.acquires]).toEqual([0, 1])
    await post(app, '/invoices/void', {}, { 'idempotency-key': 'k1' })
    expect([stores.default.acquires, stores.payments.acquires]).toEqual([1, 1])
  })
})
