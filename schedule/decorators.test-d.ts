import type { FeatureConfigureKit } from '@caffeinejs/application'
import { Lifetime, Scopes } from '@caffeinejs/di'
import { Day, type Duration, Minute } from '@caffeinejs/std/duration'

import { type CronSettings, Cron, Every, ScheduledJobs } from './decorators.js'
import type { RunContext } from './scheduler.js'

/** What `@ScheduledJobs`, `@Cron` and `@Every` take and where they go. Only the types check it: `npm run test:typecheck`. */

interface AppConfig {
  app: { digest: { cron: string; on: boolean; zone?: string; region: string; every: Duration } }
}

type Kit = Pick<FeatureConfigureKit<AppConfig>, 'config'>

type Region = { region: string }

class Jobs {
  @Cron('reports.nightly', '0 3 * * *')
  async nightly(run: RunContext): Promise<void> {
    void run.signal
  }

  @Every('cache.warm', 5 * Minute)
  warm(): void {}

  @Cron('digest', (job, { config }: Kit) => {
    job.expression = config.app.digest.cron
    job.paused = !config.app.digest.on
  })
  digest(): void {}

  @Cron('switched', '0 3 * * *', (job, { config }: Kit) => {
    job.paused = !config.app.digest.on
  })
  switched(): void {}

  @Every('every.alone', (job, { config }: Kit) => {
    job.interval = config.app.digest.every
  })
  everyAlone(): void {}

  @Every('every.after', 5 * Minute, (job, { config }: Kit) => {
    job.paused = !config.app.digest.on
  })
  everyAfter(): void {}

  @Cron<AppConfig>('typed', (job, { config }) => {
    job.expression = config.app.digest.cron
  })
  typedByArgument(): void {}

  @Cron('context', '0 3 * * *', { context: { region: 'eu' } })
  takesContext(_run: RunContext, { region }: Region): void {
    void region
  }

  @Cron('context.ignored', '0 3 * * *', { context: { region: 'eu' } })
  ignoresContext(): void {}

  @Cron('context.parameter', (job: CronSettings<Region>, { config }: Kit) => {
    job.expression = config.app.digest.cron
    job.context = { region: config.app.digest.region }
  })
  contextByParameter(_run: RunContext, _context: Region): void {}

  @Cron<AppConfig, Region>('context.argument', '0 3 * * *', (job, { config }) => {
    job.context = { region: config.app.digest.region }
  })
  contextByArgument(_run: RunContext, _context: Region): void {}

  @Cron('once', new Date(0))
  once(): void {}

  @Cron('spaced', '0 3 * * *', { interval: 13 * Day, startAt: '2027-01-01T00:00:00' })
  spaced(): void {}

  @Cron('protected', '0 3 * * *', { protect: job => void job.name })
  protected(): void {}

  @Cron('zoned', '0 3 * * *', (job, { config }: Kit) => {
    job.timezone = config.app.digest.zone
  })
  zoned(): void {}

  @Cron('both.cron', '0 3 * * *')
  @Every('both.every', Minute)
  both(): void {}

  @Cron('unlocked.cron', '0 3 * * *', { lock: false })
  unlockedCron(): void {}

  @Every('unlocked.every', Minute, { lock: false })
  unlockedEvery(): void {}

  @Cron('locked.cron', '0 3 * * *', { lock: { hold: 5 * Minute, ttl: Minute } })
  lockedCron(): void {}

  @Every('locked.every', Day, { lock: { hold: 5 * Minute } })
  lockedEvery(): void {}

  @Cron('locked.cron.configured', '0 3 * * *', (job, { config }: Kit) => {
    job.lock = config.app.digest.on ? { hold: config.app.digest.every } : false
  })
  lockedCronConfigured(): void {}

  @Every('locked.every.configured', Minute, (job, { config }: Kit) => {
    job.lock = config.app.digest.on ? { ttl: config.app.digest.every } : false
  })
  lockedEveryConfigured(): void {}

  // @ts-expect-error — a job is locked unless it opts out: there is nothing to turn on.
  @Cron('a', '0 3 * * *', { lock: true })
  lockedByTrue(): void {}

  // @ts-expect-error — a hold is a duration, not text.
  @Every('a', Minute, { lock: { hold: '30s' } })
  textHold(): void {}

  // @ts-expect-error — an expression is text or a date.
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

  // @ts-expect-error — an interval's method receives a run first.
  @Every('a', Minute)
  wrongEveryParameter(_day: string): void {}

  // @ts-expect-error — an interval's method needs a context and none is given.
  @Every('a', Minute)
  everyWithoutContext(_run: RunContext, _context: Region): void {}

  // @ts-expect-error — the context of an interval is of another type.
  @Every('a', Minute, { context: { region: 1 } })
  everyOtherContext(_run: RunContext, _context: Region): void {}

  // @ts-expect-error — a job receives a run first.
  @Cron('a', '0 3 * * *')
  wrongParameter(_day: string): void {}

  @Cron('a', (job, { config }) => {
    // @ts-expect-error — a kit that names no configuration type has no key to read.
    job.expression = config.app.digest.cron
  })
  untypedKit(): void {}

  @Cron('a', (job, { config }: Kit) => {
    // @ts-expect-error — a boolean is not an expression.
    job.expression = config.app.digest.on
  })
  wrongType(): void {}

  @Cron('a', (job, { config }: Kit) => {
    // @ts-expect-error — the configuration has no such key.
    job.expression = config.app.digest.missing
  })
  missingKey(): void {}

  // @ts-expect-error — a callback writes the expression, it does not return it.
  @Cron('a', ({ config }: Kit) => config.app.digest.cron)
  returnsFromFirst(): void {}

  // @ts-expect-error — a callback writes the expression, it does not return it.
  @Cron('a', (_job, { config }: Kit) => config.app.digest.cron)
  returnsExpression(): void {}

  // @ts-expect-error — a callback is not async.
  @Cron('a', async (_job, _kit: Kit) => {
    /* Only the types are checked. */
  })
  asyncCallback(): void {}

  // @ts-expect-error — a job takes a name and an expression.
  @Cron()
  noArguments(): void {}

  // @ts-expect-error — the context is of another type.
  @Cron('a', '0 3 * * *', { context: { region: 1 } })
  otherContext(_run: RunContext, _context: Region): void {}

  @Cron('a', (job: CronSettings<Region>) => {
    // @ts-expect-error — the context is of another type.
    job.context = { region: 1 }
  })
  otherContextWritten(_run: RunContext, _context: Region): void {}

  // @ts-expect-error — the method needs a context and none is given.
  @Cron('a', '0 3 * * *')
  missingContext(_run: RunContext, _context: Region): void {}

  // @ts-expect-error — the method needs a context and the callback names none.
  @Cron('a', '0 3 * * *', (_job, _kit: Kit) => {
    /* Only the types are checked. */
  })
  missingContextWithCallback(_run: RunContext, _context: Region): void {}

  @Cron('a', (job, _kit: Kit) => {
    // @ts-expect-error — a callback that sets a context names its type.
    job.context = { region: 'eu' }
  })
  unnamedContext(): void {}

  // @ts-expect-error — the option is `timezone`.
  @Cron('a', '0 3 * * *', { timeZone: 'UTC' })
  misspelled(): void {}

  @Cron('a', '0 3 * * *', (job, _kit: Kit) => {
    // @ts-expect-error — the option is `timezone`.
    job.timeZone = 'UTC'
  })
  misspelledWritten(): void {}

  // @ts-expect-error — the error handlers replace `catch`.
  @Cron('a', '0 3 * * *', { catch: true })
  caught(): void {}

  @Every('a', Minute, (job, _kit: Kit) => {
    // @ts-expect-error — an interval has no timezone.
    job.timezone = 'UTC'
  })
  zonedInterval(): void {}

  hide(): void {
    this.#hidden()
  }
}

void Jobs

class Store {
  readonly store = true
}

class Other {
  readonly other = true
}

@ScheduledJobs()
@Lifetime(Scopes.SINGLETON)
class Independent {}

@ScheduledJobs([Store])
class Dependent {
  constructor(readonly store: Store) {}
}

// @ts-expect-error — the constructor takes a dependency.
@ScheduledJobs()
class Missing {
  constructor(readonly store: Store) {}
}

// @ts-expect-error — the constructor takes a `Store`.
@ScheduledJobs([Other])
class Mismatched {
  constructor(readonly store: Store) {}
}

class OnMethod {
  // @ts-expect-error — it goes on a class.
  @ScheduledJobs()
  run(): void {}
}

void Independent
void Dependent
void Missing
void Mismatched
void OnMethod
