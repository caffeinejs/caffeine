import { type Annotation, createAnnotation } from '@caffeinejs/di'
import type { QueueEventsListener } from 'bullmq'

import type { EventRef } from '../contract.js'
import type { OnMethod } from './on_method.js'

/**
 * Marks the method of a `@QueueEventsHandler` that listens to one of BullMQ's `QueueEvents`. What it throws is logged.
 *
 * `failed` fires once, when the job has no attempt left. `@OnWorkerEvent('failed')` sees every attempt.
 *
 * It also takes a contract's event, whose method receives the event's fields and its id. An event of another contract
 * fails start-up.
 *
 * @example
 * ```ts
 * @OnQueueEvent('failed')
 * failed({ jobId, failedReason }: { jobId: string; failedReason: string }) { ... }
 *
 * @OnQueueEvent(Emails.events.sent)
 * sent({ to }: { to: string }, id: string) { ... }
 * ```
 */
export const OnQueueEvent = createAnnotation.on('method')(
  (event: keyof QueueEventsListener | EventRef<string, any>) => event,
  {
    static: false,
    private: false,
  },
) as unknown as (<E extends keyof QueueEventsListener>(
  event: E,
) => OnMethod<Parameters<QueueEventsListener[E]>, unknown>) &
  (<N extends string, F>(event: EventRef<N, F>) => OnMethod<[fields: F, id: string], unknown>) &
  Annotation<keyof QueueEventsListener | EventRef<string, any>, 'method'>
