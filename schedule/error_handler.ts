import type { Logger } from '@caffeinejs/application/logger'
import {
  type Annotation,
  type Container,
  createAnnotation,
  type Ctor,
  Injectable,
  type Injection,
  type InjectionsFor,
  type InjectionToken,
  reflect,
  Tag,
} from '@caffeinejs/di'

import { refused } from './errors.js'
import type { ScheduledRun } from './scheduler.js'

const kJobErrors = Symbol('caffeine:schedule:job_errors')

/** Handles the failures of jobs. Decorate the class with `@JobErrorHandler`. */
export interface JobErrorHandler<E extends Error = Error> {
  // A property, not a method: a method's parameter is compared both ways, and a class that takes fewer errors than it
  // declares would compile.
  readonly handle: (run: ScheduledRun, error: E) => void | Promise<void>
}

/** A handler class, or a name given to one with `@Named`. */
export type JobErrorHandlerRef = InjectionToken<JobErrorHandler<any>>

type ErrorTypes = Ctor<Error> | readonly [Ctor<Error>, ...Ctor<Error>[]]
type ErrorOf<T extends ErrorTypes> = T extends readonly Ctor<Error>[]
  ? InstanceType<T[number]>
  : T extends Ctor<Error>
    ? InstanceType<T>
    : never

/**
 * Makes a class a shared handler of the given errors and their subclasses. Attach it with `@UseJobErrorHandler`, or to
 * every job with `Schedule(s => s.errorHandlers(...))`.
 *
 * @example
 * ```ts
 * @JobErrorHandler([ErrTimeout, ErrRefused], [Alerts])
 * class AlertOnFailure {
 *   constructor(private readonly alerts: Alerts) {}
 *
 *   async handle(run: ScheduledRun, error: ErrTimeout | ErrRefused) {
 *     await this.alerts.send(run.name, error)
 *   }
 * }
 * ```
 */
export function JobErrorHandler<const T extends ErrorTypes>(
  errors: T,
): (target: Ctor<JobErrorHandler<ErrorOf<T>>, []>, context: ClassDecoratorContext) => void
export function JobErrorHandler<const T extends ErrorTypes, A extends unknown[]>(
  errors: T,
  dependencies: [...InjectionsFor<A>],
): (target: Ctor<JobErrorHandler<ErrorOf<T>>, NoInfer<A>>, context: ClassDecoratorContext) => void
export function JobErrorHandler(errors: ErrorTypes, dependencies: Injection[] = []) {
  // The overloads have checked the list. Here it has widened to `Injection[]`, so the call is cast.
  const injectable = Injectable as (dependencies: Injection[]) => (target: Ctor, context: ClassDecoratorContext) => void

  return (target: Ctor, context: ClassDecoratorContext): void => {
    injectable(dependencies)(target, context)
    Tag(kJobErrors, Array.isArray(errors) ? [...errors] : [errors])(target, context)
  }
}

type Failed<This, E> = (this: This, run: ScheduledRun, error: E) => void | Promise<void>
type OnError<E> = <This>(
  target: Failed<This, E>,
  context: ClassMethodDecoratorContext<This, Failed<This, E>> & { readonly static: false; readonly private: false },
) => void

/**
 * Handles the failures of its class's jobs that are one of `types`, or a subclass of one. Returning keeps the failure
 * out of the log; throwing replaces it.
 *
 * @example
 * ```ts
 * @OnJobError(ErrNoData)
 * noData(run: ScheduledRun, error: ErrNoData) {}
 * ```
 */
export const OnJobError = createAnnotation.on('method')((...types: Ctor<Error>[]) => types, {
  static: false,
  private: false,
}) as unknown as (<T extends [Ctor<Error>, ...Ctor<Error>[]]>(...types: T) => OnError<InstanceType<T[number]>>) &
  Annotation<Ctor<Error>[], 'method'>

/** Attaches shared error handlers to every job of a class, or to one job. */
export const UseJobErrorHandler = createAnnotation.on(
  'class',
  'method',
)((...handlers: JobErrorHandlerRef[]) => handlers)

type Handle = JobErrorHandler<any>['handle']
/** What handles each error class, in one place a handler can be declared. */
export type ErrorHandlers = ReadonlyMap<Function, Handle>

export function sharedHandlers(
  container: Pick<Container, 'getBinding' | 'wrapBinding'>,
  refs: readonly JobErrorHandlerRef[],
  owner: string,
): ErrorHandlers {
  const handlers = new Map<Function, Handle>()
  const names = new Map<Function, string>()

  for (const ref of refs) {
    const name = typeof ref === 'function' ? ref.name : String(ref)
    const binding = container.getBinding(ref)
    if (binding === undefined) {
      throw refused(`Cannot use error handler "${name}" in "${owner}": it is not bound in the container`, [
        'Decorate it with @JobErrorHandler(ErrorType)',
        'Or import the module that declares it',
      ])
    }

    const errors = binding.tags.get(kJobErrors) as Ctor<Error>[] | undefined
    if (errors === undefined) {
      throw refused(`Cannot use error handler "${name}" in "${owner}": it has no @JobErrorHandler`, [
        'Decorate it with @JobErrorHandler(ErrorType)',
      ])
    }

    const provider = container.wrapBinding<JobErrorHandler<any>>(binding)
    add(handlers, names, errors, (run, error) => provider.get().handle(run, error), name, owner)
  }

  return handlers
}

export function ownHandlers(type: Function, instance: () => Record<string | symbol, Handle>): ErrorHandlers {
  const handlers = new Map<Function, Handle>()
  const names = new Map<Function, string>()

  for (const [method, errors] of reflect.members(type, OnJobError)) {
    add(handlers, names, errors, (run, error) => instance()[method]!(run, error), String(method), type.name)
  }

  return handlers
}

function add(
  handlers: Map<Function, Handle>,
  names: Map<Function, string>,
  errors: readonly Ctor<Error>[],
  handle: Handle,
  name: string,
  owner: string,
): void {
  for (const error of errors) {
    const first = names.get(error)
    if (first !== undefined) {
      throw refused(`Cannot handle "${error.name}" in "${owner}": both "${first}" and "${name}" handle it`, [
        'Keep one handler for each error class',
      ])
    }
    names.set(error, name)
    handlers.set(error, handle)
  }
}

/** Hands a failure to its handler, or logs it. Resolves to the error the run failed with. */
export async function handleFailure(
  error: unknown,
  run: ScheduledRun,
  own: readonly ErrorHandlers[],
  shared: ErrorHandlers,
  log: Logger,
): Promise<unknown> {
  let failure = error
  // What a handler of the job throws goes on to the application's.
  for (const places of [own, [shared]]) {
    const handle = handlerFor(places, failure)
    if (handle === undefined) {
      continue
    }
    try {
      await handle(run, failure)
      return failure
    } catch (thrown) {
      failure = thrown
    }
  }
  log.error({ err: failure, job: run.name }, 'A scheduled job failed')

  return failure
}

// The handler of the nearest class of `error`, in the first of `places` that has one.
function handlerFor(places: readonly ErrorHandlers[], error: unknown): Handle | undefined {
  if (!(error instanceof Error)) {
    return undefined
  }

  for (const handlers of places) {
    // By prototype, not by the constructor's own chain: a `DOMException`, such as the reason a signal aborts with, is an
    // `Error` only there.
    for (let proto = Object.getPrototypeOf(error); proto !== null; proto = Object.getPrototypeOf(proto)) {
      const handle = handlers.get(proto.constructor)
      if (handle !== undefined) {
        return handle
      }
    }
  }

  return undefined
}
