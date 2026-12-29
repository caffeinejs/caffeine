import { type Annotation, createAnnotation, type Ctor } from '@caffeinejs/di'
import type { Job } from 'bullmq'

import type { OnMethod } from './on_method.js'

/**
 * Marks the method of a `@QueueProcessor` that runs when a job of that class fails with one of `types` or a subclass of
 * one. Returning keeps the error, and throwing replaces it.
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
