import { type Ctor, type InjectionsFor, Injectable, Label, reflect } from '@caffeinejs/di'

import type { QueueRef } from '../contract.js'
import { kQueueEvents } from '../symbols.js'

/**
 * Marks a class whose `@OnQueueEvent` methods listen to a queue's global events, whichever process ran the job.
 *
 * Every running instance of the application receives every event, from the moment it has connected. Its scope works as a
 * `@QueueProcessor`'s does.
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
export function QueueEventsHandler<A extends unknown[] = []>(
  queue: QueueRef,
  dependencies?: [...InjectionsFor<A>],
): (target: Ctor<unknown, NoInfer<A>>, context: ClassDecoratorContext) => void {
  return (target, context) => {
    if (dependencies === undefined) {
      Injectable()(target as Ctor<unknown, []>, context)
    } else {
      Injectable(dependencies)(target, context)
    }
    Label(kQueueEvents)(target, context)

    reflect.annotate(context, kQueueEvents, { queue })
  }
}
