import type { FeatureConfigureKit } from '@caffeinejs/application'
import { token } from '@caffeinejs/di'
import { Redis } from 'ioredis'

import { job, queue } from '../contract.js'
import { QueueEventsHandler } from './index.js'

/** What `@QueueEventsHandler` takes. Only the types check it, so `npm run test:typecheck` is the test. */

class Audit {
  readonly entries: string[] = []
}

class Clock {
  readonly zone = 'UTC'
}

const Emails = queue('emails', { welcome: job<{ userID: string }>() })

@QueueEventsHandler(Emails)
class Plain {}
void Plain

@QueueEventsHandler(Emails, [Audit])
class WithDependency {
  constructor(readonly audit: Audit) {}
}
void WithDependency

// @ts-expect-error — the constructor takes something else.
@QueueEventsHandler(Emails, [Clock])
class WrongDependency {
  constructor(readonly audit: Audit) {}
}
void WrongDependency

// @ts-expect-error — the constructor's dependency is not given.
@QueueEventsHandler(Emails)
class MissingDependency {
  constructor(readonly audit: Audit) {}
}
void MissingDependency

@QueueEventsHandler(Emails, { queueEvents: { lastEventId: '0' } })
class WithOptions {}
void WithOptions

@QueueEventsHandler(Emails, [Audit], (options, { config }: Pick<FeatureConfigureKit<{ replay: string }>, 'config'>) => {
  options.queueEvents = { lastEventId: config.replay }
})
class WithConfiguredOptions {
  constructor(readonly audit: Audit) {}
}
void WithConfiguredOptions

// @ts-expect-error — the function is synchronous: nothing waits on a promise.
@QueueEventsHandler(Emails, async () => undefined)
class Async {}
void Async

// @ts-expect-error — the function writes the options; what it returns is not read.
@QueueEventsHandler(Emails, () => ({ queueEvents: {} }))
class Returns {}
void Returns

@QueueEventsHandler(Emails, {
  // @ts-expect-error — a function goes in place of the whole options, not under queueEvents.
  queueEvents(options) {
    options.lastEventId = '0'
  },
})
class Nested {}
void Nested

// @ts-expect-error — the class cannot reach its object to run it by hand.
@QueueEventsHandler(Emails, { queueEvents: { autorun: false } })
class NotRunning {}
void NotRunning

@QueueEventsHandler(Emails, { queueEvents: { connection: { host: 'localhost' } } })
class OwnConnection {}
void OwnConnection

@QueueEventsHandler(Emails, { queueEvents: { connection: token<Redis>(Symbol('redis')) } })
class OwnConnectionKey {}
void OwnConnectionKey

@QueueEventsHandler(Emails, { queueEvents: { connection: new Redis({ lazyConnect: true }) } })
class OwnConnectionClient {}
void OwnConnectionClient

// @ts-expect-error — it would be read as a container key.
@QueueEventsHandler(Emails, { queueEvents: { connection: 'redis://localhost' } })
class OwnConnectionString {}
void OwnConnectionString

// @ts-expect-error — the instance decides the prefix.
@QueueEventsHandler(Emails, { queueEvents: { prefix: 'other' } })
class OwnPrefix {}
void OwnPrefix
