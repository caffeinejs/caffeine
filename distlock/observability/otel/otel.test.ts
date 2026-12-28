import { tracingChannel } from 'node:diagnostics_channel'

import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import {
  context,
  diag,
  DiagLogLevel,
  SpanStatusCode,
  trace,
  type Attributes,
  type DiagLogger,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend } from '../../backend.js'
import { FaultyBackend } from '../../backend.testkit.js'
import { MemoryLockBackend } from '../../backend/memory/index.js'
import { systemClock, type LockClock } from '../../clock.js'
import { DistLock } from '../../distlock.js'
import { DistributedLock } from '../../plugin.js'
import { ManualClock } from '../../testing/index.js'
import { DIST_LOCK_CHANNELS } from '../channels.js'
import { instrumentDistLock, type DistLockInstrumentationOptions } from './otel.js'

const contextManager = new AsyncLocalStorageContextManager()

beforeAll(() => {
  contextManager.enable()
  context.setGlobalContextManager(contextManager)
})

afterAll(() => {
  context.disable()
})

const cleanups: Array<() => Promise<unknown> | void> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function newLock(
  backend: DistLockBackend = new MemoryLockBackend(),
  clock: LockClock = systemClock,
): Promise<DistLock> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger: false }).install(
    DistributedLock(d => d.backend(backend).clock(clock)),
  )

  await app.bootstrap()
  cleanups.push(() => app.close())

  return app.container.get(DistLock)
}

function instrument(options: Omit<DistLockInstrumentationOptions, 'tracerProvider' | 'meterProvider'> = {}) {
  const exporter = new InMemorySpanExporter()
  const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
  const meterProvider = new MeterProvider({ readers: [reader] })

  const stop = instrumentDistLock({ tracerProvider, meterProvider, ...options })
  cleanups.push(
    () => tracerProvider.shutdown(),
    () => meterProvider.shutdown(),
    stop,
  )

  return {
    stop,
    tracer: tracerProvider.getTracer('test'),
    spans: () => exporter.getFinishedSpans(),
    /** Every data point of the named metric, as its attributes plus its value. */
    points: async (name: string) => {
      const { resourceMetrics } = await reader.collect()
      return resourceMetrics.scopeMetrics
        .flatMap(scope => scope.metrics)
        .filter(metric => metric.descriptor.name === name)
        .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>)
    },
    allAttributes: async () => {
      const { resourceMetrics } = await reader.collect()
      return resourceMetrics.scopeMetrics
        .flatMap(scope => scope.metrics)
        .flatMap(metric => (metric.dataPoints as Array<{ attributes: Attributes }>).map(point => point.attributes))
    },
  }
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  // On `performance`, which keeps running in a test that freezes `Date`.
  const deadline = performance.now() + timeoutMs
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error('condition not met in time')
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('instrumentDistLock spans', () => {
  // A lock span is only useful in the trace of the request that took the lock, and the acquisition and release
  // belong under the call that made them, not next to it.
  it('records the withLock span under the caller, with its acquire and release nested inside', async () => {
    const otel = instrument()
    const lock = await newLock()
    const request = otel.tracer.startSpan('request')

    await context.with(trace.setSpan(context.active(), request), () => lock.withLock('orders:1', () => 'done'))
    request.end()

    const spans = otel.spans().filter(span => span.name.startsWith('distlock.'))
    expect(spans.map(span => span.name).sort()).toEqual(['distlock.acquire', 'distlock.release', 'distlock.withLock'])

    for (const span of spans) {
      expect(span.attributes['distlock.key']).toBe('orders:1')
    }

    const withLock = spans.find(span => span.name === 'distlock.withLock')!
    const acquire = spans.find(span => span.name === 'distlock.acquire')!
    const release = spans.find(span => span.name === 'distlock.release')!
    expect(withLock.parentSpanContext?.spanId).toBe(request.spanContext().spanId)
    expect(acquire.parentSpanContext?.spanId).toBe(withLock.spanContext().spanId)
    expect(release.parentSpanContext?.spanId).toBe(withLock.spanContext().spanId)

    expect(acquire.attributes).toMatchObject({ 'distlock.outcome': 'acquired', 'distlock.mode': 'wait' })
    expect(release.attributes['distlock.lease_id']).toBe(acquire.attributes['distlock.lease_id'])
    expect(release.attributes['distlock.lapsed']).toBe(false)
  })

  it('records the fencing token on the acquire span and on no metric', async () => {
    const otel = instrument()
    const lock = await newLock()

    const token = await lock.withLock('orders:1', held => held.fencingToken)

    const acquire = otel.spans().find(span => span.name === 'distlock.acquire')!
    expect(acquire.attributes['distlock.fencing_token']).toBe(token)

    const attributes = await otel.allAttributes()
    expect(attributes).not.toEqual([])
    for (const point of attributes) {
      expect(Object.keys(point)).not.toContain('distlock.fencing_token')
    }
  })

  it('nests the acquisition a once call made under the once span', async () => {
    const otel = instrument()
    const lock = await newLock()

    await lock.once('job', () => 'ran')

    const once = otel.spans().find(span => span.name === 'distlock.once')!
    const acquire = otel.spans().find(span => span.name === 'distlock.acquire')!
    expect(once.parentSpanContext).toBeUndefined()
    expect(acquire.parentSpanContext?.spanId).toBe(once.spanContext().spanId)
    expect(acquire.attributes['distlock.mode']).toBe('once')
  })

  // A timeout is a failure somebody should see; an abort is the caller changing its mind and must not light up
  // an error dashboard.
  it('marks a timed-out acquisition as an error, and an aborted one as not', async () => {
    const otel = instrument()
    const lock = await newLock()
    await lock.acquire('a', { ttl: 1 * Minute })

    await lock.acquire('a', { wait: 10, retryDelay: 5 }).catch(() => undefined)
    await lock.acquire('a', { signal: AbortSignal.abort() }).catch(() => undefined)

    const [, timedOut, aborted] = otel.spans().filter(span => span.name === 'distlock.acquire')
    expect(timedOut!.status.code).toBe(SpanStatusCode.ERROR)
    expect(timedOut!.events.some(event => event.name === 'exception')).toBe(true)
    expect(aborted!.attributes['distlock.outcome']).toBe('aborted')
    expect(aborted!.status.code).toBe(SpanStatusCode.UNSET)
  })

  it.each(['withLock', 'once'] as const)(
    'marks a %s refused at shutdown as an error, and its acquisition as not',
    async method => {
      const otel = instrument()
      const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger: false }).install(
        DistributedLock(d => d.backend(new MemoryLockBackend())),
      )
      await app.bootstrap()
      const lock = app.container.get(DistLock)
      await app.close()

      await lock[method]('orders:1', () => 'done').catch(() => undefined)

      const status = (name: string) => otel.spans().find(span => span.name === name)!.status.code
      expect(status(`distlock.${method}`)).toBe(SpanStatusCode.ERROR)
      expect(status('distlock.acquire')).toBe(SpanStatusCode.UNSET)
    },
  )

  // A renewal fires long after the call that took the lock may have returned; hanging it under that call's span
  // would stretch a finished request across the whole lease.
  it('records a background renewal as a root span linked to the span that took the lock', async () => {
    const otel = instrument()
    const lock = await newLock()
    const request = otel.tracer.startSpan('request')
    // The clock is frozen, not driven: the SDK's own timers stay real. A renewal that fires late on a busy machine
    // still finds its lease.
    vi.useFakeTimers({ toFake: ['Date'] })

    await context.with(trace.setSpan(context.active(), request), () => lock.acquire('a', { ttl: 60, renew: true }))
    request.end()
    await until(() => otel.spans().some(span => span.name === 'distlock.extend'))

    const renewal = otel.spans().find(span => span.name === 'distlock.extend')!
    expect(renewal.parentSpanContext).toBeUndefined()
    expect(renewal.links.map(link => link.context.spanId)).toEqual([request.spanContext().spanId])
    expect(renewal.attributes).toMatchObject({ 'distlock.renewal': true, 'distlock.outcome': 'extended' })
  })

  it('marks a lost lease as an error', async () => {
    const otel = instrument()
    const backend = new FaultyBackend()
    const lock = await newLock(backend)

    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.stolen = true
    await held.extend()

    const extend = otel.spans().find(span => span.name === 'distlock.extend')!
    expect(extend.status).toMatchObject({ code: SpanStatusCode.ERROR, message: 'lost' })
  })
})

describe('instrumentDistLock metrics', () => {
  // The key is chosen per call and may be unbounded (`order:123`): as a metric attribute it would explode the
  // series count. The label is the bounded dimension a use case is split on instead.
  it('keeps the key out of every metric, and splits them by keyLabel', async () => {
    const otel = instrument({ keyLabel: key => key.split(':')[0] })
    const lock = await newLock()

    const held = await lock.acquire('orders:1', { ttl: 1 * Minute })
    await lock.tryAcquire('orders:1')
    await held.release()
    await lock.once('jobs:nightly', () => 'ran')

    for (const attributes of await otel.allAttributes()) {
      expect(attributes).not.toHaveProperty('distlock.key')
    }

    const acquisitions = (await otel.points('distlock.acquire.duration')).map(point => point.attributes)
    expect(acquisitions).toHaveLength(3)
    expect(acquisitions).toEqual(
      expect.arrayContaining([
        { 'distlock.outcome': 'acquired', 'distlock.mode': 'wait', 'distlock.key.label': 'orders' },
        { 'distlock.outcome': 'held', 'distlock.mode': 'try', 'distlock.key.label': 'orders' },
        { 'distlock.outcome': 'acquired', 'distlock.mode': 'once', 'distlock.key.label': 'jobs' },
      ]),
    )

    expect(await otel.points('distlock.contended')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.key.label': 'orders' }, value: 1 }),
    ])
    expect(await otel.points('distlock.hold.duration')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.lapsed': false, 'distlock.key.label': 'orders' } }),
    ])
    expect(await otel.points('distlock.once')).toEqual([
      expect.objectContaining({
        attributes: { 'distlock.outcome': 'executed', 'distlock.lapsed': false, 'distlock.key.label': 'jobs' },
        value: 1,
      }),
    ])
  })

  // The channels are public: a context another publisher ends without its measurements records a wait of zero and no
  // hold, never NaN.
  it('records a zero wait, and no hold, for a context ended without them', async () => {
    const otel = instrument()
    const service = await newLock()

    tracingChannel(DIST_LOCK_CHANNELS.acquire).asyncEnd.publish({ service, key: 'a', mode: 'try', outcome: 'held' })
    tracingChannel(DIST_LOCK_CHANNELS.release).asyncEnd.publish({ service, key: 'a' })

    expect(await otel.points('distlock.acquire.duration')).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ count: 1, sum: 0 }) }),
    ])
    expect(await otel.points('distlock.hold.duration')).toEqual([])
  })

  it('counts lost leases and backend failures', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    const otel = instrument({ service: lock })

    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.failExtend = true
    await held.extend().catch(() => undefined)
    backend.failExtend = false
    backend.stolen = true
    await held.extend()

    expect(await otel.points('distlock.lease.lost')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.reason': 'taken', 'distlock.renewal': false }, value: 1 }),
    ])
    expect(await otel.points('distlock.backend.errors')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.operation': 'extend' }, value: 1 }),
    ])
  })

  it('counts a release that finds the key taken as a lost lease', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    const otel = instrument({ service: lock })

    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.stolen = true
    await held.release()

    expect(await otel.points('distlock.lease.lost')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.reason': 'taken', 'distlock.renewal': false }, value: 1 }),
    ])
    expect(await otel.points('distlock.hold.duration')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.lapsed': true } }),
    ])
    const release = otel.spans().find(span => span.name === 'distlock.release')!
    expect(release.status.code).toBe(SpanStatusCode.ERROR)
  })

  it('counts and marks as failed the failed release of a lock already lost', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    const otel = instrument({ service: lock })

    const held = await lock.acquire('a', { ttl: 1 * Minute, renew: false })
    backend.stolen = true
    await held.extend()
    backend.failRelease = true
    expect(await held.release()).toBe(false)

    expect(await otel.points('distlock.backend.errors')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.operation': 'release' }, value: 1 }),
    ])
    const release = otel.spans().find(span => span.name === 'distlock.release')!
    expect(release.status.code).toBe(SpanStatusCode.ERROR)
    expect(release.events.map(event => event.name)).toEqual(['exception'])
  })

  it('counts a lease that ran out as lapsed', async () => {
    const lock = await newLock()
    const otel = instrument({ service: lock })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    await lock.acquire('a', { ttl: 20 * Millisecond, renew: false })
    await vi.advanceTimersByTimeAsync(20)
    vi.useRealTimers()

    expect(await otel.points('distlock.lease.lost')).toEqual([
      expect.objectContaining({ attributes: { 'distlock.reason': 'lapsed', 'distlock.renewal': false }, value: 1 }),
    ])
  })

  it("records a follower's attempt with the mode lead, and does not count it as contended", async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    const leader = await newLock(backend, clock)
    const follower = await newLock(backend, clock)
    leader.lead('reports')
    await clock.advance(0)
    const otel = instrument({ service: follower })

    follower.lead('reports')
    await clock.advance(0)

    expect((await otel.points('distlock.acquire.duration')).map(point => point.attributes)).toEqual([
      { 'distlock.outcome': 'held', 'distlock.mode': 'lead' },
    ])
    expect(
      otel
        .spans()
        .filter(span => span.name === 'distlock.acquire')
        .map(span => span.attributes['distlock.mode']),
    ).toEqual(['lead'])
    expect(await otel.points('distlock.contended')).toEqual([])
  })

  it('reads 0 in distlock.leading while a replica follows, 1 while it leads and 0 after it stepped down', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    const leader = await newLock(backend, clock)
    const follower = await newLock(backend, clock)
    const otel = instrument({ service: follower, keyLabel: key => key.split(':')[0] })
    const reading = (value: number) => [
      expect.objectContaining({ attributes: { 'distlock.key.label': 'reports' }, value }),
    ]

    const leading = leader.lead('reports:hourly')
    await clock.advance(0)
    const following = follower.lead('reports:hourly')
    await clock.advance(0)
    expect(await otel.points('distlock.leading')).toEqual(reading(0))

    await leading.stop()
    await clock.advance(10 * Second)
    expect(await otel.points('distlock.leading')).toEqual(reading(1))
    expect((await otel.points('distlock.acquire.duration')).map(point => point.attributes)).toContainEqual({
      'distlock.outcome': 'acquired',
      'distlock.mode': 'lead',
      'distlock.key.label': 'reports',
    })

    await following.stop()
    expect(await otel.points('distlock.leading')).toEqual(reading(0))
  })

  it('reads 0 in distlock.leading for an election no attempt could win', async () => {
    const clock = new ManualClock(0)
    const backend = new FaultyBackend()
    backend.failAcquire = true
    const lock = await newLock(backend, clock)
    const otel = instrument({ service: lock })

    lock.lead('reports')
    await clock.advance(0)

    expect(await otel.points('distlock.leading')).toEqual([expect.objectContaining({ attributes: {}, value: 0 })])
  })

  it('reads 0 in distlock.leading after a lost lease, and 1 once the replica leads again', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    const extend = vi.spyOn(backend, 'extend').mockRejectedValue(new Error('backend down'))
    const lock = await newLock(backend, clock)
    const otel = instrument({ service: lock })
    const values = async () => (await otel.points('distlock.leading')).map(point => point.value)

    lock.lead('reports', { ttl: 45 * Second })
    await clock.advance(0)
    expect(await values()).toEqual([1])
    await clock.advance(45 * Second)
    expect(await values()).toEqual([0])

    extend.mockRestore()
    await clock.advance(15 * Second)
    expect(await values()).toEqual([1])
  })

  it('has no reading of distlock.leading for a key that has no election', async () => {
    const lock = await newLock()
    const otel = instrument({ service: lock })

    await lock.tryAcquire('orders')
    await lock.withLock('stock', () => undefined)
    await lock.once('jobs', () => undefined)

    expect(await otel.points('distlock.acquire.duration')).toHaveLength(3)
    expect(await otel.points('distlock.leading')).toEqual([])
  })

  it('counts each election the process leads in distlock.leading', async () => {
    const clock = new ManualClock(0)
    const lock = await newLock(new MemoryLockBackend({ clock }), clock)
    const otel = instrument({ service: lock })
    const values = async () => (await otel.points('distlock.leading')).map(point => point.value)

    const election = lock.lead('reports')
    lock.lead('stock')
    await clock.advance(0)
    expect(await values()).toEqual([2])

    await election.stop()
    expect(await values()).toEqual([1])
  })
})

describe('instrumentDistLock scope', () => {
  it('instruments only the given lock service', async () => {
    const first = await newLock()
    const second = await newLock()
    const otel = instrument({ service: first })

    await first.tryAcquire('first')
    await second.tryAcquire('second')

    expect(otel.spans().map(span => span.attributes['distlock.key'])).toEqual(['first'])
  })

  it('records no spans with tracing off, and no metrics with metrics off', async () => {
    const lock = await newLock()
    const spansOnly = instrument({ metrics: false })
    const metricsOnly = instrument({ tracing: false })

    await lock.withLock('a', () => 'done')

    expect(spansOnly.spans().map(span => span.name)).toContain('distlock.withLock')
    expect(await spansOnly.allAttributes()).toEqual([])
    expect(metricsOnly.spans()).toEqual([])
    expect(await metricsOnly.points('distlock.hold.duration')).toHaveLength(1)
  })

  it('records nothing once stopped', async () => {
    const lock = await newLock()
    const otel = instrument()

    otel.stop()
    await lock.withLock('a', () => 'done')

    expect(otel.spans()).toEqual([])
    expect(await otel.allAttributes()).toEqual([])
  })

  // A broken instrumentation must not take the lock, or the process, down with it.
  it('reports a failing handler to diag and keeps the lock working', async () => {
    const errors: unknown[][] = []
    const logger = { error: (...args: unknown[]) => errors.push(args) } as unknown as DiagLogger
    diag.setLogger(logger, DiagLogLevel.ERROR)
    cleanups.push(() => diag.disable())

    instrument({
      keyLabel: () => {
        throw new Error('label broke')
      },
    })
    const lock = await newLock()

    await expect(lock.withLock('a', () => 'done')).resolves.toBe('done')
    expect(await lock.tryAcquire('a')).toBeDefined()
    expect(errors.length).toBeGreaterThan(0)
    expect(String(errors[0]![0])).toContain('Cannot record distlock telemetry')
  })
})
