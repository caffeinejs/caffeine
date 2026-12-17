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
