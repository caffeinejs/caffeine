import { AsyncResource } from 'node:async_hooks'
import { finished } from 'node:stream/promises'

import {
  type CallbackWithPromise,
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
import {
  type KafkaSendContext,
  type KafkaSendRecord,
  sendChannel,
  traced,
  writeChannel,
} from './observability/observability.js'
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

// The async context of the write that gave a stream record; `null` when it was not captured.
type Written = AsyncResource | null

// The library's stream, sending each batch through `send` while `producer` is the KafkaProducer's library producer.
// Each record it takes leaves its writer's context in `written`, in write order: the library buffers and sends the
// records in that order, so a batch of `n` records takes the next `n` contexts.
class BatchStream extends ProducerStream<string, unknown, string, KafkaHeaderValue | undefined> {
  readonly #written: Written[]

  constructor(owner: () => LibraryProducer, send: BatchSend, options: LibraryStreamOptions, written: Written[]) {
    super({ send, owner } as unknown as LibraryProducer, options)
    this.#written = written
  }

  override write(
    chunk: unknown,
    encoding?: BufferEncoding | ((error: Error | null | undefined) => void),
    callback?: (error: Error | null | undefined) => void,
  ): boolean {
    this.#remember(chunk)
    return super.write(chunk, encoding as BufferEncoding, callback)
  }

  override end(chunk?: unknown, encoding?: BufferEncoding | (() => void), callback?: () => void): this {
    if (typeof chunk !== 'function') {
      this.#remember(chunk)
    }
    return super.end(chunk, encoding as BufferEncoding, callback)
  }

  // Only for a record the stream takes, before it can start a batch: a write after the end, or of nothing, is not.
  #remember(chunk: unknown): void {
    if (chunk !== undefined && chunk !== null && !this.writableEnded && !this.destroyed) {
      this.#written.push(writeChannel.hasSubscribers ? new AsyncResource('KafkaProducerWrite') : null)
    }
  }

  override get producer(): LibraryProducer {
    return (super.producer as unknown as { owner: () => LibraryProducer }).owner()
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
   * {@link ErrKafkaSend}, which `onSendError` is told. A failed batch destroys the stream with that error and the
   * records it still held are not sent, so listen for `error` or use `pipeline()`. {@link KafkaProducer.close} ends
   * the streams still open; the stream is not counted in `producer().streamsCount`.
   *
   * @throws UserError (the library's) under `client.strict` for an option the library refuses.
   */
  asStream(options: KafkaProducerStreamOptions = {}): LibraryStream {
    const { highWaterMark, batchSize, batchTime, reportMode, ...settings } = options
    const converted = withoutUnset({
      ...produceOptions(settings),
      highWaterMark,
      batchSize,
      batchTime: millis(batchTime),
      reportMode,
    })
    this.producer()[kValidateOptions](converted, producerStreamOptionsValidator, '/options')
    const written: Written[] = []
    const stream = new BatchStream(
      () => this.producer(),
      (sendOptions, callback) => {
        const { messages, ...rest } = sendOptions
        this.#send(messages as KafkaOutboundMessage[], rest, written.splice(0, messages.length)).then(
          result => callback(null, result),
          (error: Error) => callback(error),
        )
      },
      converted,
      written,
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

  async #send(
    records: KafkaOutboundMessage[],
    options: LibraryProduceOptions,
    written?: readonly Written[],
  ): Promise<ProduceResult> {
    try {
      return await this.#publish(records, messages => this.producer().send({ messages, ...options }), written)
    } catch (error) {
      const failure = new ErrKafkaSend(records, sendFailure(error), { cause: error })
      this.#report(failure)
      throw failure
    }
  }

  // Sends the records inside the `send` channel. A subscriber sees one view per record, which can read the record
  // as given and add a header, and, for a stream's records, run code in the context each was written in (`written`):
  // the producer gets private copies, so the caller's records and header objects stay as they were.
  async #publish(
    records: readonly KafkaOutboundMessage[],
    send: (records: KafkaOutboundMessage[]) => Promise<ProduceResult>,
    written?: readonly Written[],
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
      if (written !== undefined) {
        const resource = written[index] ?? null
        const run = resource === null ? null : <T>(fn: () => T): T => resource.runInAsyncScope(fn)
        Object.defineProperty(view, 'written', { value: run, enumerable: true })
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
   * created; a stream opened before it settles is ended too. A stream whose last batch fails does not stop the
   * producers from closing: the first error is rethrown.
   */
  async close(): Promise<void> {
    let failure: { error: unknown } | undefined
    const ended = new Set<LibraryStream>()
    // Until nothing is left: a stream opened while the streams end or the producers close is ended in turn, and the
    // producer its last batch opens is closed.
    for (;;) {
      const streams = [...this.#streams].filter(stream => !stream.destroyed && !ended.has(stream))
      if (streams.length > 0) {
        const done = streams.map(stream => finished(stream))
        for (const stream of streams) {
          ended.add(stream)
          if (!stream.writableEnded) {
            stream.end()
          }
        }
        for (const outcome of await Promise.allSettled(done)) {
          if (outcome.status === 'rejected') {
            failure ??= { error: outcome.reason }
          }
        }
        continue
      }
      const producers = [this.#producer, this.#bytesProducer].filter(producer => producer !== undefined)
      if (producers.length === 0) {
        break
      }
      this.#producer = undefined
      this.#bytesProducer = undefined
      for (const producer of producers) {
        try {
          await producer.close()
        } catch (error) {
          failure ??= { error }
        }
      }
    }
    if (failure !== undefined) {
      throw failure.error
    }
  }
}
