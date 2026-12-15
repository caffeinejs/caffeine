import { type Annotation, createAnnotation } from '@caffeinejs/di'
import type { WorkerListener } from 'bullmq'

import type { OnMethod } from './on_method.js'

/**
 * Marks the method of a `@QueueProcessor` that listens to an event of its worker, in the process that ran the job.
 *
 * It cannot change the job: what it throws is logged. `failed` fires on every failed attempt, not only the last one.
 *
 * @example
 * ```ts
 * @OnWorkerEvent('failed')
 * failed(job: Job | undefined, error: Error) {
 *   return this.alerts.notify(job?.id, error)
 * }
 * ```
 */
export const OnWorkerEvent = createAnnotation.on('method')((event: keyof WorkerListener) => event, {
  static: false,
  private: false,
}) as unknown as (<E extends keyof WorkerListener>(event: E) => OnMethod<Parameters<WorkerListener[E]>, unknown>) &
  Annotation<keyof WorkerListener, 'method'>
