import { event, job, queue } from '../contract.js'
import { OnQueueEvent } from './index.js'

/** A method takes what its event carries. Only the types check it, so `npm run test:typecheck` is the test. */

const Emails = queue('emails', { welcome: job() }, { events: { sent: event<{ to: string }>() } })

class Events {
  @OnQueueEvent('completed')
  async completed({ jobId }: { jobId: string }, _id: string): Promise<void> {
    void jobId
  }

  // @ts-expect-error — the event carries an object, not the id alone.
  @OnQueueEvent('completed')
  wrongPayload(_jobID: string): void {}

  // @ts-expect-error — the queue has no such event.
  @OnQueueEvent('finished')
  unknown(): void {}

  @OnQueueEvent(Emails.events.sent)
  sent({ to }: { to: string }, _id: string): void {
    void to
  }

  // @ts-expect-error — the event carries `to`, not `reason`.
  @OnQueueEvent(Emails.events.sent)
  wrongFields({ reason }: { reason: string }): void {
    void reason
  }

  // @ts-expect-error — a job is not an event.
  @OnQueueEvent(Emails.jobs.welcome)
  job(): void {}
}
void Events
