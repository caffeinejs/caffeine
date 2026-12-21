import { Injectable } from '@caffeinejs/di'
import type { FlowProducer, QueueEvents, Worker } from 'bullmq'
import { expectTypeOf } from 'vitest'

import { event, job, queue } from './contract.js'
import { IFlowProducer, IQueue, IQueueEvents, IQueueEventsProducer, IWorker } from './tokens.js'

/**
 * Each key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

const Emails = queue('emails', { welcome: job<{ userID: string }>() }, { events: { sent: event<{ to: string }>() } })
const Media = queue('media', { resize: job<{ url: string }>() }, { events: { published: event<{ url: string }>() } })

@Injectable([
  IQueue(Emails),
  IWorker(Emails),
  IQueueEvents(Emails),
  IQueueEventsProducer(Emails),
  IFlowProducer(),
  IFlowProducer('reports'),
])
class Signup {
  constructor(
    readonly emails: IQueue<typeof Emails>,
    readonly worker: IWorker,
    readonly events: IQueueEvents,
    readonly producer: IQueueEventsProducer<typeof Emails>,
    readonly flows: IFlowProducer,
    readonly reports: IFlowProducer,
  ) {}
}
void Signup

// The types with no contract behind them are BullMQ's own.
expectTypeOf<IWorker>().toEqualTypeOf<Worker>()
expectTypeOf<IQueueEvents>().toEqualTypeOf<QueueEvents>()
expectTypeOf<IFlowProducer>().toEqualTypeOf<FlowProducer>()

// @ts-expect-error — the function is not a key: it needs its queue.
@Injectable([IQueue])
class WithoutItsQueue {
  constructor(readonly emails: IQueue<typeof Emails>) {}
}
void WithoutItsQueue

// @ts-expect-error — another contract's queue.
@Injectable([IQueue(Media)])
class WrongQueue {
  constructor(readonly emails: IQueue<typeof Emails>) {}
}
void WrongQueue

// @ts-expect-error — a worker is not a queue.
@Injectable([IWorker(Emails)])
class WrongKey {
  constructor(readonly emails: IQueue<typeof Emails>) {}
}
void WrongKey

// @ts-expect-error — queue events are not a queue.
@Injectable([IQueueEvents(Emails)])
class WrongEvents {
  constructor(readonly emails: IQueue<typeof Emails>) {}
}
void WrongEvents

// @ts-expect-error — queue events are not an events producer.
@Injectable([IQueueEvents(Emails)])
class WrongProducerKey {
  constructor(readonly producer: IQueueEventsProducer<typeof Emails>) {}
}
void WrongProducerKey

// @ts-expect-error — another contract's events producer.
@Injectable([IQueueEventsProducer(Media)])
class WrongProducerQueue {
  constructor(readonly producer: IQueueEventsProducer<typeof Emails>) {}
}
void WrongProducerQueue

declare const media: IQueueEventsProducer<typeof Media>

// @ts-expect-error — the producers of two contracts are not interchangeable.
const asEmails: IQueueEventsProducer<typeof Emails> = media
void asEmails

// An event of the same name that carries more fields.
const Receipts = queue('receipts', {}, { events: { sent: event<{ to: string; receipt: string }>() } })

// @ts-expect-error — the producer would publish `sent` without the `receipt` its listeners expect.
@Injectable([IQueueEventsProducer(Receipts)])
class WiderProducer {
  constructor(readonly producer: IQueueEventsProducer<typeof Emails>) {}
}
void WiderProducer
