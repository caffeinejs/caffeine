import {
  type BootstrapKit,
  type Feature,
  FeatureBuilder,
  type FeatureConfigureKit,
  type FeatureConfigurer,
  kFeatureName,
  type StopKit,
} from '@caffeinejs/application'
import { Logger } from '@caffeinejs/application/logger'
import { $i, Scopes, token } from '@caffeinejs/di'

import { planJobs } from './_jobs.js'
import { type ErrorHandlers, type JobErrorHandlerRef, sharedHandlers } from './error_handler.js'
import { CaffeineScheduler, Scheduler } from './scheduler.js'

const kLog = token<Logger>(Symbol('@caffeinejs/schedule:log'))
const kErrorHandlers = token<ErrorHandlers>(Symbol('@caffeinejs/schedule:error-handlers'))

export class ScheduleBuilder<C = unknown> extends FeatureBuilder<C> {
  #timezone?: string
  readonly #errorHandlers: JobErrorHandlerRef[] = []

  get [kFeatureName](): string {
    return 'schedule'
  }

  /** The timezone of every `@Cron` job without one of its own, such as `Europe/Lisbon`. Default: the process's local timezone. */
  timezone(timezone: string): this {
    this.#timezone = timezone
    return this
  }

  /** Adds shared error handlers for every job, tried after the job's own. */
  errorHandlers(...handlers: JobErrorHandlerRef[]): this {
    this.#errorHandlers.push(...handlers)
    return this
  }

  protected override configure({ container, config }: FeatureConfigureKit<C>): void {
    container.bind(kLog, t =>
      t.toFunction(logger => logger.child({ name: 'schedule' }), [Logger]).lifetime(Scopes.SINGLETON),
    )
    container.bind(kErrorHandlers, t =>
      t.toFunction(() => sharedHandlers(container, this.#errorHandlers, 'the application')).lifetime(Scopes.SINGLETON),
    )
    container.bind(CaffeineScheduler, t =>
      t
        .toSelf([kLog, kErrorHandlers, $i.just(this.#timezone)])
        .names(Scheduler)
        .lifetime(Scopes.SINGLETON)
        // Also in a lazy container: nothing else would build it, and a wrong job would be found only in `run()`.
        .lazy(false)
        // Planned as the container initializes, once every class is bound: a wrong job fails `bootstrap()`.
        .postConstruct(scheduler => planJobs(container, config, scheduler)),
    )
  }

  protected override onRun({ container }: BootstrapKit<C>): void {
    container.get(CaffeineScheduler).start()
  }

  protected override onStop({ container, timeLeft }: StopKit<C>): Promise<void> {
    return container.get(CaffeineScheduler).stop(timeLeft)
  }
}

export type ScheduleConfigurer<C = unknown> = FeatureConfigurer<ScheduleBuilder<C>, C>

/**
 * Runs the `@Cron` and `@Every` methods of the application's `@ScheduledJobs` classes, from `Application.run()` until
 * it closes. Every process runs every job.
 *
 * @example
 * ```ts
 * .install(Schedule(s => s.timezone('Europe/Lisbon')))
 * ```
 */
export function Schedule<C = unknown>(configure?: ScheduleConfigurer<C>): Feature<C> {
  return new ScheduleBuilder<C>(configure as never)
}
