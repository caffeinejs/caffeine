import type { Duration } from '@caffeinejs/std/duration'
import type { ProduceResult } from '@platformatic/kafka'

import {
  checkDuration,
  type ConsumerClient,
  type ConsumerStream,
  type KafkaMessage,
  type KafkaOutboundMessage,
} from '../config.js'
import type { KafkaProducer } from '../producer.js'

/**
 * Internal key for the engine-facing ack/nack/attempt state carried on a `KafkaContext`. Kept off the
 * documented public surface so `KafkaContext` stays a single class the runtime engine can read from.
 */
export const kSignals = Symbol('@caffeinejs/kafka:context-signals')

/** Engine-facing per-dispatch state, read by the listener container to drive commit/retry. */
export interface ContextSignals {
  acked: boolean
  nacked: boolean
  nackDelay?: Duration
  attempt: number
  /** How `ack()` commits under the current ack mode; unset means the record's own `commit()`. */
  commit?: () => Promise<void>
}

/** Construction input for a {@link KafkaContext}. */
export interface KafkaContextInit {
  message: KafkaMessage
  groupID: string
  instance: string
  consumer: ConsumerClient
  stream: ConsumerStream
  producer: KafkaProducer
  /** The topic this record originated on (differs from `message.topic` on retry topics). */
  sourceTopic?: string
  /** The 1-based attempt this delivery starts at (from the retry headers, or 1 on the main topic). */
  attempt?: number
}

/**
 * Per-message operations handed to a `@KafkaListener` via the `$k.context()` picker — the Kafka counterpart of
 * the HTTP `Context`. Exposes the record's metadata, manual acknowledgement (`ack`/`nack`), and
 * producing (`send`). One instance per delivery; reused across retry attempts (its `attempt` advances).
 */
export class KafkaContext<Value = unknown> {
  readonly #message: KafkaMessage<Value>
  readonly #groupID: string
  readonly #instance: string
  readonly #consumer: ConsumerClient
  readonly #stream: ConsumerStream
  readonly #producer: KafkaProducer
  readonly #sourceTopic: string

  /** Engine-facing signal bag; not part of the documented surface (symbol-keyed). */
  readonly [kSignals]: ContextSignals = { acked: false, nacked: false, attempt: 1 }

  constructor(init: KafkaContextInit) {
    this.#message = init.message as KafkaMessage<Value>
    this.#groupID = init.groupID
    this.#instance = init.instance
    this.#consumer = init.consumer
    this.#stream = init.stream
    this.#producer = init.producer
    this.#sourceTopic = init.sourceTopic ?? init.message.topic
    this[kSignals].attempt = init.attempt ?? 1
  }

  /** The whole consumed record (headers, topic, key, value, partition, offset, commit). */
  get message(): KafkaMessage<Value> {
    return this.#message
  }

  get topic(): string {
    return this.#message.topic
  }

  /** The topic this record originated on. Equals {@link topic} on the main topic; the source on retry topics. */
  get sourceTopic(): string {
    return this.#sourceTopic
  }

  get partition(): number {
    return this.#message.partition
  }

  get offset(): bigint {
    return this.#message.offset
  }

  get key(): string | undefined {
    return this.#message.key
  }

  get value(): Value {
    return this.#message.value
  }

  get headers(): Map<string, Buffer | undefined> {
    return this.#message.headers
  }

  /**
   * The timestamp of the record as read. On a retry topic that is when the record was forwarded: the forward keeps the
   * timestamp of the record first consumed in the `x-original-timestamp` header, in epoch milliseconds.
   */
  get timestamp(): bigint {
    return this.#message.timestamp
  }

  /** The consumer group id serving this message. */
  get groupID(): string {
    return this.#groupID
  }

  /** The kafka instance name serving this message. */
  get instance(): string {
    return this.#instance
  }

  /** The 1-based delivery attempt (increments on each retry). */
  get attempt(): number {
    return this[kSignals].attempt
  }

  /** Escape hatch: the underlying consumer. */
  get consumer(): ConsumerClient {
    return this.#consumer
  }

  /** Escape hatch: the underlying message stream. */
  get stream(): ConsumerStream {
    return this.#stream
  }

  /**
   * Acknowledges this record. Under `record` and `manual` it marks the record, and the engine commits it once the
   * record and every earlier record of its partition settled; an ack after the record settled commits it only when no
   * later commit already covers it. Under `auto` it calls the library's commit. `message.commit()` bypasses all three.
   */
  async ack(): Promise<void> {
    this[kSignals].acked = true
    await (this[kSignals].commit?.() ?? this.#message.commit())
  }

  /** Alias of {@link ack}. */
  commit(): Promise<void> {
    return this.ack()
  }

  /**
   * Requests in-process re-delivery of this message, optionally after a delay.
   *
   * @throws ErrKafkaInvalidDuration when `delay` is not a duration from 0ms to 2147483647ms.
   */
  nack(delay?: Duration): void {
    checkDuration('nack delay', delay, 0, 'Pass ctx.nack() a duration such as 500 * Millisecond')
    this[kSignals].nacked = true
    this[kSignals].nackDelay = delay
  }

  /**
   * Produces a message through this instance's `KafkaProducer`, and resolves as its `send` does.
   *
   * @throws ErrKafkaSend when the send fails.
   */
  send<T = unknown>(
    topic: string,
    value: T,
    options?: Omit<KafkaOutboundMessage, 'topic' | 'value'>,
  ): Promise<ProduceResult> {
    const { key, headers, partition, timestamp, metadata } = options ?? {}
    return this.#producer.send(topic, value, { key, headers, partition, timestamp, metadata })
  }
}
