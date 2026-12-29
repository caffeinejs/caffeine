import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { ConfigSnapshot } from '@caffeinejs/application/config'
import type { AnySchema } from '@caffeinejs/application/schema'
import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaConsumerOptions, KafkaDeserializers } from '../config.js'
import { configureListener } from './registrar.js'

/** Options for a `@KafkaListener` method. */
export interface KafkaListenerOptions {
  /** The topic, or the topics, to subscribe to. */
  topics: string | readonly string[]
  /**
   * Consumer group id; falls back to the instance's `groupId` when omitted.
   *
   * Each listener reads with a consumer of its own. Listeners of one group split the partitions of a topic they share:
   * each record reaches one of them, and one left without a partition receives nothing. Give a listener its own group
   * to have it receive every record. They also share that topic's retry topics, so a record one of them failed may be
   * retried by another.
   */
  groupID?: string
  /**
   * The `@platformatic/kafka` autocommit of this listener's consumer, used only under `ackMode: 'auto'`. Unset or
   * `true` commits each fetched batch as it arrives, before its records are handled. A `Duration` of at least
   * `100 * Millisecond` commits on that interval, whatever has been handled. `false` turns autocommit off: then only
   * `ctx.ack()` commits. When it is set under another ack mode, start fails with `ErrKafkaInvalidOption`.
   */
  autocommit?: boolean | Duration
  /** This listener's deserializers, over the instance's. */
  deserializers?: KafkaDeserializers
  /**
   * Records of one partition handled at once. Default 1: each partition in offset order, partitions in parallel. Above
   * 1, records with the same key stay in order, and a record without a key waits for every earlier record of its
   * partition and holds back later ones. Under `record` and `manual` ack modes a record is committed only once every
   * earlier record of its partition settled; under `auto` the library commits. A record that leaves for a retry topic
   * no longer holds back later records of its key.
   */
  concurrency?: number
  /**
   * Records a consumer holds ahead of its commits: read and not started, or finished while an earlier record of their
   * partition still runs. Past it the consumer stops reading, which holds back every partition it reads. Default 1024.
   */
  maxBuffered?: number
  /**
   * Hands the method an array of records in place of one record: the records of one partition, in offset order. A
   * number is the most records a call receives; `true` is 100. It is a maximum: a call receives what the consumer
   * already read, without waiting for more.
   *
   * One batch of a partition is handled at a time. When the method throws, the whole batch is retried, and after the
   * last attempt every record of it is recovered, those already handled included. When it throws an
   * `ErrKafkaBatchRecord`, retries start at the record the error names, and after the last attempt only that record is
   * recovered: the method is then called with the records after it. Without a dead-letter topic or a recoverer, what
   * would be recovered is logged and skipped.
   *
   * Start fails with `ErrKafkaInvalidOption` when it is not a positive integer, exceeds `maxBuffered`, or meets
   * `concurrency` above 1 or a retry strategy other than blocking retry.
   */
  batch?: boolean | number
  /**
   * Checks each record's value before the listener runs, against a `$t` schema or a Standard Schema, compiled once at
   * start.
   *
   * The listener, its `KafkaContext` and its pickers receive the schema's output in a copy of the record that is the
   * listener's own: a `$t` schema fills its defaults and converts types, as on an HTTP route. The output is never written
   * back to the record. A schema that changes its input changes the record's value, though: a `$t` schema does, even
   * when it refuses the value, so a recoverer and `onFailure` see it changed.
   *
   * A value the schema refuses, or a schema that throws, never reaches the listener and is never retried:
   * `ErrKafkaInvalidValue` goes to recovery at attempt 0 (the recoverer, or the listener's dead-letter topic with the
   * bytes the broker sent). Without either it is logged, and committed as a recovered record is under the ack mode.
   * On a batch listener each record is checked alone, and a refused one is left out of the batch and recovered in its
   * place. `send()` does not check values.
   *
   * A record whose `value` is `undefined`, as the default deserializers read a tombstone of a compacted topic, is
   * checked like any other: the schema refuses it unless it accepts `undefined`. With `tombstones: true` such a record
   * skips the schema and reaches the listener with `value` `undefined`.
   */
  schema?: { value: AnySchema; tombstones?: boolean }
  /**
   * This listener's consumer settings, over the instance's `consumer`, key by key: a key left out, or `undefined`,
   * keeps the instance's. The consumers of its retry topics take them too, except `waitForPendingCommitsOnRebalance`.
   * The instance's `client` settings are not a listener's.
   *
   * Listeners of one group may differ in them: each consumer applies its own to the partitions it reads. With the
   * `classic` protocol they must share one of `protocols`, though, and only the group's leader assigns partitions.
   *
   * Start fails with `ErrKafkaInvalidDuration`, `ErrKafkaInvalidSize` or `ErrKafkaInvalidOption`, naming the listener,
   * when a setting is out of its range once merged.
   */
  consumer?: KafkaConsumerOptions
}

/**
 * Writes a listener's options from the application configuration.
 *
 * It runs once per application, at start-up. `config` is the start-up snapshot: a later reload does not change
 * the listener. It must be synchronous. What it throws fails start-up with `ErrKafkaListenerConfiguration`.
 */
export type KafkaListenerConfigurer<C = unknown> = (
  options: Partial<KafkaListenerOptions>,
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => void | undefined

// Read field by field, so what a getter answers is kept, and with the topics copied: an options object reused and
// changed for another class must not change this listener.
function read(options: Partial<KafkaListenerOptions>) {
  const topics = options.topics
  const schema = options.schema
  const consumer = options.consumer
  return {
    topics: typeof topics === 'string' ? [topics] : [...(topics ?? [])],
    groupID: options.groupID,
    autocommit: options.autocommit,
    deserializers: options.deserializers,
    concurrency: options.concurrency,
    maxBuffered: options.maxBuffered,
    batch: options.batch,
    schema: schema === undefined ? undefined : { value: schema.value, tombstones: schema.tombstones },
    consumer: consumer === undefined ? undefined : { ...consumer },
  }
}

/**
 * Marks a method as a Kafka topic listener — invoked once per message, or once per batch with `batch`, on the
 * subscribed topic(s). The class must be decorated with `@KafkaHandler`.
 *
 * ```ts
 * @KafkaListener({ topics: 'orders', groupID: 'orders-service' })
 * onOrder(message: KafkaMessage) { ... }
 * ```
 *
 * Pass a function to take the options from the application configuration. The decorator does not know which
 * application it runs in, so name the configuration's type.
 *
 * ```ts
 * @KafkaListener<AppConfig>((o, { config }) => {
 *   o.topics = config.topics.orders
 * })
 * onOrder(message: KafkaMessage<Order>) { ... }
 * ```
 */
export function KafkaListener<C = unknown>(options: KafkaListenerOptions | KafkaListenerConfigurer<C>) {
  return function (_target: Function, context: ClassMethodDecoratorContext): void {
    const given = typeof options === 'function' ? options : read(options)

    configureListener(context, (builder, config) => {
      let own: ReturnType<typeof read>
      if (typeof given === 'function') {
        const written: Partial<KafkaListenerOptions> = {}
        given(written, { config: config as ConfigSnapshot<C> })
        own = read(written)
      } else {
        own = given
      }
      builder.handler(context.name).topics(own.topics)
      if (own.groupID !== undefined) {
        builder.groupID(own.groupID)
      }
      if (own.autocommit !== undefined) {
        builder.autocommit(own.autocommit)
      }
      if (own.deserializers !== undefined) {
        builder.deserializers(own.deserializers)
      }
      if (own.concurrency !== undefined) {
        builder.concurrency(own.concurrency)
      }
      if (own.maxBuffered !== undefined) {
        builder.maxBuffered(own.maxBuffered)
      }
      if (own.consumer !== undefined) {
        builder.consumer(own.consumer)
      }
      if (own.batch !== undefined) {
        builder.batch(own.batch)
      }
      if (own.schema !== undefined) {
        builder.schema(own.schema)
      }
    })
  }
}
