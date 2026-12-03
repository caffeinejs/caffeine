import { reflect, type Annotation, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import {
  context,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type SpanKind,
  type Tracer,
} from '@opentelemetry/api'

import { errorType, SCOPE, type Telemetry } from '../telemetry.js'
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

/** What `@Traced` takes; `A` is the decorated method's parameters. */
export interface TracedOptions<A extends unknown[] = unknown[]> {
  /** The span's name. Defaults to `ClassName.methodName`. */
  readonly name?: string
  /** Defaults to `SpanKind.INTERNAL`. */
  readonly kind?: SpanKind
  /** Set as the span starts, so a sampler sees them: fixed, or computed from the call's arguments. */
  readonly attributes?: Attributes | ((...args: A) => Attributes)
}

interface TracedFactory {
  // Written on a method: the callback takes its parameters from it.
  <This, A extends unknown[], R>(options?: NoInfer<TracedOptions<A>>): TelemetryDecorator<This, A, R>
  // Kept in a constant: the parameters come from the callback, or from the type of the options.
  <A extends unknown[]>(options: TracedOptions<A>): ReusableTelemetryDecorator<A>
}

/**
 * Runs the method in a span that is a child of the span active when it is called, named `name` or
 * `ClassName.methodName`, or the method's name alone when the class has none that can be read. What the method throws,
 * or rejects with, is recorded on the span as an exception with status `ERROR`, and reaches the caller unchanged.
 *
 * What the method returns reaches the caller as follows:
 * - a value ends the span;
 * - a `Promise` ends it when it settles;
 * - a `Promise` subclass, or a promise of another realm such as a `node:vm` context, is returned as it is, its own
 *   methods included, and ends the span when it settles. Observing it calls its `then`, which starts a subclass that is
 *   lazy, and counts as handling its rejection;
 * - any other thenable is returned untouched and never subscribed to, so lazy work does not start: its span covers the
 *   call alone.
 *
 * The span carries `code.function.name`, as `ClassName.methodName`, or the method's name alone when the class has none
 * that can be read, and on a failure `error.type`, the error's name. Both are its own: an attribute of either name in
 * the options is dropped.
 *
 * `attributes` is called before the method runs, with the arguments of the call, and for a span that is then not
 * sampled too. When it throws, the span starts without what it would have added.
 *
 * A decorator kept in a constant goes on any number of methods, each with its own `code.function.name`. A callback
 * names its parameters there, and the decorator goes on methods whose arguments it can take.
 *
 * An override without `@Traced` is traced with the options of the method it overrides. It needs a `@Traced` of its own
 * when it accepts arguments the inherited `attributes` callback cannot take.
 *
 * A failure to record the span goes to the OpenTelemetry diagnostics logger and never reaches the caller.
 *
 * It reaches methods of classes the container builds, with the `O11y` feature installed.
 *
 * @throws ErrInvalidDecorator when the class is defined, on a static or a private method, on an empty name, and on a
 * method that already carries `@Traced`.
 *
 * @example
 * ```ts
 * @Traced({ name: 'orders.place', kind: SpanKind.CLIENT, attributes: order => ({ 'shop.order.channel': order.channel }) })
 * async place(order: Order): Promise<void> {}
 * ```
 */
export const Traced: TracedFactory & Annotation<TracedOptions<[never, ...never[]]>, 'method'> = ((
  options: TracedOptions = {},
) =>
  (_target: unknown, context: ClassMethodDecoratorContext) => {
    requireWoven('Traced', 'trace', context)

    if (options.name === '') {
      throw refusal(
        'trace',
        context.name,
        'its span name is empty',
        "Pass a name that is not empty, such as @Traced({ name: 'orders.place' })",
      )
    }
    if (reflect.get(context, Traced, context.name) !== undefined) {
      throw refusal('trace', context.name, 'it already carries @Traced', 'Keep one @Traced on the method')
    }

    reflect.annotate(context, Traced, options)
  }) as TracedFactory

// What the span records for a thrown value; one that cannot be printed, such as `Object.create(null)`, is named only.
function asError(err: unknown): Error {
  if (err instanceof Error) {
    return err
  }
  try {
    return new Error(String(err))
  } catch {
    return new Error('A value that is not an Error was thrown')
  }
}

function end(span: Span, jp: JoinPoint): void {
  safely('Traced', 'end', jp, () => span.end())
}

function fail(span: Span, jp: JoinPoint, err: unknown): void {
  safely('Traced', 'setAttribute', jp, () => span.setAttribute('error.type', errorType(err)))
  safely('Traced', 'recordException', jp, () => span.recordException(asError(err)))
  safely('Traced', 'setStatus', jp, () => span.setStatus({ code: SpanStatusCode.ERROR }))
  end(span, jp)
}

/** One annotated method of one class. */
interface Tracing {
  readonly options: TracedOptions
  /** `ClassName.methodName`, or the method alone when the class has no name that can be read. */
  readonly method: string
}

/** The aspect behind `@Traced`: one span around each call of an annotated method. */
export class TracedAspect implements MethodAspect {
  readonly #telemetry: Telemetry
  #tracer: Tracer | undefined

  constructor(telemetry: Telemetry) {
    this.#telemetry = telemetry
  }

  around(jp: JoinPoint): unknown {
    let parent: Context
    let span: Span
    try {
      const tracer = (this.#tracer ??= this.#telemetry.tracer(SCOPE))
      const { options, method } = this.#tracingOf(jp)
      const attributes = attributesOf('Traced', jp, options, method)
      parent = context.active()
      span = tracer.startSpan(options.name ?? method, { kind: options.kind, attributes }, parent)
    } catch (err) {
      report('Traced', 'start', jp, err)
      return jp.proceed()
    }

    // Where a throw came from: the context manager before it ran the method, the method, or the manager after it.
    const call: { stage: 'before' | 'running' | 'after'; result: unknown } = { stage: 'before', result: undefined }
    try {
      context.with(trace.setSpan(parent, span), () => {
        call.stage = 'running'
        call.result = jp.proceed()
        call.stage = 'after'
      })
    } catch (err) {
      if (call.stage === 'running') {
        fail(span, jp, err)
        throw err
      }
      report('Traced', 'with', jp, err)
      // The method has not run yet: it runs without its span as the active one, and the span still covers it.
      if (call.stage === 'before') {
        try {
          call.result = jp.proceed()
        } catch (thrown) {
          fail(span, jp, thrown)
          throw thrown
        }
      }
    }
    return settle(
      'Traced',
      jp,
      call.result,
      () => end(span, jp),
      err => fail(span, jp, err),
    )
  }

  readonly #tracingOf = perMethod((jp): Tracing => ({
    // The pointcut matched this method by the same read, so it has a value. Its callback gets the method's own arguments.
    options: reflect.effective(jp.ctor, Traced, jp.methodName) as TracedOptions,
    method: methodOf(jp),
  }))
}
