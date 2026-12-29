import { type Annotation, createAnnotation } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { described, type ErrorMatcher, ErrInvalidOption } from '../errors.js'

// A strategy settles a call later, so only a method that returns a promise can carry one. Only a public instance method
// is woven.
type AsyncMethod<This, A extends unknown[], R> = (this: This, ...args: A) => Promise<R>

type AsyncMethodDecorator = <This, A extends unknown[], R>(
  target: AsyncMethod<This, A, R>,
  context: ClassMethodDecoratorContext<This, AsyncMethod<This, A, R>> & {
    readonly static: false
    readonly private: false
  },
) => void

// `This` must hold a method named `K` taking the error, then the decorated method's arguments, and resolving to what
// the decorated method resolves to.
type FallbackDecorator<K extends string | symbol> = <
  This extends { [P in K]: (error: unknown, ...args: A) => Promise<R> },
  A extends unknown[],
  R,
>(
  target: AsyncMethod<This, A, R>,
  context: ClassMethodDecoratorContext<This, AsyncMethod<This, A, R>> & {
    readonly static: false
    readonly private: false
  },
) => void

export interface RetryAnnotationOptions {
  /**
   * Declares that running the method twice is safe, so `ResilienceHTTP()` lets a handler of an unsafe HTTP method be
   * retried; it deduplicates nothing. Defaults to `false`.
   */
  readonly repeatable?: boolean
}

/** What `@Resilient` takes. */
export type ResilientAnnotationOptions = RetryAnnotationOptions

/** What `@Resilient` stores. */
export interface ResilientAnnotation {
  readonly preset: string | false
  readonly repeatable: boolean
}

/** What `@Retry` stores. */
export interface RetryAnnotation {
  readonly preset: string | false
  readonly repeatable: boolean
}

export interface FallbackAnnotationOptions {
  /**
   * Which errors the fallback method answers: a predicate, or a list of error classes. Defaults to every error, a bug
   * included.
   */
  readonly on?: ErrorMatcher
}

/** What `@Fallback` stores. */
export interface FallbackAnnotation {
  readonly method: string | symbol
  readonly on: ErrorMatcher | undefined
}

// On a class, an annotation reaches every method the class declares or inherits with `async`.
type StageDecorator = AsyncMethodDecorator &
  (<C extends abstract new (...args: never) => unknown>(target: C, context: ClassDecoratorContext<C>) => void)

// `false` takes away what a class-level annotation of the same kind gives one method.
function nameOf(decorator: string, name: unknown): string | false {
  if (name === false) {
    return false
  }
  if (typeof name !== 'string' || name.length === 0) {
    const stage = decorator === 'Resilient' ? '...' : `${decorator[0]!.toLowerCase()}${decorator.slice(1)}({ ... })`
    throw new ErrInvalidOption(
      errMessage(
        `Cannot apply @${decorator}: the preset name must be a non-empty string or false, got ${typeof name === 'string' ? '""' : described(name)}`,
      )
        .solutions(`Name a preset defined with Resilience(r => r.preset('name', p => p.${stage}))`)
        .reference('@caffeinejs/resilience', ErrInvalidOption)
        .build(),
    )
  }

  return name
}

/**
 * Runs the method through every policy of the named preset; `false` keeps the class's preset off it. On a class, it
 * reaches every method declared with `async`, inherited ones included, except one a `@Fallback` names.
 */
export const Resilient = createAnnotation.on('class', 'method')(
  (preset: string | false, options?: ResilientAnnotationOptions): ResilientAnnotation => ({
    preset: nameOf('Resilient', preset),
    repeatable: options?.repeatable ?? false,
  }),
  { static: false, private: false },
) as unknown as ((preset: string | false, options?: ResilientAnnotationOptions) => StageDecorator) &
  Annotation<ResilientAnnotation, 'class' | 'method'>

/**
 * Runs the method again when it fails, with the retry of the named preset; `false` takes away the one `@Resilient` or
 * the class gives it. Retrying a method repeats everything it does.
 */
export const Retry = createAnnotation.on('class', 'method')(
  (preset: string | false, options?: RetryAnnotationOptions): RetryAnnotation => ({
    preset: nameOf('Retry', preset),
    repeatable: options?.repeatable ?? false,
  }),
  { static: false, private: false },
) as unknown as ((preset: string | false, options?: RetryAnnotationOptions) => StageDecorator) &
  Annotation<RetryAnnotation, 'class' | 'method'>

/**
 * Guards the method with the circuit breaker of the named preset; `false` takes away the one `@Resilient` or the class
 * gives it.
 */
export const CircuitBreaker = createAnnotation.on('class', 'method')(
  (preset: string | false): string | false => nameOf('CircuitBreaker', preset),
  { static: false, private: false },
) as unknown as ((preset: string | false) => StageDecorator) & Annotation<string | false, 'class' | 'method'>

/**
 * Bounds how long the method may run, with the time limiter of the named preset; `false` takes away the one
 * `@Resilient` or the class gives it.
 */
export const TimeLimiter = createAnnotation.on('class', 'method')(
  (preset: string | false): string | false => nameOf('TimeLimiter', preset),
  { static: false, private: false },
) as unknown as ((preset: string | false) => StageDecorator) & Annotation<string | false, 'class' | 'method'>

/**
 * Limits how many calls of the method run at once, with the bulkhead of the named preset; `false` takes away the one
 * `@Resilient` or the class gives it.
 */
export const Bulkhead = createAnnotation.on('class', 'method')(
  (preset: string | false): string | false => nameOf('Bulkhead', preset),
  { static: false, private: false },
) as unknown as ((preset: string | false) => StageDecorator) & Annotation<string | false, 'class' | 'method'>

/**
 * Limits how often the method starts, with the rate limiter of the named preset; `false` takes away the one
 * `@Resilient` or the class gives it.
 */
export const RateLimiter = createAnnotation.on('class', 'method')(
  (preset: string | false): string | false => nameOf('RateLimiter', preset),
  { static: false, private: false },
) as unknown as ((preset: string | false) => StageDecorator) & Annotation<string | false, 'class' | 'method'>

/**
 * Answers a failed call with another method of the class, which takes the error, then the original arguments. Without
 * `on`, it answers a bug as it does an outage: narrow it, such as `{ on: [ErrCallRefused] }`.
 */
export const Fallback = createAnnotation.on('method')(
  (method: string | symbol, options?: FallbackAnnotationOptions): FallbackAnnotation => {
    if ((typeof method !== 'string' || method.length === 0) && typeof method !== 'symbol') {
      throw new ErrInvalidOption(
        errMessage(
          `Cannot apply @Fallback: the method must be a non-empty string or a symbol, got ${typeof method === 'string' ? '""' : described(method)}`,
        )
          .reference('@caffeinejs/resilience', ErrInvalidOption)
          .build(),
      )
    }

    return { method, on: options?.on }
  },
  { static: false, private: false },
) as unknown as (<K extends string | symbol>(method: K, options?: FallbackAnnotationOptions) => FallbackDecorator<K>) &
  Annotation<FallbackAnnotation, 'method'>

// Every annotation the aspect weaves, in no particular order, by the decorator name a message gives it.
export const ANNOTATIONS: ReadonlyMap<Annotation<unknown, 'method'>, string> = new Map<
  Annotation<unknown, 'method'>,
  string
>([
  [Resilient, 'Resilient'],
  [Retry, 'Retry'],
  [CircuitBreaker, 'CircuitBreaker'],
  [TimeLimiter, 'TimeLimiter'],
  [Bulkhead, 'Bulkhead'],
  [RateLimiter, 'RateLimiter'],
  [Fallback, 'Fallback'],
])
