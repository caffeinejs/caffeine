import type { FeatureConfigureKit } from '@caffeinejs/application'
import {
  type Annotation,
  createAnnotation,
  type Ctor,
  Injectable,
  type Injection,
  type InjectionsFor,
  Label,
} from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

import type { CronExpression, CronOptions } from './cron.js'
import type { ScheduledRun } from './scheduler.js'

/** The label every `@ScheduledJobs` class carries. */
export const kScheduledJobs = Symbol.for('@caffeinejs/schedule:jobs')

/**
 * Makes a class injectable and runs its `@Cron` and `@Every` methods. `dependencies` are its constructor injections.
 *
 * @example
 * ```ts
 * @ScheduledJobs([Reports])
 * class ReportJobs {
 *   constructor(private readonly reports: Reports) {}
 *
 *   @Cron('reports.nightly', '0 3 * * *')
 *   async nightly(run: ScheduledRun) {}
 * }
 * ```
 */
export function ScheduledJobs(): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
export function ScheduledJobs<A extends unknown[]>(
  dependencies: [...InjectionsFor<A>],
): (target: Ctor<unknown, NoInfer<A>>, context: ClassDecoratorContext) => void
export function ScheduledJobs(dependencies: Injection[] = []) {
  // The overloads have checked the list. Here it has widened to `Injection[]`, so the call is cast.
  const injectable = Injectable as (dependencies: Injection[]) => (target: Ctor, context: ClassDecoratorContext) => void

  return (target: Ctor, context: ClassDecoratorContext): void => {
    injectable(dependencies)(target, context)
    Label(kScheduledJobs)(target, context)
  }
}

type Kit<C> = Pick<FeatureConfigureKit<C>, 'config'>

/** What a `@Cron` callback writes: the expression and the options. */
export interface CronSettings<T = undefined> extends CronOptions<T> {
  expression: CronExpression
}

/** Writes a job's settings from the configuration. Name the configuration's type on the second parameter. */
export type CronConfigurer<C = unknown, T = undefined> = (job: CronSettings<T>, kit: Kit<C>) => void | undefined

export type EveryOptions<T = undefined> = Pick<
  CronOptions<T>,
  'paused' | 'maxRuns' | 'startAt' | 'stopAt' | 'protect' | 'unref' | 'context'
>

/** What an `@Every` callback writes: the interval and the options. */
export interface EverySettings<T = undefined> extends EveryOptions<T> {
  interval: Duration
}

/** Writes a job's settings from the configuration. Name the configuration's type on the second parameter. */
export type EveryConfigurer<C = unknown, T = undefined> = (job: EverySettings<T>, kit: Kit<C>) => void | undefined

export interface CronDefinition {
  readonly name: string
  /** Left out when `options` is a callback that sets it. */
  readonly expression?: CronExpression
  readonly options?: CronOptions<any> | CronConfigurer<any, any>
}

export interface EveryDefinition {
  readonly name: string
  /** Left out when `options` is a callback that sets it. */
  readonly interval?: Duration
  readonly options?: EveryOptions<any> | EveryConfigurer<any, any>
}

type Method<This, T> = (this: This, run: ScheduledRun, context: T) => unknown

/** A decorator for a public instance method that takes a {@link ScheduledRun}, then the job's context. */
export type JobMethod<T = undefined> = <This>(
  target: Method<This, T>,
  context: ClassMethodDecoratorContext<This, Method<This, T>> & { readonly static: false; readonly private: false },
) => void

// `NoInfer`: without it the context is inferred from the method, and one that needs a context compiles when none is
// given.
interface CronDecorator {
  <C = unknown, T = undefined>(name: string, configure: CronConfigurer<C, T>): JobMethod<NoInfer<T>>
  <C = unknown, T = undefined>(
    name: string,
    expression: CronExpression,
    options?: CronOptions<T> | CronConfigurer<C, T>,
  ): JobMethod<NoInfer<T>>
}

interface EveryDecorator {
  <C = unknown, T = undefined>(name: string, configure: EveryConfigurer<C, T>): JobMethod<NoInfer<T>>
  <C = unknown, T = undefined>(
    name: string,
    interval: Duration,
    options?: EveryOptions<T> | EveryConfigurer<C, T>,
  ): JobMethod<NoInfer<T>>
}

/**
 * Runs the method of a `@ScheduledJobs` class on a cron expression, or once at a date. `name` is unique in the
 * application, and names the job in logs and in the {@link Scheduler}.
 *
 * @example
 * ```ts
 * @Cron('reports.nightly', '0 3 * * *')
 * async nightly(run: ScheduledRun) {}
 *
 * @Cron('digest', (job, { config }: Pick<FeatureConfigureKit<AppConfig>, 'config'>) => {
 *   job.expression = config.app.digest.cron
 * })
 * async digest() {}
 * ```
 */
export const Cron = createAnnotation.on('method')(
  (
    name: string,
    expression: CronExpression | CronConfigurer<any, any>,
    options?: CronOptions<any> | CronConfigurer<any, any>,
  ): CronDefinition =>
    typeof expression === 'function' ? { name, options: expression } : { name, expression, options },
  { static: false, private: false },
) as unknown as CronDecorator & Annotation<CronDefinition, 'method'>

/**
 * Runs the method of a `@ScheduledJobs` class on every multiple of `interval` in UTC, whenever the process started:
 * `5 * Minute` runs at :00, :05 and :10.
 *
 * @example
 * ```ts
 * @Every('cache.warm', 5 * Minute)
 * async warm() {}
 *
 * @Every('cache.sweep', (job, { config }: Pick<FeatureConfigureKit<AppConfig>, 'config'>) => {
 *   job.interval = config.app.sweep
 * })
 * async sweep() {}
 * ```
 */
export const Every = createAnnotation.on('method')(
  (
    name: string,
    interval: Duration | EveryConfigurer<any, any>,
    options?: EveryOptions<any> | EveryConfigurer<any, any>,
  ): EveryDefinition => (typeof interval === 'function' ? { name, options: interval } : { name, interval, options }),
  { static: false, private: false },
) as unknown as EveryDecorator & Annotation<EveryDefinition, 'method'>
