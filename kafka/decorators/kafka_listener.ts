import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaDeserializers } from '../config.js'
import { configureListener } from './registrar.js'

/** Options for a `@KafkaListener` method. Either `topic` or `topics` is required. */
export interface KafkaListenerOptions {
  /** A single topic to subscribe to. */
  topic?: string
  /** Multiple topics to subscribe to. */
  topics?: string[]
  /** Consumer group id; falls back to the instance's `groupId` when omitted. */
  groupId?: string
  /**
   * The `@platformatic/kafka` autocommit of this listener's group, used only under `ackMode: 'auto'`. Unset or `true`
   * commits each fetched batch as it arrives, before its records are handled. A `Duration` of at least
   * `100 * Millisecond` commits on that interval, whatever has been handled. `false` turns autocommit off: then only
   * `ctx.ack()` commits. Every listener of a group must set the same value; otherwise, or when it is set under
   * another ack mode, start fails with `ErrKafkaGroupConflict`.
   */
  autocommit?: boolean | Duration
  /** Per-listener deserializers; runs this listener on its own consumer (overrides the instance default). */
  deserializers?: KafkaDeserializers
  /**
   * Records of one partition handled at once. Default 1: each partition in offset order, partitions in parallel. Above
   * 1, records with the same key stay in order, and a record without a key waits for every earlier record of its
   * partition and holds back later ones. Under `record` and `manual` ack modes a record is committed only once every
   * earlier record of its partition settled; under `auto` the library commits. A record that leaves for a retry topic
   * no longer holds back later records of its key. Every listener of a group must resolve to the same value.
   */
  concurrency?: number
  /**
   * Records a consumer holds ahead of its commits: read and not started, or finished while an earlier record of their
   * partition still runs. Past it the consumer stops reading, which holds back every partition it reads. Default 1024.
   * Every listener of a group must resolve to the same value.
   */
  maxBuffered?: number
}

/**
 * Marks a method as a Kafka topic listener — invoked once per message on the subscribed topic(s). The class
 * must be decorated with `@KafkaHandler`.
 *
 * ```ts
 * @KafkaListener({ topic: 'orders', groupId: 'orders-service' })
 * onOrder(message: KafkaMessage) { ... }
 * ```
 */
export function KafkaListener(options: KafkaListenerOptions) {
  const topics = options.topics ?? (options.topic !== undefined ? [options.topic] : [])

  return function (_target: Function, context: ClassMethodDecoratorContext): void {
    configureListener(context, builder => {
      builder.handler(context.name).topics(topics)
      if (options.groupId !== undefined) {
        builder.groupId(options.groupId)
      }
      if (options.autocommit !== undefined) {
        builder.autocommit(options.autocommit)
      }
      if (options.deserializers !== undefined) {
        builder.deserializers(options.deserializers)
      }
      if (options.concurrency !== undefined) {
        builder.concurrency(options.concurrency)
      }
      if (options.maxBuffered !== undefined) {
        builder.maxBuffered(options.maxBuffered)
      }
    })
  }
}
