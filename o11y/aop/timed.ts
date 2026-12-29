import { reflect, type Annotation, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'
import type { Attributes, Histogram } from '@opentelemetry/api'

import { ascendingBoundaries, DURATION_BUCKETS, errorType, instrument, type Telemetry } from '../telemetry.js'
import {
  attributesOf,
  INSTRUMENT_NAME,
  methodOf,
  perMethod,
  refusal,
  requireWoven,
  safely,
  settle,
  type ReusableTelemetryDecorator,
  type TelemetryDecorator,
} from './aop.js'

/** What `@Timed` takes; `A` is the decorated method's parameters. */
export interface TimedOptions<A extends unknown[] = unknown[]> {
  /**
   * The histogram's name, such as `shop.order.duration`. Methods that share one must give the same `description` and
   * `durationBuckets`.
   */
  readonly name: string
  readonly description?: string
  /**
   * Added to each measurement: fixed, or computed from the call's arguments. Leave out a value with no bound, such as a
   * user id: each distinct set of values is a series of its own.
   */
  readonly attributes?: Attributes | ((...args: A) => Attributes)
  /**
   * The histogram's bucket boundaries, in ascending order, such as `[10 * Millisecond, 1 * Second]`. Defaults to those
   * of the HTTP semantic conventions, 5 ms to 10 s.
   */
  readonly durationBuckets?: readonly Duration[]
}

interface TimedFactory {
  // Written on a method: the callback takes its parameters from it.
  <This, A extends unknown[], R>(options: NoInfer<TimedOptions<A>>): TelemetryDecorator<This, A, R>
  // Kept in a constant: the parameters come from the callback, or from the type of the options.
  <A extends unknown[]>(options: TimedOptions<A>): ReusableTelemetryDecorator<A>
}

/**
 * Records how long each call of the method takes, in seconds, in an OpenTelemetry histogram, a failed one included. It
 * reaches methods of classes the container builds, with the `O11y` feature installed.
 *
 * @throws ErrInvalidDecorator when the class is defined, on a static or a private method, an invalid `name` or
 *   `durationBuckets`, or a second `@Timed`.
 *
 * @example
 * ```ts
 * @Timed({ name: 'shop.order.duration', attributes: order => ({ 'shop.order.channel': order.channel }) })
 * async place(order: Order): Promise<void> {}
 * ```
 */
export const Timed: TimedFactory & Annotation<TimedOptions<[never, ...never[]]>, 'method'> = ((options: TimedOptions) =>
  (_target: unknown, context: ClassMethodDecoratorContext) => {
    requireWoven('Timed', 'time', context)

    const name: unknown = options?.name
    if (typeof name !== 'string' || !INSTRUMENT_NAME.test(name)) {
      throw refusal(
        'time',
        context.name,
        `"${String(name)}" is not a histogram name`,
        'Pass a name that starts with a letter and holds only letters, digits, "_", ".", "-" and "/", up to 255 characters, such as @Timed({ name: \'shop.order.duration\' })',
      )
    }
    const { durationBuckets } = options
    if (durationBuckets !== undefined && !ascendingBoundaries(durationBuckets)) {
      throw refusal(
        'time',
        context.name,
        `durationBuckets takes finite, non-negative boundaries in ascending order, got [${durationBuckets.map(boundary => formatDuration(boundary)).join(', ')}]`,
        'Pass finite, non-negative durations in ascending order, such as durationBuckets: [10 * Millisecond, 100 * Millisecond, 1 * Second]',
      )
    }
    if (reflect.get(context, Timed, context.name) !== undefined) {
      throw refusal('time', context.name, 'it already carries @Timed', 'Keep one @Timed on the method')
    }

    // Read now: the options may change after the check, and the histogram is made on the first call.
    const { description, attributes } = options
    reflect.annotate(context, Timed, {
      name,
      description,
      attributes: typeof attributes === 'function' ? attributes.bind(options) : attributes,
      durationBuckets: durationBuckets && [...durationBuckets],
    })
  }) as TimedFactory

/** One annotated method of one class. */
interface Timing {
  readonly options: TimedOptions
  /** `ClassName.methodName`, or the method alone when the class has no name that can be read. */
  readonly method: string
  /** The histogram, made on the first call. */
  readonly histogram: () => Histogram
}

/** The aspect behind `@Timed`: one measurement for each completed call of an annotated method. */
export class TimedAspect implements MethodAspect {
  readonly #telemetry: Telemetry

  constructor(telemetry: Telemetry) {
    this.#telemetry = telemetry
  }

  around(jp: JoinPoint): unknown {
    const start = performance.now()
    const complete = (failure?: { readonly error: unknown }): void => {
      // Read first: the time spent recording is not the method's.
      const elapsed = performance.now() - start
      safely('Timed', 'record', jp, () => this.#record(jp, elapsed, failure))
    }

    let result: unknown
    try {
      result = jp.proceed()
    } catch (error) {
      complete({ error })
      throw error
    }
    return settle(
      'Timed',
      jp,
      result,
      () => complete(),
      error => complete({ error }),
    )
  }

  #record(jp: JoinPoint, elapsed: Duration, failure: { readonly error: unknown } | undefined): void {
    const { options, method, histogram } = this.#timingOf(jp)
    const attributes = attributesOf('Timed', jp, options, method)
    if (failure !== undefined) {
      attributes['error.type'] = errorType(failure.error)
    }
    histogram().record(elapsed / Second, attributes)
  }

  readonly #timingOf = perMethod((jp): Timing => {
    // The pointcut matched this method by the same read, so it has a value. Its callback gets the method's own arguments.
    const options = reflect.effective(jp.ctor, Timed, jp.methodName) as TimedOptions
    const { name, description, durationBuckets = DURATION_BUCKETS } = options
    return {
      options,
      method: methodOf(jp),
      histogram: instrument(this.#telemetry, meter =>
        meter.createHistogram(name, {
          description,
          unit: 's',
          advice: { explicitBucketBoundaries: durationBuckets.map(boundary => boundary / Second) },
        }),
      ),
    }
  })
}
