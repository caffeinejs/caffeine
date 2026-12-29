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
import { Scopes } from '@caffeinejs/di'

import { planJobs } from './_jobs.js'
import { CaffeineScheduler, Scheduler } from './scheduler.js'

export class ScheduleBuilder<C = unknown> extends FeatureBuilder<C> {
  #timezone?: string

  get [kFeatureName](): string {
    return 'schedule'
  }

  /** The timezone of every `@Cron` job without one of its own, such as `Europe/Lisbon`. Default: the process's local timezone. */
  timezone(timezone: string): this {
    this.#timezone = timezone
    return this
  }

  protected override configure({ container, config }: FeatureConfigureKit<C>): void {
    const timezone = this.#timezone
    // Planned as the container initializes, once every class is bound: a wrong job fails `bootstrap()`.
    container.bind(CaffeineScheduler, t =>
      t
        .toFunction(
          logger => new CaffeineScheduler(planJobs(container, config, timezone), logger.child({ name: 'schedule' })),
          [Logger],
        )
        .names(Scheduler)
        .lifetime(Scopes.SINGLETON)
        // Also in a lazy container: nothing else would build it, and a wrong job would be found only in `run()`.
        .lazy(false),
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
 * Runs the `@Cron` and `@Every` methods of the application's singletons, from `Application.run()` until it closes.
 * Every process runs every job.
 *
 * @example
 * ```ts
 * .install(Schedule(s => s.timezone('Europe/Lisbon')))
 * ```
 */
export function Schedule<C = unknown>(configure?: ScheduleConfigurer<C>): Feature<C> {
  return new ScheduleBuilder<C>(configure as never)
}
