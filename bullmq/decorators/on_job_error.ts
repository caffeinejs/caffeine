import { type Annotation, createAnnotation, type Ctor } from '@caffeinejs/di'
import type { Job } from 'bullmq'

import type { OnMethod } from './on_method.js'

/**
 * Marks the method of a `@QueueProcessor` that runs when a handler of that class throws one of `types`, or a subclass
 * of one. The nearest class wins.
 *
 * It runs before BullMQ records the failure, so it can change what happens to the job:
 *
 * - returning keeps the original error, and the job fails with it as if the method were not there;
 * - throwing replaces the error. BullMQ's own errors work here: after `job.moveToDelayed(at, token)`, throw a
 *   `DelayedError` to run the job later without using an attempt.
 *
 * It cannot complete the job, so a method that returns a value does not compile. It also sees a job whose name is
 * unknown and one whose data the schema refuses.
 *
 * @example
 * ```ts
 * @OnJobError(ErrRateLimited)
 * async later(job: Job, error: ErrRateLimited, token?: string) {
 *   await job.moveToDelayed(Date.now() + error.retryAfter, token)
 *   throw new DelayedError()
 * }
 * ```
 */
export const OnJobError = createAnnotation.on('method')((...types: Ctor<Error>[]) => types, {
  static: false,
  private: false,
}) as unknown as (<T extends [Ctor<Error>, ...Ctor<Error>[]]>(
  ...types: T
) => OnMethod<[job: Job, error: InstanceType<T[number]>, token?: string], void | Promise<void>>) &
  Annotation<Ctor<Error>[], 'method'>
