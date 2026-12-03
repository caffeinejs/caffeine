import { reflect, type Annotation, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import type { Attributes, Counter } from '@opentelemetry/api'

import { errorType, instrument, type Telemetry } from '../telemetry.js'
import {
  attributesOf,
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
  /**
   * The counter's name, such as `shop.orders`. Methods that share a name add to one counter, as long as they give the
   * same `unit` and `description`.
   */
  readonly name: string
  readonly description?: string
  /** What is counted, as OpenTelemetry writes it: `{order}`. Unset, the counter has no unit. */
  readonly unit?: string
  /** Counts only the calls that throw or reject. Defaults to `false`. */
  readonly errorsOnly?: boolean
  /**
   * Added to each measurement: fixed, or computed from the call's arguments. Each distinct set of values is a series of
   * its own, so a value with no bound, such as a user id, makes a series per user.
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

// The instrument name syntax of the OpenTelemetry specification, which the SDK only warns about.
const NAME = /^[a-z][a-z0-9_.\-/]{0,254}$/i

/**
 * Adds to an OpenTelemetry counter each time a call of the method completes: when it returns or throws, or, for a
 * promise, when it settles. A call that throws or rejects is counted too, and its error reaches the caller unchanged.
 *
 * Each measurement carries `code.function.name`, as `ClassName.methodName`, or the method's name alone when the class has
 * none that can be read, and on a failure `error.type`, the error's name. Both are its own: an attribute of either name
 * in the options is dropped.
 *
 * `attributes` and `value` are called when the call completes, with its arguments as the method left them, and only for
 * a call that is counted. When `attributes` throws, the call is counted without what it would have added; when `value`
 * throws or gives a negative or non-finite number, nothing is added. Either failure, and any other failure to record,
 * goes to the OpenTelemetry diagnostics logger and never reaches the caller.
 *
 * What the method returns is observed as `@Traced` observes it: a `Promise` subclass is returned as it is, and
 * subscribed to, which starts one that is lazy; any other thenable is never subscribed to, and counts as a success when
 * the method returns it.
 *
 * Beside a decorator of `@caffeinejs/resilience`, each attempt is counted, not each call: a retried call adds once per
 * attempt, one a circuit breaker refuses adds nothing, and one a fallback recovers counts as a failure.
 *
 * A decorator kept in a constant goes on any number of methods, each with its own `code.function.name`. A callback names
 * its parameters there, and the decorator goes on methods whose arguments every callback can take.
 *
 * It reaches methods of classes the container builds, with the `O11y` feature installed.
 *
 * @throws ErrInvalidDecorator when the class is defined, on a static or a private method, on a name OpenTelemetry does
 * not accept, and on a method that already carries `@Counted`.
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
    if (typeof name !== 'string' || !NAME.test(name)) {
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

/** The aspect behind `@Counted`: one measurement for each completed call of an annotated method. */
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
