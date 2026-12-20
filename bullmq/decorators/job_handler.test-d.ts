import type { Job } from 'bullmq'

import { event, job, queue, type JobOf } from '../contract.js'
import { JobHandler } from './index.js'

/** A handler takes its job's data and returns its result. Only the types check it: `npm run test:typecheck`. */

const Emails = queue(
  'emails',
  {
    welcome: job<{ userID: string }>(),
    digest: job<{ day: string }, number>(),
  },
  { events: { sent: event<{ to: string }>() } },
)

class Handlers {
  @JobHandler(Emails.jobs.welcome)
  async welcome(job: JobOf<typeof Emails.jobs.welcome>, _token?: string, _signal?: AbortSignal): Promise<void> {
    void job.data.userID
  }

  @JobHandler(Emails.jobs.digest)
  digest(job: JobOf<typeof Emails.jobs.digest>): number {
    return job.data.day.length
  }

  @JobHandler(Emails.jobs.digest)
  untyped(_job: Job): number {
    return 1
  }

  // @ts-expect-error — that is the data of `digest`.
  @JobHandler(Emails.jobs.welcome)
  wrongData(_job: JobOf<typeof Emails.jobs.digest>): void {}

  // @ts-expect-error — `digest` returns a number.
  @JobHandler(Emails.jobs.digest)
  async wrongResult(_job: JobOf<typeof Emails.jobs.digest>): Promise<string> {
    return 'done'
  }

  // @ts-expect-error — `digest` returns a number, not nothing.
  @JobHandler(Emails.jobs.digest)
  noResult(_job: JobOf<typeof Emails.jobs.digest>): void {}

  // @ts-expect-error — an event is not a job.
  @JobHandler(Emails.events.sent)
  eventAsJob(_job: JobOf<typeof Emails.jobs.welcome>): void {}

  // @ts-expect-error — an instance handles a job, not its class.
  @JobHandler(Emails.jobs.welcome)
  static onClass(_job: JobOf<typeof Emails.jobs.welcome>): void {}

  // @ts-expect-error — the dispatcher cannot reach a private method.
  @JobHandler(Emails.jobs.welcome)
  #hidden(_job: JobOf<typeof Emails.jobs.welcome>): void {}

  hide(job: JobOf<typeof Emails.jobs.welcome>): void {
    this.#hidden(job)
  }
}
void Handlers
