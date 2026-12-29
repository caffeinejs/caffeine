import type { FeatureConfigureKit } from '@caffeinejs/application'
import { type Annotation, createAnnotation } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

import type { ScheduledRun } from './scheduler.js'

/** A job's setting: a value, or a function that reads it from the configuration. Name the configuration's type on its parameter. */
export type JobSetting<T, C = unknown> = T | ((kit: Pick<FeatureConfigureKit<C>, 'config'>) => T)

export interface JobOptions<C = unknown> {
  /** `false` plans no run, and the job can still be triggered by name. Default `true`. */
  enabled?: JobSetting<boolean, C>
}

export interface CronOptions<C = unknown> extends JobOptions<C> {
  /** A timezone name, such as `Europe/Lisbon`, over the one `Schedule(...)` sets. */
  timezone?: JobSetting<string, C>
}

export interface CronDefinition extends CronOptions<any> {
  readonly name: string
  readonly expression: JobSetting<string, any>
}

export interface EveryDefinition extends JobOptions<any> {
  readonly name: string
  readonly interval: JobSetting<Duration, any>
}

type Method<This> = (this: This, run: ScheduledRun) => unknown

/** A decorator for a public instance method that takes a {@link ScheduledRun}, or nothing. */
export type JobMethod = <This>(
  target: Method<This>,
  context: ClassMethodDecoratorContext<This, Method<This>> & { readonly static: false; readonly private: false },
) => void

/**
 * Runs the method on a cron expression of five fields, or six with seconds first. `name` is unique in the application,
 * and names the job in logs and in `Scheduler.trigger(...)`.
 *
 * @example
 * ```ts
 * @Cron('reports.nightly', '0 3 * * *')
 * async nightly(run: ScheduledRun) {
 *   await this.reports.build({ signal: run.signal })
 * }
 * ```
 */
export const Cron = createAnnotation.on('method')(
  (name: string, expression: JobSetting<string, any>, options: CronOptions<any> = {}): CronDefinition => ({
    ...options,
    name,
    expression,
  }),
  { static: false, private: false },
) as unknown as (<C = unknown>(
  name: string,
  expression: JobSetting<string, C>,
  options?: CronOptions<C>,
) => JobMethod) &
  Annotation<CronDefinition, 'method'>

/**
 * Runs the method on every multiple of `interval` since 1 January 1970 UTC, whenever the process started:
 * `5 * Minute` runs at :00, :05 and :10, and `1 * Day` at midnight UTC.
 *
 * @example
 * ```ts
 * @Every('cache.warm', 5 * Minute)
 * async warm() {}
 * ```
 */
export const Every = createAnnotation.on('method')(
  // `enabled` alone: an `expression` among the options would make it a cron job.
  (name: string, interval: JobSetting<Duration, any>, { enabled }: JobOptions<any> = {}): EveryDefinition => ({
    name,
    interval,
    enabled,
  }),
  { static: false, private: false },
) as unknown as (<C = unknown>(name: string, interval: JobSetting<Duration, C>, options?: JobOptions<C>) => JobMethod) &
  Annotation<EveryDefinition, 'method'>
