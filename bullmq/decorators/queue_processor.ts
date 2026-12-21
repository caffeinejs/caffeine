import type { FeatureConfigureKit } from '@caffeinejs/application'
import { type Ctor, type Injection, type InjectionsFor, Injectable, Label, reflect } from '@caffeinejs/di'

import type { WorkerSettings } from '../config.js'
import type { QueueRef } from '../contract.js'
import { kProcessor } from '../symbols.js'

/** Options for {@link QueueProcessor}. */
export interface QueueProcessorOptions {
  /**
   * The worker's options, BullMQ's own, over the instance's `defaultWorkerOptions`. Its `connection`, which may be a
   * container key, wins over the queue's and the instance's.
   */
  worker?: WorkerSettings
  /** Errors that fail a job for good, whatever attempts it has left. Added to the instance's `notRetryable`. */
  notRetryable?: Ctor<Error>[]
}

/**
 * Writes a processor's options from the application configuration. It runs at start-up, once per application whose
 * BullMQ instance registers the queue, on an empty object. Name the configuration's type on the second parameter: the
 * decorator does not know which application it runs in.
 */
export type QueueProcessorConfigurer<C = unknown> = (
  options: QueueProcessorOptions,
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => void | undefined

/**
 * Marks a class as what runs a queue's jobs: one worker, which calls the class's `@JobHandler` method for each job.
 *
 * Every job of the contract needs a handler and a queue takes one processor: a second one would take jobs the first
 * one knows. Split a large queue by injecting services into its processor.
 *
 * The class is a singleton unless `@Lifetime` says otherwise. With `@Lifetime(Scopes.TRANSIENT)` each job gets an
 * instance of its own, whose `onDestroy` runs once the job ends; a failing `onDestroy` is logged and never changes
 * the job's outcome. Its `@OnJobError` methods run on that instance, but each `@OnWorkerEvent` call builds and destroys
 * an instance of its own, so keep a class with event methods a singleton. With `@JobScoped()` each job gets one
 * instance, shared with every job-scoped component the job resolves and destroyed with them when the job ends. A
 * job-scoped processor cannot declare `@OnWorkerEvent` methods, which start-up refuses. An event method cannot rely on
 * a job: some events fire inside the job that causes them, others after it has ended or with no job at all, so a
 * job-scoped component an event method's instance injects may throw `ErrOutOfScope`. Start-up refuses every other
 * scope: a request-scoped processor has no request, and a refresh would destroy a processor under a running job.
 *
 * @example
 * ```ts
 * @QueueProcessor(Emails, [Mailer], (options, { config }: Pick<FeatureConfigureKit<AppConfig>, 'config'>) => {
 *   options.worker = { concurrency: config.emails.concurrency }
 * })
 * class EmailProcessor {
 *   constructor(private readonly mailer: Mailer) {}
 *
 *   @JobHandler(Emails.jobs.welcome)
 *   async welcome(job: JobOf<typeof Emails.jobs.welcome>) {
 *     await this.mailer.send(job.data.userID)
 *   }
 * }
 * ```
 */
export function QueueProcessor<C = unknown>(
  queue: QueueRef,
  options?: QueueProcessorOptions | QueueProcessorConfigurer<C>,
): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
export function QueueProcessor<A extends unknown[], C = unknown>(
  queue: QueueRef,
  dependencies: [...InjectionsFor<A>],
  options?: QueueProcessorOptions | QueueProcessorConfigurer<C>,
): (target: Ctor<unknown, NoInfer<A>>, context: ClassDecoratorContext) => void
export function QueueProcessor(
  queue: QueueRef,
  dependenciesOrOptions: Injection[] | QueueProcessorOptions | QueueProcessorConfigurer<any> = [],
  options: QueueProcessorOptions | QueueProcessorConfigurer<any> = {},
) {
  const [dependencies, own] = Array.isArray(dependenciesOrOptions)
    ? [dependenciesOrOptions, options]
    : [[], dependenciesOrOptions]
  // The overloads have checked the list. Here it has widened to `Injection[]`, so the call is cast.
  const injectable = Injectable as (dependencies: Injection[]) => (target: Ctor, context: ClassDecoratorContext) => void

  return (target: Ctor, context: ClassDecoratorContext): void => {
    injectable(dependencies)(target, context)
    Label(kProcessor)(target, context)

    reflect.annotate(context, kProcessor, { queue, options: typeof own === 'function' ? own : { ...own } })
  }
}
