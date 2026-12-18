import { Injectable } from '@caffeinejs/di'
import type { FlowProducer, QueueEvents, Worker } from 'bullmq'

import { job, queue, type TypedQueue } from './contract.js'
import { $flowProducer, $queue, $queueEvents, $worker } from './tokens.js'

/**
 * Each key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

const Emails = queue('emails', { welcome: job<{ userID: string }>() })
const Media = queue('media', { resize: job<{ url: string }>() })

@Injectable([$queue(Emails), $worker(Emails), $queueEvents(Emails), $flowProducer(), $flowProducer('reports')])
class Signup {
  constructor(
    readonly emails: TypedQueue<typeof Emails>,
    readonly worker: Worker,
    readonly events: QueueEvents,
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
