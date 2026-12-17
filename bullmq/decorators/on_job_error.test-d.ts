import type { Job } from 'bullmq'

import { OnJobError } from './index.js'

/** An error method takes the errors it names and returns nothing. Only the types check it: `npm run test:typecheck`. */

class ErrThrottled extends Error {
  readonly retryAfter = 1000
}

class ErrBounced extends Error {
  readonly address = 'a@example.com'
}

class Handlers {
  @OnJobError(ErrThrottled)
  async one(job: Job, error: ErrThrottled, token?: string): Promise<void> {
    await job.moveToDelayed(Date.now() + error.retryAfter, token)
  }

  @OnJobError(ErrThrottled, ErrBounced)
  several(_job: Job, _error: ErrThrottled | ErrBounced): void {}

  @OnJobError(Error)
  any(_job: Job, _error: Error): void {}

  // @ts-expect-error — it is called with `ErrThrottled`.
  @OnJobError(ErrThrottled)
  wrongError(_job: Job, _error: ErrBounced): void {}

  // @ts-expect-error — it is called with either error.
  @OnJobError(ErrThrottled, ErrBounced)
  missingError(_job: Job, _error: ErrBounced): void {}

  // @ts-expect-error — a returned value would read as the job's result, and it never is.
  @OnJobError(ErrThrottled)
  async returns(_job: Job, _error: ErrThrottled): Promise<string> {
    return 'done'
  }

  // @ts-expect-error — it names no error, so nothing would call it.
  @OnJobError()
  none(_job: Job, _error: Error): void {}
}
void Handlers
