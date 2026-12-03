import {
  context,
  createNoopMeter,
  isSpanContextValid,
  metrics,
  trace,
  type Meter,
  type MeterProvider,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api'

/** The instrumentation scope of everything this package records. */
export const SCOPE = '@caffeinejs/o11y'

/** The trace id of the span active in the current continuation; `undefined` with no span, or one with no valid id. */
export function activeTraceID(): string | undefined {
  const sc = trace.getSpanContext(context.active())

  return sc !== undefined && isSpanContextValid(sc) ? sc.traceId : undefined
}

/** The `error.type` of a failure: the error's name, or `_OTHER` when it has none that can be read. */
export function errorType(err: unknown): string {
  try {
    const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined
    return typeof name === 'string' && name !== '' ? name : '_OTHER'
  } catch {
    return '_OTHER'
  }
}

/**
 * What an application injects to record telemetry: tracers and meters from the providers the `O11y` feature was given,
 * or, for one it was not given, from the provider registered with the OpenTelemetry API when the call is made.
 */
export class Telemetry {
  readonly #tracerProvider: TracerProvider | undefined
  readonly #meterProvider: MeterProvider | undefined

  constructor(tracerProvider?: TracerProvider, meterProvider?: MeterProvider) {
    this.#tracerProvider = tracerProvider
    this.#meterProvider = meterProvider
  }

  tracer(name: string): Tracer {
    return (this.#tracerProvider ?? trace.getTracerProvider()).getTracer(name)
  }

  meter(name: string): Meter {
    return (this.#meterProvider ?? metrics.getMeterProvider()).getMeter(name)
  }

  /** The trace id of the span active in the current continuation, `undefined` when there is none. */
  traceID(): string | undefined {
    return activeTraceID()
  }
}

/**
 * An instrument of this package's scope, made on the first call and kept. One made while no meter provider is registered
 * is not kept, so a provider registered later is reached.
 */
export function instrument<T>(telemetry: Telemetry, create: (meter: Meter) => T): () => T {
  let kept: T | undefined
  return () => {
    if (kept !== undefined) {
      return kept
    }
    const meter = telemetry.meter(SCOPE)
    const made = create(meter)
    if (meter !== createNoopMeter()) {
      kept = made
    }
    return made
  }
}
