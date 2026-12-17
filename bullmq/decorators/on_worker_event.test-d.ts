import type { Job } from 'bullmq'

import { OnWorkerEvent } from './index.js'

/** A method takes what its event carries. Only the types check it, so `npm run test:typecheck` is the test. */

class Events {
  @OnWorkerEvent('completed')
  async completed(_job: Job, _result: unknown): Promise<void> {}

  @OnWorkerEvent('failed')
  failed(_job: Job | undefined, _error: Error): void {}

  // @ts-expect-error — a stalled job reaches `failed` as `undefined`.
  @OnWorkerEvent('failed')
  alwaysJob(_job: Job, _error: Error): void {}

  // @ts-expect-error — `drained` carries nothing.
  @OnWorkerEvent('drained')
  drained(_job: Job): void {}

  // @ts-expect-error — the worker has no such event.
  @OnWorkerEvent('finished')
  unknown(): void {}
}
void Events
