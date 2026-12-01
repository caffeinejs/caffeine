import { trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { telemetryHarness, type TelemetryHarness } from './otel.testkit.js'
import { Telemetry } from './telemetry.js'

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
