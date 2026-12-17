import { OnQueueEvent } from './index.js'

/** A method takes what its event carries. Only the types check it, so `npm run test:typecheck` is the test. */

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
}
void Events
