import { type Ctor, type Injection, type InjectionsFor, Injectable, Label, reflect } from '@caffeinejs/di'

import type { QueueEventsConfigurer, QueueEventsSettings } from '../config.js'
import type { QueueRef } from '../contract.js'
import { kQueueEvents } from '../symbols.js'

/** Options for {@link QueueEventsHandler}. */
export interface QueueEventsHandlerOptions<C = unknown> {
  /**
   * The options of the class's own `QueueEvents`, BullMQ's own, over the queue's `queueEvents`: an object, or a function
   * that writes them from the application configuration.
   *
   * The function runs once per application, at start-up, on an empty object. The decorator does not know which
   * application it runs in, so name the configuration's type on the second parameter.
   */
  queueEvents?: QueueEventsSettings | QueueEventsConfigurer<C>
}

/**
 * Marks a class whose `@OnQueueEvent` methods listen to a queue's global events, whichever process ran the job.
 *
 * Every running instance of the application receives every event. Each class listens on a `QueueEvents` of its own, one
 * connection each, from the moment it has connected or from its `lastEventId`. Its scope works as a `@QueueProcessor`'s
 * does.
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
  options?: QueueEventsHandlerOptions<C>,
): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
export function QueueEventsHandler<A extends unknown[], C = unknown>(
  queue: QueueRef,
  dependencies: [...InjectionsFor<A>],
  options?: QueueEventsHandlerOptions<C>,
): (target: Ctor<unknown, NoInfer<A>>, context: ClassDecoratorContext) => void
export function QueueEventsHandler(
  queue: QueueRef,
  dependenciesOrOptions: Injection[] | QueueEventsHandlerOptions<any> = [],
  options: QueueEventsHandlerOptions<any> = {},
) {
  const [dependencies, own] = Array.isArray(dependenciesOrOptions)
    ? [dependenciesOrOptions, options]
    : [[], dependenciesOrOptions]
  // The overloads have checked the list. Here it has widened to `Injection[]`, so the call is cast.
  const injectable = Injectable as (dependencies: Injection[]) => (target: Ctor, context: ClassDecoratorContext) => void

  return (target: Ctor, context: ClassDecoratorContext): void => {
    injectable(dependencies)(target, context)
    Label(kQueueEvents)(target, context)

    reflect.annotate(context, kQueueEvents, { queue, ...own })
  }
}
