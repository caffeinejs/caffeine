import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { Ctor } from '@caffeinejs/di'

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

@QueueProcessor(Emails, {
  dependencies: [Mailer],
  worker: { concurrency: 5, settings: { backoffStrategy: attempts => attempts * 1000 } },
  notRetryable: [ErrBounced],
})
class WithOptions {
  constructor(readonly mailer: Mailer) {}
}
void WithOptions

@QueueProcessor(Emails, {
  dependencies: [Mailer],
  worker: (options, { config }: Kit) => {
    options.concurrency = config.emails.concurrency
  },
})
class WithConfiguration {
  constructor(readonly mailer: Mailer) {}
}
void WithConfiguration

// @ts-expect-error — the constructor takes something else.
@QueueProcessor(Emails, { dependencies: [Clock] })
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

// What the decorator is called with, checked apart from a class.
const decorators: ((target: Ctor<unknown, []>, context: ClassDecoratorContext) => void)[] = [
  QueueProcessor(Emails, {
    worker: (options, { config }: Kit) => {
      // @ts-expect-error — a key the configuration lacks.
      options.concurrency = config.emails.concurency
    },
  }),

  QueueProcessor(Emails, {
    worker: options => {
      // @ts-expect-error — an option BullMQ's worker does not have.
      options.concurency = 5
    },
  }),

  // @ts-expect-error — the instance decides the connection.
  QueueProcessor(Emails, { worker: { connection: { host: 'localhost' } } }),

  // @ts-expect-error — the function is synchronous: nothing waits on a promise.
  QueueProcessor(Emails, { worker: async () => undefined }),

  // @ts-expect-error — a queue is named by its contract.
  QueueProcessor('emails'),
]
void decorators
