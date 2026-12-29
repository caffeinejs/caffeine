import { type Annotation, createAnnotation } from '@caffeinejs/di'
import type { Job } from 'bullmq'

import type { JobRef } from '../contract.js'
import type { OnMethod } from './on_method.js'

/**
 * Marks the method of a `@QueueProcessor` that runs one job of its queue and returns the job's result. `signal` aborts
 * when the job is cancelled or the application stops waiting for it.
 *
 * @example
 * ```ts
 * @JobHandler(Emails.jobs.digest)
 * async digest(job: JobOf<typeof Emails.jobs.digest>, token?: string, signal?: AbortSignal): Promise<number> {
 *   return this.mailer.digest(job.data.day, { signal })
 * }
 * ```
 */
export const JobHandler = createAnnotation.on('method')((ref: JobRef<string, any, any>) => ref, {
  static: false,
  private: false,
}) as unknown as (<N extends string, D, R>(
  ref: JobRef<N, D, R>,
) => OnMethod<[job: Job<D, R, N>, token?: string, signal?: AbortSignal], R | Promise<R>>) &
  Annotation<JobRef<string, any, any>, 'method'>
