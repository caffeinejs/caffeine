import type { Duration } from '@caffeinejs/std/duration'
import type { ProduceResult } from '@platformatic/kafka'

import {
  checkDuration,
  type ConsumerClient,
  type ConsumerStream,
  type KafkaHeaderValue,
  type KafkaMessage,
  type KafkaOutboundMessage,
} from '../config.js'
import type { KafkaProducer } from '../producer.js'

/** Key of the ack, nack and attempt state the engine reads from a `KafkaContext`. */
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
 * One record handed to a `@KafkaListener`, through the `context()` pick of `@KafkaParams`: its metadata, `ack`, `nack`
 * and `send`.
 */
export class KafkaContext<Value = unknown, HeaderValue = Buffer, Key = string> {
  readonly #message: KafkaMessage<Value, HeaderValue, Key>
  readonly #groupID: string
  readonly #instance: string
  readonly #consumer: ConsumerClient
  readonly #stream: ConsumerStream
  readonly #producer: KafkaProducer
  readonly #sourceTopic: string

  readonly [kSignals]: ContextSignals = { acked: false, nacked: false, attempt: 1 }

  constructor(init: KafkaContextInit) {
    this.#message = init.message as unknown as KafkaMessage<Value, HeaderValue, Key>
    this.#groupID = init.groupID
    this.#instance = init.instance
    this.#consumer = init.consumer
    this.#stream = init.stream
    this.#producer = init.producer
    this.#sourceTopic = init.sourceTopic ?? init.message.topic
    this[kSignals].attempt = init.attempt ?? 1
  }

  get message(): KafkaMessage<Value, HeaderValue, Key> {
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

  get key(): Key | undefined {
    return this.#message.key
  }

  get value(): Value {
    return this.#message.value
  }

  get headers(): Map<string, HeaderValue | undefined> {
    return this.#message.headers
  }

  /**
   * The timestamp of the record as read. On a retry topic that is when it was forwarded: the `x-original-timestamp`
   * header keeps the first one, in epoch milliseconds.
   */
  get timestamp(): bigint {
    return this.#message.timestamp
  }

  /** The listener's consumer group id, also on a retry topic. */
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
   * Acknowledges this record and the earlier ones of its partition. Call it instead of `message.commit()`, which can
   * commit past records that are still running.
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
   * Asks for another attempt of this record, after `delay` when given. When no attempt is left, the record goes to
   * recovery.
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
    options?: Omit<KafkaOutboundMessage<unknown, KafkaHeaderValue, Key | string>, 'topic' | 'value'>,
  ): Promise<ProduceResult> {
    const { key, headers, partition, timestamp, metadata } = options ?? {}
    return this.#producer.send(topic, value, {
      key: key as string | undefined,
      headers,
      partition,
      timestamp,
      metadata,
    })
  }
}
