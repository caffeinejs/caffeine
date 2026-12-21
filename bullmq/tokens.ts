import { type NamedToken, token } from '@caffeinejs/di'
import type { FlowProducer, QueueEvents, Worker } from 'bullmq'

import type { EventDefinitions, JobDefinitions, QueueEventsProducerView, QueueRef, QueueView } from './contract.js'
import { DEFAULT_INSTANCE, kKeys } from './symbols.js'

/** The type to inject a contract's queue as: `IQueue<typeof Emails>`. */
export type IQueue<Q> = Q extends QueueRef<infer S> ? QueueView<S> : never

/** The key of a contract's queue: `@Injectable([IQueue(Emails)])`, for an `IQueue<typeof Emails>` parameter. */
export function IQueue<S extends JobDefinitions>(queue: QueueRef<S>): NamedToken<QueueView<S>> {
  return token<QueueView<S>>(queue[kKeys].queue)
}

export type IWorker = Worker

/**
 * The key of a queue's `Worker`, to pause it, cancel a job, or run one by hand where the application starts none.
 *
 * The worker depends on its processor, so a processor takes its own worker lazily: `$i.provide(IWorker(Emails))`.
 */
export function IWorker(queue: QueueRef): NamedToken<Worker> {
  return token<Worker>(queue[kKeys].worker)
}

export type IQueueEvents = QueueEvents

/**
 * The key of a queue's `QueueEvents`, such as for `job.waitUntilFinished(events, ttl)`. First injection creates it and
 * starts its connection; it receives the events written from its first read of the stream on. The container closes it.
 *
 * Closing it does not end a wait: give `waitUntilFinished` a `ttl`. A `lastEventId` set on the queue applies here too:
 * the object replays from there, and a wait on a reused job id may settle with the earlier job's result. A
 * `@QueueEventsHandler` class listens on an object of its own.
 */
export function IQueueEvents(queue: QueueRef): NamedToken<QueueEvents> {
  return token<QueueEvents>(queue[kKeys].events)
}

/** The type to inject a contract's events producer as: `IQueueEventsProducer<typeof Emails>`. */
export type IQueueEventsProducer<Q> = Q extends QueueRef<any, infer E> ? QueueEventsProducerView<E> : never

/**
 * The key of a queue's `QueueEventsProducer`, which publishes the contract's custom events to the queue's listeners:
 * those already reading its events, or replaying them from a `lastEventId`. First injection creates it; the container
 * closes it. On Redis each publish trims the queue's events stream,
 * which job events share, to about `maxEvents` entries, 1000 unless given.
 */
export function IQueueEventsProducer<E extends EventDefinitions>(
  queue: QueueRef<any, E>,
): NamedToken<QueueEventsProducerView<E>> {
  return token<QueueEventsProducerView<E>>(queue[kKeys].producer)
}

export type IFlowProducer = FlowProducer

/** The key of an instance's `FlowProducer`, the default instance's when left out. */
export function IFlowProducer(instance: string = DEFAULT_INSTANCE): NamedToken<FlowProducer> {
  return token<FlowProducer>(Symbol.for(`@caffeinejs/bullmq:flow:${instance}`))
}
