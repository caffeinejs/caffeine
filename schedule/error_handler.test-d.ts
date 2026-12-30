import { token } from '@caffeinejs/di'

import { Cron, ScheduledJobs } from './decorators.js'
import { JobErrorHandler, OnJobError, UseJobErrorHandler } from './error_handler.js'
import type { ScheduledRun } from './scheduler.js'

/** What the error handler decorators take and where they go. Only the types check it: `npm run test:typecheck`. */

class ErrA extends Error {
  readonly a = true
}

class ErrB extends Error {
  readonly b = true
}

class Alerts {
  send(_error: Error): void {
    /* Only the types are checked. */
  }
}

@JobErrorHandler(ErrA)
class ForOne {
  handle(_run: ScheduledRun, error: ErrA): void {
    void error.a
  }
}

@JobErrorHandler([ErrA, ErrB], [Alerts])
class ForTwo {
  constructor(private readonly alerts: Alerts) {}

  async handle(_run: ScheduledRun, error: ErrA | ErrB): Promise<void> {
    this.alerts.send(error)
  }
}

@JobErrorHandler(Error)
class ForAll {
  handle(): void {
    /* Only the types are checked. */
  }
}

const Named = token<JobErrorHandler<ErrA>>(Symbol('handler'))

@UseJobErrorHandler(ForOne, ForTwo, Named)
@ScheduledJobs()
class Jobs {
  @UseJobErrorHandler(ForAll, Named)
  @Cron('a', '0 3 * * *')
  run(): void {}

  @OnJobError(ErrA, ErrB)
  two(_run: ScheduledRun, _error: ErrA | ErrB): void {}

  @OnJobError(Error)
  all(): void {}
}

// @ts-expect-error — the handler takes fewer errors than it declares.
@JobErrorHandler([ErrA, ErrB])
class Narrow {
  handle(_run: ScheduledRun, _error: ErrA): void {
    /* Only the types are checked. */
  }
}

// @ts-expect-error — a handler receives the run first.
@JobErrorHandler(ErrA)
class WithoutRun {
  handle(_error: ErrA): void {
    /* Only the types are checked. */
  }
}

// @ts-expect-error — a handler needs a `handle`.
@JobErrorHandler(ErrA)
class WithoutHandle {}

// @ts-expect-error — the constructor needs a dependency that is not given.
@JobErrorHandler(ErrA)
class WithoutDependency {
  constructor(readonly alerts: Alerts) {}

  handle(): void {
    /* Only the types are checked. */
  }
}

// @ts-expect-error — a handler returns nothing.
@JobErrorHandler(ErrA)
class Returning {
  handle(): number {
    return 1
  }
}

class Refused {
  // @ts-expect-error — the method takes fewer errors than it declares.
  @OnJobError(ErrA, ErrB)
  narrow(_run: ScheduledRun, _error: ErrA): void {}

  // @ts-expect-error — the method receives the run first.
  @OnJobError(ErrA)
  withoutRun(_error: ErrA): void {}

  // @ts-expect-error — the method returns nothing.
  @OnJobError(ErrA)
  value(): number {
    return 1
  }

  // @ts-expect-error — an error class is required.
  @OnJobError()
  none(): void {}
}

class NotAHandler {}

// @ts-expect-error — the class is not a handler.
@UseJobErrorHandler(NotAHandler)
class Attached {}

void Jobs
void Narrow
void WithoutRun
void WithoutHandle
void WithoutDependency
void Returning
void Refused
void Attached
