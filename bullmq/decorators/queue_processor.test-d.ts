import type { FeatureConfigureKit } from '@caffeinejs/application'
import { type Ctor, token } from '@caffeinejs/di'
import { Redis } from 'ioredis'

import { job, queue } from '../contract.js'
import { QueueProcessor } from './index.js'

/** What `@QueueProcessor` takes. Only the types check it, so `npm run test:typecheck` is the test. */

interface AppConfig {
  emails: { concurrency: number; names: string[] }
}

type Kit = Pick<FeatureConfigureKit<AppConfig>, 'config'>

class Mailer {
  readonly from = 'team@example.com'
}

class Clock {
  readonly zone = 'UTC'
}

class ErrBounced extends Error {}

const Emails = queue('emails', { welcome: job<{ userID: string }>() })

@QueueProcessor(Emails)
class Plain {}
void Plain

@QueueProcessor(Emails, { notRetryable: [ErrBounced] })
class OnlyOptions {}
void OnlyOptions

@QueueProcessor(Emails, [Mailer])
class OnlyDependencies {
  constructor(readonly mailer: Mailer) {}
}
void OnlyDependencies

@QueueProcessor(Emails, [Mailer], {
  worker: { concurrency: 5, settings: { backoffStrategy: attempts => attempts * 1000 } },
  notRetryable: [ErrBounced],
})
class WithOptions {
  constructor(readonly mailer: Mailer) {}
}
void WithOptions

@QueueProcessor(Emails, [Mailer], (options, { config }: Kit) => {
  options.worker = { concurrency: config.emails.concurrency }
})
class WithConfiguration {
  constructor(readonly mailer: Mailer) {}
}
void WithConfiguration

@QueueProcessor(Emails, (options, { config }: Kit) => {
  options.notRetryable = config.emails.names.length > 0 ? [ErrBounced] : []
})
class OnlyConfiguration {}
void OnlyConfiguration

// @ts-expect-error — the constructor takes something else.
@QueueProcessor(Emails, [Clock])
class WrongDependency {
  constructor(readonly mailer: Mailer) {}
}
void WrongDependency

// @ts-expect-error — the constructor's dependency is not given.
@QueueProcessor(Emails)
class MissingDependency {
  constructor(readonly mailer: Mailer) {}
}
void MissingDependency

// @ts-expect-error — options alone give it no dependency either.
@QueueProcessor(Emails, { worker: { concurrency: 5 } })
class MissingDependencyWithOptions {
  constructor(readonly mailer: Mailer) {}
}
void MissingDependencyWithOptions

// What the decorator is called with, checked apart from a class.
const decorators: ((target: Ctor<unknown, []>, context: ClassDecoratorContext) => void)[] = [
  QueueProcessor(Emails, (options, { config }: Kit) => {
    // @ts-expect-error — a key the configuration lacks.
    options.worker = { concurrency: config.emails.concurency }
  }),

  QueueProcessor(Emails, options => {
    options.worker = {
      // @ts-expect-error — an option BullMQ's worker does not have.
      concurency: 5,
    }
  }),

  QueueProcessor(Emails, { worker: { connection: { host: 'localhost' } } }),

  QueueProcessor(Emails, [], { worker: { connection: { host: 'localhost' } } }),

  QueueProcessor(Emails, { worker: { connection: token<Redis>(Symbol('redis')) } }),

  QueueProcessor(Emails, { worker: { connection: new Redis({ lazyConnect: true }) } }),

  QueueProcessor(Emails, options => {
    options.worker = { connection: token<Redis>(Symbol('redis')) }
  }),

  // @ts-expect-error — it would be read as a container key.
  QueueProcessor(Emails, { worker: { connection: 'redis://localhost' } }),

  // @ts-expect-error — the instance decides the prefix.
  QueueProcessor(Emails, { worker: { prefix: 'other' } }),

  // @ts-expect-error — dependencies are an argument of their own, not an option.
  QueueProcessor(Emails, { dependencies: [Mailer] }),

  // @ts-expect-error — the function is synchronous: nothing waits on a promise.
  QueueProcessor(Emails, async () => undefined),

  // @ts-expect-error — the function writes the options; what it returns is not read.
  QueueProcessor(Emails, () => ({ worker: {} })),

  QueueProcessor(Emails, {
    // @ts-expect-error — a function goes in place of the whole options, not under worker.
    worker(options) {
      options.concurrency = 5
    },
  }),

  // @ts-expect-error — a queue is named by its contract.
  QueueProcessor('emails'),
]
void decorators
