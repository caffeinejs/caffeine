import { Injectable } from '@caffeinejs/di'
import type { FlowProducer, QueueEvents, Worker } from 'bullmq'

import { event, job, queue, type TypedQueue, type TypedQueueEventsProducer } from './contract.js'
import { $flowProducer, $queue, $queueEvents, $queueEventsProducer, $worker } from './tokens.js'

/**
 * Each key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

const Emails = queue('emails', { welcome: job<{ userID: string }>() }, { events: { sent: event<{ to: string }>() } })
const Media = queue('media', { resize: job<{ url: string }>() }, { events: { published: event<{ url: string }>() } })

@Injectable([
  $queue(Emails),
  $worker(Emails),
  $queueEvents(Emails),
  $queueEventsProducer(Emails),
  $flowProducer(),
  $flowProducer('reports'),
])
class Signup {
  constructor(
    readonly emails: TypedQueue<typeof Emails>,
    readonly worker: Worker,
    readonly events: QueueEvents,
    readonly producer: TypedQueueEventsProducer<typeof Emails>,
    readonly flows: FlowProducer,
    readonly reports: FlowProducer,
  ) {}
}
void Signup

// @ts-expect-error — another contract's queue.
@Injectable([$queue(Media)])
class WrongQueue {
  constructor(readonly emails: TypedQueue<typeof Emails>) {}
}
void WrongQueue

// @ts-expect-error — a worker is not a queue.
@Injectable([$worker(Emails)])
class WrongKey {
  constructor(readonly emails: TypedQueue<typeof Emails>) {}
}
void WrongKey

// @ts-expect-error — queue events are not a queue.
@Injectable([$queueEvents(Emails)])
class WrongEvents {
  constructor(readonly emails: TypedQueue<typeof Emails>) {}
}
void WrongEvents

// @ts-expect-error — queue events are not an events producer.
@Injectable([$queueEvents(Emails)])
class WrongProducerKey {
  constructor(readonly producer: TypedQueueEventsProducer<typeof Emails>) {}
}
void WrongProducerKey

// @ts-expect-error — another contract's events producer.
@Injectable([$queueEventsProducer(Media)])
class WrongProducerQueue {
  constructor(readonly producer: TypedQueueEventsProducer<typeof Emails>) {}
}
void WrongProducerQueue

declare const media: TypedQueueEventsProducer<typeof Media>

// @ts-expect-error — the producers of two contracts are not interchangeable.
const asEmails: TypedQueueEventsProducer<typeof Emails> = media
void asEmails

// An event of the same name that carries more fields.
const Receipts = queue('receipts', {}, { events: { sent: event<{ to: string; receipt: string }>() } })

// @ts-expect-error — the producer would publish `sent` without the `receipt` its listeners expect.
@Injectable([$queueEventsProducer(Receipts)])
class WiderProducer {
  constructor(readonly producer: TypedQueueEventsProducer<typeof Emails>) {}
}
void WiderProducer
