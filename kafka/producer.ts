import { AsyncLocalStorage } from 'node:async_hooks'
import { finished } from 'node:stream/promises'

import {
  type CallbackWithPromise,
  defaultProducerStreamOptions,
  kValidateOptions,
  noopSerializer,
  type ProduceOptions,
  type ProduceResult,
  ProducerStream,
  producerStreamOptionsValidator,
  type ProducerStreamOptions,
  type SendOptions as LibrarySendOptions,
} from '@platformatic/kafka'

import { millis, produceOptions, sendFailure } from './clients.js'
import {
  type KafkaHeaderValue,
  type KafkaOutboundMessage,
  type KafkaProduceOptions,
  type KafkaProducerStreamOptions,
  type KafkaSerializers,
  type LibraryProducer,
  withoutUnset,
} from './config.js'
import { ErrKafkaSend } from './errors.js'
import { type KafkaSendContext, type KafkaSendRecord, sendChannel, traced } from './observability/observability.js'
import type { KafkaRuntime } from './runtime.js'
import { kSend, kSendBytes } from './symbols.js'

/** What {@link KafkaProducer.send} takes besides the topic and the value: the rest of the record, and the send's settings. */
export type SendOptions = Omit<KafkaOutboundMessage, 'topic' | 'value'> & KafkaProduceOptions

type LibraryProduceOptions = ProduceOptions<string, unknown, string, KafkaHeaderValue | undefined>
type LibraryStream = ProducerStream<string, unknown, string, KafkaHeaderValue | undefined>
type LibraryStreamOptions = ProducerStreamOptions<string, unknown, string, KafkaHeaderValue | undefined>
type BatchSend = (
  options: LibrarySendOptions<string, unknown, string, KafkaHeaderValue | undefined>,
  callback: CallbackWithPromise<ProduceResult>,
) => void

// The library's stream, sending each batch through `send` while `producer` is the library producer it was opened on.
class BatchStream extends ProducerStream<string, unknown, string, KafkaHeaderValue | undefined> {
  constructor(producer: LibraryProducer, send: BatchSend, options: LibraryStreamOptions) {
    super({ send, producer } as unknown as LibraryProducer, options)
  }

  override get producer(): LibraryProducer {
    return (super.producer as unknown as { producer: LibraryProducer }).producer
  }
}

/**
 * A producer of one Kafka instance. It wraps the library's `Producer`, which it creates lazily on first send, so
 * constructing the `KafkaProducer` (which happens eagerly at container init) never opens a broker connection.
 *
 * Its sends take the instance's producer settings, each one overridable per send, run inside the `send` tracing
 * channel and fail as {@link ErrKafkaSend}. What it does not wrap is reached through {@link KafkaProducer.producer}.
 */
export class KafkaProducer {
  readonly #runtime: KafkaRuntime
  readonly #streams = new Set<LibraryStream>()
  #producer?: LibraryProducer
  #bytesProducer?: LibraryProducer

  constructor(runtime: KafkaRuntime) {
    this.#runtime = runtime
  }

  /**
   * The library's producer, created on first use, for what this `KafkaProducer` does not wrap: send planning,
   * metadata and client state. Its sends take the instance's producer settings, `acks` included, and are neither
   * traced, nor wrapped in {@link ErrKafkaSend}, nor reported to `onSendError`.
   *
   * `beginTransaction()` is reachable here, and this package does not support transactions yet. Closing this producer
   * closes it for this `KafkaProducer` too.
   */
  producer(): LibraryProducer {
    this.#producer ??= this.#runtime.clients.createProducer(this.#runtime.config, this.#runtime.name)
    return this.#producer
  }

  /**
   * Sends a single value to a topic. Resolves the producer's result: under `acks` other than `none`, `offsets` holds
   * one entry per partition written, the offset of the send's first record there; under `none`, `unwritableNodes`
   * lists the broker nodes whose socket buffer was full when the request was written (with
   * `client.handleBackPressure`), which is backpressure, not a lost record. A request that fails rejects with
   * {@link ErrKafkaSend}, the library's error, which holds what was written, as its `cause`.
   *
   * @throws ErrKafkaSend when the send fails, with the record built from the arguments.
   */
  async send<Value = unknown>(topic: string, value: Value, options: SendOptions = {}): Promise<ProduceResult> {
    const { key, headers, partition, timestamp, metadata, ...settings } = options
    return this.#send([{ topic, value, key, headers, partition, timestamp, metadata }], produceOptions(settings))
  }

  /**
   * Sends a fully-formed message. Resolves the producer's result: under `acks` other than `none`, `offsets` holds
   * one entry per partition written, the offset of the send's first record there; under `none`, `unwritableNodes`
   * lists the broker nodes whose socket buffer was full when the request was written (with
   * `client.handleBackPressure`), which is backpressure, not a lost record. A request that fails rejects with
   * {@link ErrKafkaSend}, the library's error, which holds what was written, as its `cause`.
   *
   * @throws ErrKafkaSend when the send fails, with the message given.
   */
  async sendMessage<Value = unknown>(
    message: KafkaOutboundMessage<Value>,
    options: KafkaProduceOptions = {},
  ): Promise<ProduceResult> {
    return this.#send([message], produceOptions(options))
  }

  /**
   * Sends a batch of messages in one call; the producer sends each partition leader's records in its own request. An
   * empty batch sends nothing and resolves `{}`. Resolves the producer's result: under `acks` other than `none`,
   * `offsets` holds one entry per partition written, the offset of the send's first record there, not one per
   * record; under `none`, `unwritableNodes` lists the broker nodes whose socket buffer was full when the request was
   * written (with `client.handleBackPressure`), which is backpressure, not a lost record. A request that fails
   * rejects with {@link ErrKafkaSend}, the library's error, which holds what was written, as its `cause`.
   *
   * @throws ErrKafkaSend when the send fails, with every message given, in order: some may have been written.
   */
  async sendBatch(
    messages: readonly KafkaOutboundMessage[],
    options: KafkaProduceOptions = {},
  ): Promise<ProduceResult> {
    if (messages.length === 0) {
      return {}
    }
    return this.#send([...messages], produceOptions(options))
  }

  /**
   * The library's streaming send: a `Writable` that batches the records written to it and sends each batch with the
   * given settings. Each batch is sent as {@link KafkaProducer.send} sends it: traced, and failing as
   * {@link ErrKafkaSend}, which `onSendError` is told. It is sent in the async context the stream was opened in, not in
   * a writer's: under `instrumentKafka()`, its span is a child of the span active there. Open a stream that several
   * requests share outside all of them, or each record carries the trace and baggage of the one that opened it. A
   * failed batch destroys the stream with that error and the records it still held are not sent, so listen for `error`
   * or use `pipeline()`. {@link KafkaProducer.close} ends the streams still open; the stream is not counted in
   * `producer().streamsCount`.
   *
   * @throws UserError (the library's) under `client.strict` for an option the library refuses.
   */
  asStream(options: KafkaProducerStreamOptions = {}): LibraryStream {
    const { highWaterMark, batchSize, batchTime, reportMode, ...settings } = options
    const converted = withoutUnset({
      ...produceOptions(settings),
      // The library holds writers back at `highWaterMark`, 16 when unset: a larger batch would never fill.
      highWaterMark: highWaterMark ?? batchSize ?? defaultProducerStreamOptions.batchSize,
      batchSize,
      batchTime: millis(batchTime),
      reportMode,
    })
    const producer = this.producer()
    producer[kValidateOptions](converted, producerStreamOptionsValidator, '/options')
    // The library sends a batch from whichever write or timer flushes it: each runs where the stream was opened instead.
    const opened = AsyncLocalStorage.snapshot()
    const stream = new BatchStream(
      producer,
      (sendOptions, callback) => {
        const { messages, ...rest } = sendOptions
        opened(() => this.#send(messages as KafkaOutboundMessage[], rest, producer)).then(
          result => callback(null, result),
          (error: Error) => callback(error),
        )
      },
      converted,
    )
    this.#streams.add(stream)
    stream.once('close', () => this.#streams.delete(stream))
    return stream
  }

  // Sends a record as given, unwrapped and unreported. Internal: the engine forwards a retry or dead letter this way
  // when it has no bytes to forward, and reports a failure itself.
  async [kSend](message: KafkaOutboundMessage): Promise<void> {
    await this.#publish([message], messages => this.producer().send({ messages }))
  }

  // A stream's batch goes through the producer the stream was opened on, anything else through the current one.
  async #send(
    records: KafkaOutboundMessage[],
    options: LibraryProduceOptions,
    producer?: LibraryProducer,
  ): Promise<ProduceResult> {
    try {
      return await this.#publish(records, messages => (producer ?? this.producer()).send({ messages, ...options }))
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
    send: (records: KafkaOutboundMessage[]) => Promise<ProduceResult>,
  ): Promise<ProduceResult> {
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
    let result: ProduceResult = {}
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
      producer.send({ messages }),
    )
  }

  /**
   * Ends each open {@link KafkaProducer.asStream} stream, flushing what it holds, then closes the producers that were
   * created. Stop what writes to a stream first, such as a source piped into it: a write after the stream's end
   * destroys it, and the records it still holds are not sent. A stream whose last batch fails does not stop the
   * producers from closing: the first error is rethrown. What is opened or sent once it started is left alone: it gets
   * a new producer, which another `close()` closes.
   */
  async close(): Promise<void> {
    const producers = [this.#producer, this.#bytesProducer]
    this.#producer = undefined
    this.#bytesProducer = undefined

    let failure: { error: unknown } | undefined
    const open = [...this.#streams].filter(stream => !stream.destroyed)
    for (const outcome of await Promise.allSettled(open.map(stream => finished(stream.end())))) {
      if (outcome.status === 'rejected') {
        failure ??= { error: outcome.reason }
      }
    }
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
