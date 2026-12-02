import {
  context,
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
