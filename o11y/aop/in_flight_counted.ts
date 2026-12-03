import { reflect, type Annotation, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import { context, type Attributes, type UpDownCounter } from '@opentelemetry/api'

import { instrument, type Telemetry } from '../telemetry.js'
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

/** What `@InFlightCounted` takes; `A` is the decorated method's parameters. */
export interface InFlightCountedOptions<A extends unknown[] = unknown[]> {
  /**
   * The counter's name, such as `shop.active_orders`. Methods that share a name add to one counter, as long as they give
   * the same `unit` and `description`.
   */
  readonly name: string
  readonly description?: string
  /** What is counted, as OpenTelemetry writes it: `{order}`. Unset, the counter has no unit. */
  readonly unit?: string
  /**
   * Added to each measurement: fixed, or computed from the call's arguments. Each distinct set of values is a series of
   * its own, so a value with no bound, such as a user id, makes a series per user. Past the SDK's cardinality limit, a
   * call may be added to one series and taken away from another, which leaves both wrong.
   */
  readonly attributes?: Attributes | ((...args: A) => Attributes)
}

interface InFlightCountedFactory {
  // Written on a method: the callback takes its parameters from it.
  <This, A extends unknown[], R>(options: NoInfer<InFlightCountedOptions<A>>): TelemetryDecorator<This, A, R>
  // Kept in a constant: the parameters come from the callback, or from the type of the options.
  <A extends unknown[]>(options: InFlightCountedOptions<A>): ReusableTelemetryDecorator<A>
}

/**
 * Counts the calls of the method in flight, in an OpenTelemetry up-down counter: it adds 1 when the method is called, and
 * takes it away when the call returns or throws, or, for a promise, when it settles. The call's error reaches the caller
 * unchanged.
 *
 * Each measurement carries `code.function.name`, as `ClassName.methodName`, or the method's name alone when the class has
 * none that can be read. It is its own: an attribute of that name in the options is dropped, and so is `error.type`.
 *
 * `attributes` is called before the method runs, with the arguments of the call. The call ends under the attributes it
 * started with, whatever the method changes in them. When `attributes` throws, or holds a value `structuredClone` cannot
 * copy, such as a function, the call is counted without them. That failure, and any other failure to record, goes to the
 * OpenTelemetry diagnostics logger and never reaches the caller.
 *
 * What the method returns is observed as `@Traced` observes it:
 * - a `Promise` is in flight until it settles, and the caller gets a promise of the same outcome. One that never settles
 *   stays counted;
 * - a `Promise` subclass, or a promise of another realm, is in flight until it settles and returned as it is. Observing it
 *   subscribes to it, which starts a subclass that is lazy. One whose `then` throws is in flight until it does;
 * - any other thenable is returned as it is and never subscribed to: it is in flight until the method returns it. So is a
 *   generator or a stream, which is not counted while it produces.
 *
 * Beside a decorator of `@caffeinejs/resilience`, each attempt is counted, not each call: a call is not in flight while it
 * waits for a retry or in the queue of a bulkhead. An attempt a time limiter gave up on is in flight until the method
 * settles.
 *
 * An override without `@InFlightCounted` is counted with the options of the method it overrides. It needs an
 * `@InFlightCounted` of its own when it accepts arguments the inherited `attributes` callback cannot take.
 *
 * A decorator kept in a constant goes on any number of methods, each with its own `code.function.name`. A callback names
 * its parameters there, and the decorator goes on methods whose arguments it can take.
 *
 * It reaches methods of classes the container builds, with the `O11y` feature installed.
 *
 * @throws ErrInvalidDecorator when the class is defined, on a static or a private method, on a name OpenTelemetry does
 * not accept, and on a method that already carries `@InFlightCounted`.
 *
 * @example
 * ```ts
 * @InFlightCounted({ name: 'shop.active_orders', unit: '{order}', attributes: order => ({ 'shop.order.channel': order.channel }) })
 * async place(order: Order): Promise<void> {}
 * ```
 */
export const InFlightCounted: InFlightCountedFactory &
  Annotation<InFlightCountedOptions<[never, ...never[]]>, 'method'> = ((options: InFlightCountedOptions) =>
  (_target: unknown, context: ClassMethodDecoratorContext) => {
    const verb = 'count the in-flight calls of'
    requireWoven('InFlightCounted', verb, context)

    const name: unknown = options?.name
    if (typeof name !== 'string' || !INSTRUMENT_NAME.test(name)) {
      throw refusal(
        verb,
        context.name,
        `"${String(name)}" is not a counter name`,
        'Pass a name that starts with a letter and holds only letters, digits, "_", ".", "-" and "/", up to 255 characters, such as @InFlightCounted({ name: \'shop.active_orders\' })',
      )
    }
    if (reflect.get(context, InFlightCounted, context.name) !== undefined) {
      throw refusal(
        verb,
        context.name,
        'it already carries @InFlightCounted',
        'Keep one @InFlightCounted on the method',
      )
    }

    // Read now: the options may change after the check, and the counter is made on the first call.
    const { description, unit, attributes } = options
    reflect.annotate(context, InFlightCounted, {
      name,
      description,
      unit,
      attributes: typeof attributes === 'function' ? attributes.bind(options) : attributes,
    })
  }) as InFlightCountedFactory

/** One annotated method of one class. */
interface InFlightCounting {
  readonly options: InFlightCountedOptions
  /** `ClassName.methodName`, or the method alone when the class has no name that can be read. */
  readonly method: string
  /** The counter, made on the first call. */
  readonly counter: () => UpDownCounter
}

/** The aspect behind `@InFlightCounted`: adds each call of an annotated method, and takes it away when it completes. */
export class InFlightCountedAspect implements MethodAspect {
  readonly #telemetry: Telemetry

  constructor(telemetry: Telemetry) {
    this.#telemetry = telemetry
  }

  around(jp: JoinPoint): unknown {
    const leave = this.#enter(jp)

    let result: unknown
    try {
      result = jp.proceed()
    } catch (err) {
      leave()
      throw err
    }
    return settle('InFlightCounted', jp, result, leave, leave)
  }

  // Adds the call, and returns what takes it away: nothing, for a call that could not be added.
  #enter(jp: JoinPoint): () => void {
    let leave = (): void => undefined
    safely('InFlightCounted', 'add', jp, () => {
      const { options, method, counter } = this.#countingOf(jp)
      let attributes: Attributes = { 'code.function.name': method }
      // A copy: the SDK finds a series by the content of its attributes, which the method may change.
      safely('InFlightCounted', 'attributes', jp, () => {
        attributes = structuredClone(attributesOf('InFlightCounted', jp, options, method))
      })
      // Kept for the call: a meter provider registered meanwhile makes another, which never added it.
      const entered = counter()
      // Kept too: a View may take attributes from it.
      const active = context.active()
      entered.add(1, attributes, active)
      leave = () => safely('InFlightCounted', 'add', jp, () => entered.add(-1, attributes, active))
    })
    return leave
  }

  readonly #countingOf = perMethod((jp): InFlightCounting => {
    // The pointcut matched this method by the same read, so it has a value. Its callback gets the method's own arguments.
    const options = reflect.effective(jp.ctor, InFlightCounted, jp.methodName) as InFlightCountedOptions
    const { name, description, unit } = options
    return {
      options,
      method: methodOf(jp),
      counter: instrument(this.#telemetry, meter => meter.createUpDownCounter(name, { description, unit })),
    }
  })
}
