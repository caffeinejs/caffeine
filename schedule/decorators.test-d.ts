import type { FeatureConfigureKit } from '@caffeinejs/application'
import { Minute } from '@caffeinejs/std/duration'

import { Cron, Every } from './decorators.js'
import type { ScheduledRun } from './scheduler.js'

/** What `@Cron` and `@Every` take and where they go. Only the types check it: `npm run test:typecheck`. */

interface AppConfig {
  app: { digest: { cron: string; on: boolean } }
}

type Kit = Pick<FeatureConfigureKit<AppConfig>, 'config'>

class Jobs {
  @Cron('reports.nightly', '0 3 * * *')
  async nightly(run: ScheduledRun): Promise<void> {
    void run.signal
  }

  @Every('cache.warm', 5 * Minute)
  warm(): void {}

  @Cron('digest', ({ config }: Kit) => config.app.digest.cron, { enabled: ({ config }: Kit) => config.app.digest.on })
  digest(): void {}

  @Cron('switched', '0 3 * * *', { enabled: ({ config }: Kit) => config.app.digest.on })
  switched(): void {}

  @Cron('both.cron', '0 3 * * *')
  @Every('both.every', Minute)
  both(): void {}

  // @ts-expect-error — an expression is text.
  @Cron('a', 5)
  numberExpression(): void {}

  // @ts-expect-error — an interval is a duration, not text.
  @Every('a', '5m')
  textInterval(): void {}

  // @ts-expect-error — a job runs on an instance, not on its class.
  @Cron('a', '0 3 * * *')
  static onClass(): void {}

  // @ts-expect-error — the scheduler cannot reach a private method.
  @Cron('a', '0 3 * * *')
  #hidden(): void {}

  // @ts-expect-error — a job receives a run, nothing else.
  @Cron('a', '0 3 * * *')
  wrongParameter(_day: string): void {}

  // @ts-expect-error — a kit that names no configuration type has no key to read.
  @Cron('a', ({ config }) => config.app.digest.cron)
  untypedKit(): void {}

  // @ts-expect-error — the function returns a boolean where an expression is text.
  @Cron('a', ({ config }: Kit) => config.app.digest.on)
  wrongResult(): void {}

  // @ts-expect-error — a job takes a name and an expression.
  @Cron()
  noArguments(): void {}

  hide(): void {
    this.#hidden()
  }
}

void Jobs
