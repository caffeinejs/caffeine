import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { metrics, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { telemetryHarness, type TelemetryHarness } from './otel.testkit.js'
import { ascendingBoundaries, errorType, instrument, Telemetry } from './telemetry.js'

describe('Telemetry', () => {
  let h: TelemetryHarness

  beforeEach(() => {
    h = telemetryHarness()
  })

  afterEach(() => h.close())

  it('takes tracers from the provider it was given', async () => {
    new Telemetry(h.tracerProvider).tracer('t').startSpan('given').end()

    const spans = await h.spans(1)

    expect(spans.map(span => span.name)).toEqual(['given'])
  })

  it('takes meters from the provider it was given', async () => {
    new Telemetry(undefined, h.meterProvider).meter('t').createCounter('orders').add(1)

    const points = await h.points('orders')

    expect(points.map(point => point.value)).toEqual([1])
  })

  it('reads the global provider on each call, so one registered later is used', async () => {
    const telemetry = new Telemetry()
    trace.setGlobalTracerProvider(h.tracerProvider)

    telemetry.tracer('t').startSpan('late').end()

    expect((await h.spans(1)).map(span => span.name)).toEqual(['late'])
  })

  it("traceID() is the active span's trace id", () => {
    h.register(new AsyncLocalStorageContextManager().enable())
    const telemetry = new Telemetry(h.tracerProvider)

    const [seen, expected] = telemetry.tracer('t').startActiveSpan('s', span => {
      span.end()
      return [telemetry.traceID(), span.spanContext().traceId]
    })

    expect(seen).toBe(expected)
  })

  it('traceID() is undefined with no active span', () => {
    expect(new Telemetry(h.tracerProvider).traceID()).toBe(undefined)
  })
})

describe('instrument', () => {
  let h: TelemetryHarness

  beforeEach(() => {
    h = telemetryHarness()
  })

  afterEach(() => h.close())

  // The metrics API has no proxy: an instrument kept from before would never record.
  it('keeps an instrument once a meter provider is registered, and not before', async () => {
    const orders = instrument(new Telemetry(), meter => meter.createCounter('orders'))
    orders().add(1)
    metrics.setGlobalMeterProvider(h.meterProvider)

    const kept = orders()
    kept.add(1)

    expect(orders()).toBe(kept)
    expect((await h.points('orders')).map(point => point.value)).toEqual([1])
  })
})

describe('errorType', () => {
  it("is the error's name", () => {
    expect(errorType(new TypeError('boom'))).toBe('TypeError')
  })

  it('is _OTHER for a thrown string', () => {
    expect(errorType('boom')).toBe('_OTHER')
  })

  it('is _OTHER when reading the name throws', () => {
    const err = {
      get name(): string {
        throw new Error('no name')
      },
    }

    expect(errorType(err)).toBe('_OTHER')
  })
})

describe('ascendingBoundaries', () => {
  it.each<{ given: Duration[] }>([{ given: [] }, { given: [0] }, { given: [10 * Millisecond, 1 * Second] }])(
    'accepts $given',
    ({ given }) => {
      expect(ascendingBoundaries(given)).toBe(true)
    },
  )

  it.each<{ given: Duration[] }>([
    { given: [1 * Second, 10 * Millisecond] },
    { given: [1 * Second, 1 * Second] },
    { given: [-1] },
    { given: [Number.NaN] },
    { given: [Number.POSITIVE_INFINITY] },
  ])('refuses $given', ({ given }) => {
    expect(ascendingBoundaries(given)).toBe(false)
  })
})
