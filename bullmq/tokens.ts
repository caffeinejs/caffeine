import { type NamedToken, token } from '@caffeinejs/di'
import type { FlowProducer, Worker } from 'bullmq'

import type { JobDefinitions, QueueRef, QueueView } from './contract.js'
import { DEFAULT_INSTANCE, kKeys } from './symbols.js'

/** The key of a contract's queue: `dependencies: [$queue(Emails)]`, for a `TypedQueue<typeof Emails>` parameter. */
export function $queue<S extends JobDefinitions>(queue: QueueRef<S>): NamedToken<QueueView<S>> {
  return token<QueueView<S>>(queue[kKeys].queue)
}

/**
 * The key of a queue's `Worker`, to pause it, cancel a job, or run one by hand where the application starts none.
 *
 * The worker depends on its processor, so a processor takes its own worker lazily: `$i.provide($worker(Emails))`.
 */
export function $worker(queue: QueueRef): NamedToken<Worker> {
  return token<Worker>(queue[kKeys].worker)
}

/** The key of an instance's `FlowProducer`, the default instance's when left out. */
export function $flowProducer(instance: string = DEFAULT_INSTANCE): NamedToken<FlowProducer> {
  return token<FlowProducer>(Symbol.for(`@caffeinejs/bullmq:flow:${instance}`))
}
