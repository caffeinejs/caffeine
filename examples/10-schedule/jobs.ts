import { setTimeout } from 'node:timers/promises'

import { Every, type RunContext, ScheduledJobs } from '@caffeinejs/schedule'
import { Second } from '@caffeinejs/std/duration'

@ScheduledJobs()
export class ShopJobs {
  /** One replica builds each report. The other finds the lock taken, and skips the run. */
  @Every('report', 2 * Second)
  report(): void {}

  /** Each replica has a cache of its own, so each runs this one. */
  @Every('cache.warm', 4 * Second, { lock: false })
  warm(): void {}

  /** Takes longer than its period. The lock lasts until the job ends, so the other replica never starts a second one. */
  @Every('import', 3 * Second)
  async import({ signal }: RunContext): Promise<void> {
    // The signal aborts when the lock is lost, or when the application cannot wait any longer.
    await setTimeout(4 * Second, undefined, { signal })
  }
}
