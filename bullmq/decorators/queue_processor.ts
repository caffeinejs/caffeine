import type { FeatureConfigureKit } from '@caffeinejs/application'
import { type Ctor, type Injection, type InjectionsFor, Injectable, Label, reflect } from '@caffeinejs/di'

import type { WorkerSettings } from '../config.js'
import type { QueueRef } from '../contract.js'
import { kProcessor } from '../symbols.js'

export interface QueueProcessorOptions {
  /** The worker's options, which win over the instance's `defaultWorkerOptions` and the queue's `connection`. */
  worker?: WorkerSettings
  /** Errors that fail a job for good, whatever attempts it has left. Added to the instance's `notRetryable`. */
  notRetryable?: Ctor<Error>[]
}

/**
 * Writes a processor's options from the application configuration, at start-up. Name the configuration's type on the
 * second parameter: the decorator cannot infer it.
 */
export type QueueProcessorConfigurer<C = unknown> = (
  options: QueueProcessorOptions,
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => void | undefined

/**
 * Marks a class that runs a queue's jobs, with one `@JobHandler` method for each job of the contract. It is a
 * singleton, unless `@Lifetime(Scopes.TRANSIENT)` or `@JobScoped()` gives each job an instance of its own.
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
