import { noopSerializer } from '@platformatic/kafka'

import type { KafkaHeaderValue, KafkaOutboundMessage, KafkaSerializers, ProducerClient } from './config.js'
import type { KafkaRuntime } from './runtime.js'
import { kSendBytes } from './symbols.js'

/** Options accepted by {@link KafkaTemplate.send}. */
export interface SendOptions {
  /** Message key (used for partitioning). */
  key?: string
  /** Message headers. */
  headers?: Record<string, KafkaHeaderValue>
  /** Explicit partition; omit to let the broker/partitioner decide. */
  partition?: number
}

/**
 * A thin producer wrapper. The underlying platformatic `Producer` is created lazily on first send, so
 * constructing the template (which happens eagerly at container init) never opens a broker connection.
 */
export class KafkaTemplate {
  readonly #runtime: KafkaRuntime
  #producer?: ProducerClient
  #bytesProducer?: ProducerClient

  constructor(runtime: KafkaRuntime) {
    this.#runtime = runtime
  }

  /**
   * The lazily-created underlying producer. Exposed for advanced use (transactions, batching, ...). A `send()` made
   * directly on it without `acks` gets the library's default: `-1` when the producer is idempotent, else `1`.
   */
  producer(): ProducerClient {
    this.#producer ??= this.#runtime.clients.createProducer(this.#runtime.config)
    return this.#producer
  }

  /** Sends a single value to a topic. */
  async send<Value = unknown>(topic: string, value: Value, options: SendOptions = {}): Promise<void> {
    await this.producer().send({
      messages: [{ topic, value, key: options.key, headers: options.headers, partition: options.partition }],
      acks: this.#runtime.config.producer.acks,
    })
  }

  /** Sends a fully-formed message. */
  async sendMessage<Value = unknown>(message: KafkaOutboundMessage<Value>): Promise<void> {
    await this.producer().send({ messages: [message], acks: this.#runtime.config.producer.acks })
  }

  /** Sends a batch of messages in a single request. */
  async sendBatch(messages: KafkaOutboundMessage[]): Promise<void> {
    if (messages.length === 0) {
      return
    }
    await this.producer().send({ messages, acks: this.#runtime.config.producer.acks })
  }

  // Sends a key and value that are already bytes, through a producer that passes them on as they are. Internal: the
  // engine forwards a record this way so a retry or dead letter keeps the bytes the broker sent.
  async [kSendBytes](message: {
    topic: string
    key?: Buffer | null
    value?: Buffer | null
    headers: Map<string, KafkaHeaderValue | undefined> | Record<string, KafkaHeaderValue>
  }): Promise<void> {
    const config = this.#runtime.config
    this.#bytesProducer ??= this.#runtime.clients.createProducer({
      ...config,
      serializers: { ...config.serializers, key: noopSerializer, value: noopSerializer } as KafkaSerializers,
    })
    await this.#bytesProducer.send({
      messages: [message as unknown as KafkaOutboundMessage],
      acks: config.producer.acks,
    })
  }

  /** Closes the underlying producers that were created. */
  async close(): Promise<void> {
    const producers = [this.#producer, this.#bytesProducer]
    this.#producer = undefined
    this.#bytesProducer = undefined

    let failure: { error: unknown } | undefined
    for (const producer of producers) {
      try {
        await producer?.close()
      } catch (error) {
        failure ??= { error }
      }
    }
    if (failure !== undefined) {
      throw failure.error
    }
  }
}
