import { types } from 'node:util'

import {
  $aop,
  ErrInvalidDecorator,
  reflect,
  type Annotation,
  type ContainerBindingOps,
  type JoinPoint,
  type MethodAspect,
  type Pointcut,
} from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'
import { context, diag, SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api'

import { Telemetry } from '../telemetry.js'

/** What `@Traced` stores. */
interface TracedAnnotation {
  readonly name: string | undefined
}

type Method<This, A extends unknown[], R> = (this: This, ...args: A) => R
type TracedDecorator = <This, A extends unknown[], R>(
  target: Method<This, A, R>,
  context: ClassMethodDecoratorContext<This, Method<This, A, R>>,
) => void

/**
 * Runs the method in a span that is a child of the span active when it is called, named `name` or
 * `ClassName.methodName`. What the method throws, or rejects with, is recorded on the span as an exception with status
 * `ERROR`, and reaches the caller unchanged.
 *
 * What the method returns reaches the caller as follows:
 * - a value ends the span;
 * - a `Promise` ends it when it settles;
 * - a `Promise` subclass, or a promise of another realm such as a `node:vm` context, is returned as it is, its own
 *   methods included, and ends the span when it settles. Observing it counts as handling its rejection;
 * - any other thenable is returned untouched and never subscribed to, so lazy work does not start: its span covers the
 *   call alone.
 *
 * A failure to record the span goes to the OpenTelemetry diagnostics logger and never reaches the caller.
 *
 * It reaches methods of classes the container builds, with the `O11y` feature installed.
 *
 * @throws ErrInvalidDecorator when the class is defined, on a static or a private method: neither is ever woven.
 */
export const Traced: ((name?: string) => TracedDecorator) & Annotation<TracedAnnotation, 'method'> =
  name => (_target, context) => {
    if (context.static || context.private) {
      const kind = context.static ? 'static' : 'private'
      throw new ErrInvalidDecorator(
        errMessage(`Cannot trace "${String(context.name)}": @Traced is on a ${kind} method, which is never woven`)
          .solutions('Move @Traced to a public instance method')
          .reference('@caffeinejs/di', ErrInvalidDecorator)
          .build(),
      )
    }

    reflect.annotate(context as ClassMethodDecoratorContext, Traced, { name })
  }

const tracedPointcut: Pointcut = $aop.annotatedWith(Traced)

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

// A failure to record never reaches the caller: it goes to the OpenTelemetry diagnostics logger.
function safely(point: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    diag.error(`Cannot record @Traced telemetry on "${point}"`, err)
  }
}

function end(span: Span): void {
  safely('end', () => span.end())
}

function fail(span: Span, err: unknown): void {
  safely('recordException', () => span.recordException(asError(err)))
  safely('setStatus', () => span.setStatus({ code: SpanStatusCode.ERROR }))
  end(span)
}

// The method's result, observed: a plain promise chained, a subclass beside it, anything else as it is.
function settle(span: Span, result: unknown): unknown {
  // A promise of this realm or of another, such as a `node:vm` context's, told by its internal slot: no getter of the
  // result runs, and a thenable that only calls itself a promise is not one.
  if (!types.isPromise(result)) {
    end(span)
    return result
  }

  if (Object.getPrototypeOf(result) === Promise.prototype) {
    // Through the intrinsic `then`, so a `then` the promise carries itself is never read. Should observing still throw,
    // the span ends and the method's own result reaches the caller.
    let chained: unknown = result
    let chainedOK = false
    safely('then', () => {
      chained = Promise.prototype.then.call(
        result,
        value => {
          end(span)
          return value
        },
        (err: unknown) => {
          fail(span, err)
          throw err
        },
      )
      chainedOK = true
    })
    if (!chainedOK) {
      end(span)
    }
    return chained
  }

  let observed = false
  safely('then', () => {
    void (result as Promise<unknown>).then(
      () => end(span),
      (err: unknown) => fail(span, err),
    )
    observed = true
  })
  if (!observed) {
    end(span)
  }
  return result
}

/** The aspect behind `@Traced`: one span around each call of an annotated method. */
export class TracedAspect implements MethodAspect {
  readonly #telemetry: Telemetry
  readonly #names = new WeakMap<object, Map<string | symbol, string>>()
  #tracer: Tracer | undefined

  constructor(telemetry: Telemetry) {
    this.#telemetry = telemetry
  }

  around(jp: JoinPoint): unknown {
    let span: Span
    try {
      const tracer = (this.#tracer ??= this.#telemetry.tracer('@caffeinejs/o11y'))
      span = tracer.startSpan(this.#nameOf(jp))
    } catch (err) {
      diag.error('Cannot record @Traced telemetry on "start"', err)
      return jp.proceed()
    }

    // Where a throw came from: the context manager before it ran the method, the method, or the manager after it.
    const call: { entered: boolean; returned: boolean; result: unknown } = {
      entered: false,
      returned: false,
      result: undefined,
    }
    try {
      context.with(trace.setSpan(context.active(), span), () => {
        call.entered = true
        call.result = jp.proceed()
        call.returned = true
      })
    } catch (err) {
      if (call.entered && !call.returned) {
        fail(span, err)
        throw err
      }
      diag.error('Cannot record @Traced telemetry on "with"', err)
      if (!call.entered) {
        end(span)
        return jp.proceed()
      }
    }
    return settle(span, call.result)
  }

  #nameOf(jp: JoinPoint): string {
    let byMember = this.#names.get(jp.ctor)
    if (byMember === undefined) {
      byMember = new Map()
      this.#names.set(jp.ctor, byMember)
    }

    let name = byMember.get(jp.methodName)
    if (name === undefined) {
      name = reflect.effective(jp.ctor, Traced, jp.methodName)?.name ?? `${jp.ctor.name}.${String(jp.methodName)}`
      byMember.set(jp.methodName, name)
    }

    return name
  }
}

/** Registers the aspect behind `@Traced`. Called by the `O11y` feature while it configures. */
export function registerTracedAspect(container: ContainerBindingOps): void {
  container.aspect(TracedAspect, s => s.toClass(TracedAspect, [Telemetry]).pointcuts(tracedPointcut))
}
