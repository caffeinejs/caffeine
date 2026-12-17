import { type Annotation, createAnnotation } from '@caffeinejs/di'
import type { QueueEventsListener } from 'bullmq'

import type { OnMethod } from './on_method.js'

/**
 * Marks the method of a `@QueueEventsHandler` that listens to one of BullMQ's `QueueEvents`. What it throws is logged.
 *
 * `failed` fires once, when the job has no attempt left. `@OnWorkerEvent('failed')` sees every attempt.
 *
 * @example
 * ```ts
 * @OnQueueEvent('failed')
 * failed({ jobId, failedReason }: { jobId: string; failedReason: string }) { ... }
 * ```
 */
export const OnQueueEvent = createAnnotation.on('method')((event: keyof QueueEventsListener) => event, {
  static: false,
  private: false,
}) as unknown as (<E extends keyof QueueEventsListener>(
  event: E,
) => OnMethod<Parameters<QueueEventsListener[E]>, unknown>) &
  Annotation<keyof QueueEventsListener, 'method'>
