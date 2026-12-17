import { noopSerializer } from '@platformatic/kafka'

import { sendFailure } from './clients.js'
import type { KafkaHeaderValue, KafkaOutboundMessage, KafkaSerializers, ProducerClient } from './config.js'
import { ErrKafkaSend } from './errors.js'
import { type KafkaSendContext, type KafkaSendRecord, sendChannel, traced } from './observability/observability.js'
import type { KafkaRuntime } from './runtime.js'
import { kSend, kSendBytes } from './symbols.js'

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
   * Its sends are neither wrapped in {@link ErrKafkaSend} nor reported to `onSendError`.
   */
  producer(): ProducerClient {
    this.#producer ??= this.#runtime.clients.createProducer(this.#runtime.config, this.#runtime.name)
    return this.#producer
  }

  /**
   * Sends a single value to a topic.
   *
   * @throws ErrKafkaSend when the send fails, with the record built from the arguments.
   */
  async send<Value = unknown>(topic: string, value: Value, options: SendOptions = {}): Promise<void> {
    await this.#send([{ topic, value, key: options.key, headers: options.headers, partition: options.partition }])
  }

  /**
   * Sends a fully-formed message.
   *
   * @throws ErrKafkaSend when the send fails, with the message given.
   */
  async sendMessage<Value = unknown>(message: KafkaOutboundMessage<Value>): Promise<void> {
    await this.#send([message])
  }

  /**
   * Sends a batch of messages in one call; the producer sends each partition leader's records in its own request.
   *
   * @throws ErrKafkaSend when the send fails, with every message given, in order: some may have been written.
   */
  async sendBatch(messages: KafkaOutboundMessage[]): Promise<void> {
    if (messages.length === 0) {
      return
    }
    await this.#send([...messages])
  }

  // Sends a record as given, unwrapped and unreported. Internal: the engine forwards a retry or dead letter this way
  // when it has no bytes to forward, and reports a failure itself.
  async [kSend](message: KafkaOutboundMessage): Promise<void> {
    await this.#publish([message], messages =>
      this.producer().send({ messages, acks: this.#runtime.config.producer.acks }),
    )
  }

  async #send(records: KafkaOutboundMessage[]): Promise<void> {
    try {
      await this.#publish(records, messages =>
        this.producer().send({ messages, acks: this.#runtime.config.producer.acks }),
      )
    } catch (error) {
      const failure = new ErrKafkaSend(records, sendFailure(error), { cause: error })
      this.#report(failure)
      throw failure
    }
  }

  // Sends the records inside the `send` channel. A subscriber sees one view per record, which can read the record
  // as given and add a header: the producer gets private copies, so the caller's records and header objects stay as
  // they were.
  async #publish(
    records: readonly KafkaOutboundMessage[],
    send: (records: KafkaOutboundMessage[]) => Promise<unknown>,
  ): Promise<void> {
    if (!sendChannel.hasSubscribers) {
      await send([...records])
      return
    }
    const copies = records.map(record => ({
      ...record,
      headers: new Map<string, KafkaHeaderValue | undefined>(
        record.headers instanceof Map ? record.headers : Object.entries(record.headers ?? {}),
      ),
    }))
    const views = copies.map((copy, index): KafkaSendRecord => {
      const view = {
        topic: copy.topic,
        setHeader: (name: string, value: KafkaHeaderValue): void => {
          copy.headers.set(name, typeof value === 'string' ? value : Buffer.from(value))
        },
      }
      Object.defineProperty(view, 'message', { value: records[index], enumerable: false })
      return Object.freeze(view) as KafkaSendRecord
    })
    const ctx: KafkaSendContext = { instance: this.#runtime.name, records: Object.freeze(views) }
    await traced(
      sendChannel,
      () => ctx,
      async () => {
        await send(copies)
      },
    )
  }

  // The hook only observes: neither its throw nor its rejection reaches the caller or the process.
  #report(failure: ErrKafkaSend): void {
    const { onSendError } = this.#runtime.config
    if (onSendError === undefined) {
      return
    }
    try {
      const result: unknown = onSendError(failure)
      Promise.resolve(result).catch(() => undefined)
    } catch {
      // Ignored: see above.
    }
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
    this.#bytesProducer ??= this.#runtime.clients.createProducer(
      {
        ...config,
        serializers: { ...config.serializers, key: noopSerializer, value: noopSerializer } as KafkaSerializers,
      },
      this.#runtime.name,
    )
    const producer = this.#bytesProducer
    await this.#publish([message as unknown as KafkaOutboundMessage], messages =>
      producer.send({ messages, acks: config.producer.acks }),
    )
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
