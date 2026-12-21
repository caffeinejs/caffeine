import { noopSerializer } from '@platformatic/kafka'

import { sendFailure } from './clients.js'
import type {
  KafkaHeaderValue,
  KafkaOutboundMessage,
  KafkaSendResult,
  KafkaSerializers,
  ProducerClient,
} from './config.js'
import { ErrKafkaSend } from './errors.js'
import { type KafkaSendContext, type KafkaSendRecord, sendChannel, traced } from './observability/observability.js'
import type { KafkaRuntime } from './runtime.js'
import { kSend, kSendBytes } from './symbols.js'

/** What {@link KafkaTemplate.send} takes besides the topic and the value: the rest of the record. */
export type SendOptions = Omit<KafkaOutboundMessage, 'topic' | 'value'>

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
   * The lazily-created underlying producer, for a send this template does not wrap. Its type offers `send` and `close`
   * only. A `send()` made directly on it without `acks` gets the library's default: `-1` when the producer is
   * idempotent, else `1`.
   * Its sends are neither wrapped in {@link ErrKafkaSend} nor reported to `onSendError`.
   */
  producer(): ProducerClient {
    this.#producer ??= this.#runtime.clients.createProducer(this.#runtime.config, this.#runtime.name)
    return this.#producer
  }

  /**
   * Sends a single value to a topic, and resolves where it was written: `undefined` when the producer's `acks` is
   * `none`.
   *
   * @throws ErrKafkaSend when the send fails, with the record built from the arguments.
   */
  async send<Value = unknown>(
    topic: string,
    value: Value,
    options: SendOptions = {},
  ): Promise<KafkaSendResult | undefined> {
    const [result] = await this.#send([
      {
        topic,
        value,
        key: options.key,
        headers: options.headers,
        partition: options.partition,
        timestamp: options.timestamp,
        metadata: options.metadata,
      },
    ])
    return result
  }

  /**
   * Sends a fully-formed message, and resolves where it was written: `undefined` when the producer's `acks` is
   * `none`.
   *
   * @throws ErrKafkaSend when the send fails, with the message given.
   */
  async sendMessage<Value = unknown>(message: KafkaOutboundMessage<Value>): Promise<KafkaSendResult | undefined> {
    const [result] = await this.#send([message])
    return result
  }

  /**
   * Sends a batch of messages in one call; the producer sends each partition leader's records in its own request.
   * Resolves one entry per partition written, holding the offset of the batch's first record in that partition, not
   * one per record; none when the producer's `acks` is `none`.
   *
   * @throws ErrKafkaSend when the send fails, with every message given, in order: some may have been written.
   */
  async sendBatch(messages: readonly KafkaOutboundMessage[]): Promise<KafkaSendResult[]> {
    if (messages.length === 0) {
      return []
    }
    return this.#send([...messages])
  }

  // Sends a record as given, unwrapped and unreported. Internal: the engine forwards a retry or dead letter this way
  // when it has no bytes to forward, and reports a failure itself.
  async [kSend](message: KafkaOutboundMessage): Promise<void> {
    await this.#publish([message], messages =>
      this.producer().send({ messages, acks: this.#runtime.config.producer.acks }),
    )
  }

  async #send(records: KafkaOutboundMessage[]): Promise<KafkaSendResult[]> {
    try {
      const { offsets = [] } = await this.#publish(records, messages =>
        this.producer().send({ messages, acks: this.#runtime.config.producer.acks }),
      )
      return offsets.map(({ topic, partition, offset }) => ({ topic, partition, offset }))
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
    send: (records: KafkaOutboundMessage[]) => Promise<{ offsets?: KafkaSendResult[] }>,
  ): Promise<{ offsets?: KafkaSendResult[] }> {
    if (!sendChannel.hasSubscribers) {
      return send([...records])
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
    let result: { offsets?: KafkaSendResult[] } = {}
    await traced(
      sendChannel,
      () => ctx,
      async () => {
        result = await send(copies)
      },
    )
    return result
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
    // A tombstone reaches here as undefined, which the library's strict mode refuses; null writes the same bytes.
    await this.#publish([{ ...message, value: message.value ?? null } as unknown as KafkaOutboundMessage], messages =>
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
