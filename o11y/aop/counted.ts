import { reflect, type Annotation, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import type { Attributes, Counter } from '@opentelemetry/api'

import { errorType, instrument, type Telemetry } from '../telemetry.js'
import {
  attributesOf,
  INSTRUMENT_NAME,
  methodOf,
  perMethod,
  refusal,
  report,
  requireWoven,
  safely,
  settle,
  type ReusableTelemetryDecorator,
  type TelemetryDecorator,
} from './aop.js'

/** What `@Counted` takes; `A` is the decorated method's parameters. */
export interface CountedOptions<A extends unknown[] = unknown[]> {
  /** The counter's name, such as `shop.orders`. Methods that share one must give the same `unit` and `description`. */
  readonly name: string
  readonly description?: string
  /** What is counted, as OpenTelemetry writes it: `{order}`. Unset, the counter has no unit. */
  readonly unit?: string
  /** Counts only the calls that throw or reject. Defaults to `false`. */
  readonly errorsOnly?: boolean
  /**
   * Added to each measurement: fixed, or computed from the call's arguments. Leave out a value with no bound, such as a
   * user id: each distinct set of values is a series of its own.
   */
  readonly attributes?: Attributes | ((...args: A) => Attributes)
  /** How much one call adds, computed from its arguments: a finite number of 0 or more. Defaults to 1. */
  readonly value?: (...args: A) => number
}

interface CountedFactory {
  // Written on a method: the callbacks take their parameters from it.
  <This, A extends unknown[], R>(options: NoInfer<CountedOptions<A>>): TelemetryDecorator<This, A, R>
  // Kept in a constant: the parameters come from each callback, or from the type of the options.
  <A extends unknown[], V extends unknown[]>(
    options: Omit<CountedOptions, 'attributes' | 'value'> &
      Pick<CountedOptions<A>, 'attributes'> &
      Pick<CountedOptions<V>, 'value'>,
  ): ReusableTelemetryDecorator<A, V>
}

/**
 * Counts calls of the method in an OpenTelemetry counter. It reaches methods of classes the container builds, with the
 * `O11y` feature installed.
 *
 * @throws ErrInvalidDecorator when the class is defined, on a static or a private method, an invalid `name` or a second
 *   `@Counted`.
 *
 * @example
 * ```ts
 * @Counted({ name: 'shop.orders', unit: '{order}', attributes: order => ({ 'shop.order.channel': order.channel }) })
 * async place(order: Order): Promise<void> {}
 * ```
 */
export const Counted: CountedFactory & Annotation<CountedOptions<[never, ...never[]]>, 'method'> = ((
  options: CountedOptions,
) =>
  (_target: unknown, context: ClassMethodDecoratorContext) => {
    requireWoven('Counted', 'count', context)

    const name: unknown = options?.name
    if (typeof name !== 'string' || !INSTRUMENT_NAME.test(name)) {
      throw refusal(
        'count',
        context.name,
        `"${String(name)}" is not a counter name`,
        'Pass a name that starts with a letter and holds only letters, digits, "_", ".", "-" and "/", up to 255 characters, such as @Counted({ name: \'shop.orders\' })',
      )
    }
    if (reflect.get(context, Counted, context.name) !== undefined) {
      throw refusal('count', context.name, 'it already carries @Counted', 'Keep one @Counted on the method')
    }

    reflect.annotate(context, Counted, options)
  }) as CountedFactory

/** One annotated method of one class. */
interface Counting {
  readonly options: CountedOptions
  /** `ClassName.methodName`, or the method alone when the class has no name that can be read. */
  readonly method: string
  /** The counter, made on the first call. */
  readonly counter: () => Counter
}

/** The aspect behind `@Counted`. */
export class CountedAspect implements MethodAspect {
  readonly #telemetry: Telemetry

  constructor(telemetry: Telemetry) {
    this.#telemetry = telemetry
  }

  around(jp: JoinPoint): unknown {
    const complete = (failure?: { readonly error: unknown }): void => {
      safely('Counted', 'add', jp, () => {
        const counting = this.#countingOf(jp)
        if (failure !== undefined || counting.options.errorsOnly !== true) {
          this.#add(counting, jp, failure)
        }
      })
    }

    let result: unknown
    try {
      result = jp.proceed()
    } catch (error) {
      complete({ error })
      throw error
    }
    return settle(
      'Counted',
      jp,
      result,
      () => complete(),
      error => complete({ error }),
    )
  }

  #add(counting: Counting, jp: JoinPoint, failure: { readonly error: unknown } | undefined): void {
    const { options, method } = counting
    const args = jp.args
    let value = 1
    if (options.value !== undefined) {
      try {
        value = options.value(...args)
      } catch (err) {
        report('Counted', 'value', jp, err)
        return
      }
    }
    // The SDK drops a negative number only: a `NaN` would stay in the sum.
    if (!(Number.isFinite(value) && value >= 0)) {
      report('Counted', 'value', jp, value, ': it is not a finite number of 0 or more')
      return
    }

    const attributes = attributesOf('Counted', jp, options, method)
    if (failure !== undefined) {
      attributes['error.type'] = errorType(failure.error)
    }

    counting.counter().add(value, attributes)
  }

  readonly #countingOf = perMethod((jp): Counting => {
    // The pointcut matched this method by the same read, so it has a value. Its callbacks get the method's own arguments.
    const options = reflect.effective(jp.ctor, Counted, jp.methodName) as CountedOptions
    const { name, description, unit } = options
    return {
      options,
      method: methodOf(jp),
      counter: instrument(this.#telemetry, meter => meter.createCounter(name, { description, unit })),
    }
  })
}
