import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { ConfigSnapshot } from '@caffeinejs/application/config'
import type { AnySchema } from '@caffeinejs/application/schema'
import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaConsumerOptions, KafkaDeserializers } from '../config.js'
import { configureListener } from './registrar.js'

export interface KafkaListenerOptions {
  /** The topic, or the topics, to subscribe to. */
  topics: string | readonly string[]
  /**
   * Consumer group id; falls back to the instance's `groupId`. Listeners of one group split the partitions of a topic
   * they share: give a listener its own group to have it receive every record.
   */
  groupID?: string
  /**
   * How the library commits this listener's records under `ackMode: 'auto'`: as they are fetched (`true`, the default)
   * or on an interval, both possibly before they are handled. With `false`, `ctx.ack()` does, except on retry topics.
   */
  autocommit?: boolean | Duration
  /** This listener's deserializers, over the instance's. */
  deserializers?: KafkaDeserializers
  /**
   * How many records of one partition are handled at once; above 1, records with different keys can overtake each
   * other. Defaults to the instance's.
   */
  concurrency?: number
  /**
   * How many records the consumer may hold ahead of its commits before it stops reading. Defaults to the instance's.
   */
  maxBuffered?: number
  /**
   * Hands the method an array of records of one partition, in offset order: at most this many, or 100 with `true`. When
   * it throws, the whole batch is retried, unless the error is an `ErrKafkaBatchRecord`.
   */
  batch?: boolean | number
  /**
   * Checks each record's value before the listener runs; `tombstones: true` lets a record without a value through. A
   * refused value goes to recovery, and is logged and skipped when there is neither a recoverer nor a dead-letter
   * topic.
   */
  schema?: { value: AnySchema; tombstones?: boolean }
  /**
   * This listener's consumer settings, over the instance's key by key. The consumers of its retry topics take them too,
   * except `waitForPendingCommitsOnRebalance`.
   */
  consumer?: KafkaConsumerOptions
}

/**
 * Writes a listener's options from the application's start-up configuration. It must be synchronous, and what it throws
 * fails start-up with `ErrKafkaListenerConfiguration`.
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
 * Calls the method with each record of the given topics, or with batches of them. The class must be decorated with
 * `@KafkaHandler`.
 *
 * @example
 * ```ts
 * @KafkaListener<AppConfig>((options, { config }) => {
 *   options.topics = config.topics.orders
 * })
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
