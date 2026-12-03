import { types } from 'node:util'

import { ErrInvalidDecorator, type JoinPoint } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'
import { diag, type Attributes } from '@opentelemetry/api'

type Method<This, A extends unknown[], R> = (this: This, ...args: A) => R

// What a method's arguments must start with for a callback taking `A` to be called with them. Each list of a union is
// taken as it is: one list and anything after it would let in what another refuses.
type StartingWith<A extends unknown[], All = A> = number extends A['length']
  ? A
  : A extends unknown
    ? [All] extends [A]
      ? [...A, ...unknown[]]
      : A
    : never

// `true` when both are the same type, and not only assignable to each other.
type Same<X, Y> = (<Z>() => Z extends X ? 1 : 2) extends <Z>() => Z extends Y ? 1 : 2 ? true : false

/**
 * What `Traced(...)`, `Counted(...)`, `InFlightCounted(...)` or `Timed(...)` kept in a constant is: it goes on any method
 * whose arguments callbacks taking `A` and `V` can both be called with.
 */
export type ReusableTelemetryDecorator<A extends unknown[], V extends unknown[] = A> = {
  <This, P extends unknown[], R>(
    target: Method<This, P, R>,
    context: [(...args: A) => void, (...args: V) => void] extends [(...args: P) => void, (...args: P) => void]
      ? ClassMethodDecoratorContext<This, Method<This, P, R>>
      : never,
  ): void
  // For a parameter typed by the class or the method, such as `T extends Order`, which the check above cannot decide. On a
  // method that does not fit, `P` is inferred as its constraint.
  <This, P extends StartingWith<A> & StartingWith<V>, R>(
    target: Method<This, P, R>,
    context: ClassMethodDecoratorContext<This, Method<This, P, R>> &
      (Same<P, StartingWith<A> & StartingWith<V>> extends true ? never : unknown),
  ): void
}

/**
 * What `Traced(...)`, `Counted(...)`, `InFlightCounted(...)` or `Timed(...)` written on a method is: its callbacks take the
 * method's parameters, `A`.
 *
 * To type a constant by hand, use {@link ReusableTelemetryDecorator}: this type does not check that the callbacks can take
 * the arguments of another method.
 */
export type TelemetryDecorator<This, A extends unknown[], R> = ((
  target: Method<This, A, R>,
  context: ClassMethodDecoratorContext<This, Method<This, A, R>>,
) => void) &
  ReusableTelemetryDecorator<A>

// The instrument name syntax of the OpenTelemetry specification, which the SDK only warns about.
export const INSTRUMENT_NAME = /^[a-z][a-z0-9_.\-/]{0,254}$/i

// `ClassName.methodName`, or the method alone when the class has no name that can be read.
export function methodOf(jp: JoinPoint): string {
  try {
    const name: unknown = jp.ctor.name
    if (typeof name === 'string' && name !== '') {
      return `${name}.${String(jp.methodName)}`
    }
  } catch {
    // A static `name` getter may throw.
  }
  return String(jp.methodName)
}

export function report(annotation: string, point: string, jp: JoinPoint, err: unknown, problem = ''): void {
  try {
    diag.error(`Cannot record @${annotation} telemetry on "${point}" of "${methodOf(jp)}"${problem}`, err)
  } catch {
    // The application's diagnostics logger may throw.
  }
}

// A failure to record never reaches the caller: it goes to the OpenTelemetry diagnostics logger.
export function safely(annotation: string, point: string, jp: JoinPoint, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    report(annotation, point, jp, err)
  }
}

export function refusal(verb: string, method: string | symbol, problem: string, solution: string): ErrInvalidDecorator {
  return new ErrInvalidDecorator(
    errMessage(`Cannot ${verb} "${String(method)}": ${problem}`)
      .solutions(solution)
      .reference('@caffeinejs/di', ErrInvalidDecorator)
      .build(),
  )
}

// Refuses a method the container never weaves: a static or a private one.
export function requireWoven(annotation: string, verb: string, context: ClassMethodDecoratorContext): void {
  if (context.static || context.private) {
    const kind = context.static ? 'static' : 'private'
    throw refusal(
      verb,
      context.name,
      `@${annotation} is on a ${kind} method, which is never woven`,
      `Move @${annotation} to a public instance method`,
    )
  }
}

// What `make` gives for a method of a class, made on its first call and kept.
export function perMethod<T extends object>(make: (jp: JoinPoint) => T): (jp: JoinPoint) => T {
  const byClass = new WeakMap<object, Map<string | symbol, T>>()
  return jp => {
    let byMember = byClass.get(jp.ctor)
    if (byMember === undefined) {
      byMember = new Map()
      byClass.set(jp.ctor, byMember)
    }
    let made = byMember.get(jp.methodName)
    if (made === undefined) {
      made = make(jp)
      byMember.set(jp.methodName, made)
    }
    return made
  }
}

// What the options add, under this package's own `code.function.name`. `error.type` is the caller's to set, on a
// failure.
export function attributesOf(
  annotation: string,
  jp: JoinPoint,
  options: { readonly attributes?: Attributes | ((...args: unknown[]) => Attributes) },
  method: string,
): Attributes {
  // First, so a span's attribute limit drops those of the options before it.
  const attributes: Attributes = { 'code.function.name': method }
  safely(annotation, 'attributes', jp, () => {
    Object.assign(
      attributes,
      typeof options.attributes === 'function' ? options.attributes(...jp.args) : options.attributes,
    )
  })
  attributes['code.function.name'] = method
  delete attributes['error.type']
  return attributes
}

// The method's result, observed: a plain promise chained, a subclass beside it, anything else as it is. The callbacks
// must not throw.
export function settle(
  annotation: string,
  jp: JoinPoint,
  result: unknown,
  succeeded: () => void,
  failed: (err: unknown) => void,
): unknown {
  // A `Promise` subclass may call back more than once, or subscribe and then throw: the first outcome stands.
  let ended = false
  const once = (record: () => void): void => {
    if (!ended) {
      ended = true
      record()
    }
  }
  const onSuccess = (): void => once(succeeded)
  const onFailure = (err: unknown): void => once(() => failed(err))

  // A promise of this realm or of another, such as a `node:vm` context's, told by its internal slot: no getter of the
  // result runs, and a thenable that only calls itself a promise is not one.
  if (!types.isPromise(result)) {
    onSuccess()
    return result
  }

  // Should observing throw, the call counts as ended and the method's own result reaches the caller.
  try {
    if (Object.getPrototypeOf(result) === Promise.prototype) {
      // Through the intrinsic `then`, so a `then` the promise carries itself is never read.
      return Promise.prototype.then.call(
        result,
        value => {
          onSuccess()
          return value
        },
        (err: unknown) => {
          onFailure(err)
          throw err
        },
      )
    }

    void (result as Promise<unknown>).then(onSuccess, onFailure)
  } catch (err) {
    report(annotation, 'then', jp, err)
    onSuccess()
  }
  return result
}
