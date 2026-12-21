import type { FeatureConfigureKit } from '@caffeinejs/application'
import { type Ctor, type Injection, type InjectionsFor, Injectable, Label, reflect } from '@caffeinejs/di'

import type { QueueEventsSettings } from '../config.js'
import type { QueueRef } from '../contract.js'
import { kQueueEvents } from '../symbols.js'

/** Options for {@link QueueEventsHandler}. */
export interface QueueEventsHandlerOptions {
  /**
   * The options of the class's own `QueueEvents`, BullMQ's own, over the queue's `queueEvents`. Its `connection`, which
   * may be a container key, wins over the queue's and the instance's.
   */
  queueEvents?: QueueEventsSettings
}

/**
 * Writes a queue events handler's options from the application configuration. It runs at start-up, once per
 * application whose BullMQ instance registers the queue, on an empty object. Name the configuration's type on the
 * second parameter: the decorator does not know which application it runs in.
 */
export type QueueEventsHandlerConfigurer<C = unknown> = (
  options: QueueEventsHandlerOptions,
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => void | undefined

/**
 * Marks a class whose `@OnQueueEvent` methods listen to a queue's global events, whichever process ran the job.
 *
 * Every running instance of the application receives every event. Each class listens on a `QueueEvents` of its own, one
 * connection each, from the moment it has connected or from its `lastEventId`. The class is a singleton unless
 * `@Lifetime(Scopes.TRANSIENT)` gives each event an instance of its own; start-up refuses every other scope, the job
 * scope included: a queue event has no job.
 *
 * @example
 * ```ts
 * @QueueEventsHandler(Emails, [Audit])
 * class EmailEvents {
 *   constructor(private readonly audit: Audit) {}
 *
 *   @OnQueueEvent('completed')
 *   completed({ jobId }: { jobId: string }) {
 *     return this.audit.record(jobId)
 *   }
 * }
 * ```
 */
export function QueueEventsHandler<C = unknown>(
  queue: QueueRef,
  options?: QueueEventsHandlerOptions | QueueEventsHandlerConfigurer<C>,
): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
export function QueueEventsHandler<A extends unknown[], C = unknown>(
  queue: QueueRef,
  dependencies: [...InjectionsFor<A>],
  options?: QueueEventsHandlerOptions | QueueEventsHandlerConfigurer<C>,
): (target: Ctor<unknown, NoInfer<A>>, context: ClassDecoratorContext) => void
export function QueueEventsHandler(
  queue: QueueRef,
  dependenciesOrOptions: Injection[] | QueueEventsHandlerOptions | QueueEventsHandlerConfigurer<any> = [],
  options: QueueEventsHandlerOptions | QueueEventsHandlerConfigurer<any> = {},
) {
  const [dependencies, own] = Array.isArray(dependenciesOrOptions)
    ? [dependenciesOrOptions, options]
    : [[], dependenciesOrOptions]
  // The overloads have checked the list. Here it has widened to `Injection[]`, so the call is cast.
  const injectable = Injectable as (dependencies: Injection[]) => (target: Ctor, context: ClassDecoratorContext) => void

  return (target: Ctor, context: ClassDecoratorContext): void => {
    injectable(dependencies)(target, context)
    Label(kQueueEvents)(target, context)

    reflect.annotate(context, kQueueEvents, { queue, options: typeof own === 'function' ? own : { ...own } })
  }
}
