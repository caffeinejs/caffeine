import { AsyncLocalStorage } from 'node:async_hooks'
import { finished } from 'node:stream/promises'

import {
  type CallbackWithPromise,
  defaultProducerStreamOptions,
  kValidateOptions,
  noopSerializer,
  producerSendsChannel,
  type ProduceOptions,
  type ProduceResult,
  ProducerStream,
  producerStreamOptionsValidator,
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
import { writeHeaders } from './header_mapper.js'
import type { KafkaRuntime } from './runtime.js'
import { kSend, kSendBytes } from './symbols.js'

/** What {@link KafkaProducer.send} takes besides the topic and the value: the rest of the record, and the send's settings. */
export type SendOptions<HeaderValue = KafkaHeaderValue, Key = string> = Omit<
  KafkaOutboundMessage<unknown, HeaderValue, Key>,
  'topic' | 'value'
> &
  KafkaProduceOptions

type LibraryProduceOptions = ProduceOptions<string, unknown, string, KafkaHeaderValue | undefined>
type LibraryStream = ProducerStream<string, unknown, string, KafkaHeaderValue | undefined>

// What the library's producer gets. A tracer writes its headers in place, only a plain object carries them, and
// `@platformatic/kafka-opentelemetry` throws on a null key: under one, the producer gets copies, so the caller's
// records and header objects stay as they were.
function outbound(records: readonly KafkaOutboundMessage[]): KafkaOutboundMessage[] {
  if (!producerSendsChannel.start.hasSubscribers) {
    return [...records]
  }
  return records.map(record => ({
    ...record,
    key: record.key ?? undefined,
    headers: record.headers instanceof Map ? Object.fromEntries(record.headers) : { ...record.headers },
  }))
}

/**
 * Sends records to one Kafka instance, with its producer settings unless a send overrides them. A send that fails
 * rejects with {@link ErrKafkaSend}.
 */
export class KafkaProducer<HeaderValue = KafkaHeaderValue, Key = string> {
  readonly #runtime: KafkaRuntime
  readonly #streams = new Set<LibraryStream>()
  #producer?: LibraryProducer
  #bytesProducer?: LibraryProducer

  constructor(runtime: KafkaRuntime) {
    this.#runtime = runtime
  }

  /**
   * The `@platformatic/kafka` producer, for what this class does not wrap; the header mapper does not run on it. Its
   * failures are not {@link ErrKafkaSend} and do not reach `onSendError`, and closing it closes it for this class too.
   */
  producer(): LibraryProducer {
    this.#producer ??= this.#runtime.clients.createProducer(this.#runtime.config)
    return this.#producer
  }

  /**
   * Sends one value to a topic.
   *
   * @throws ErrKafkaSend when the send fails, with the record built from the arguments.
   */
  async send<Value = unknown>(
    topic: string,
    value: Value,
    options: SendOptions<HeaderValue, Key> = {},
  ): Promise<ProduceResult> {
    const { key, headers, partition, timestamp, metadata, ...settings } = options
    return this.#send([{ topic, value, key, headers, partition, timestamp, metadata }], produceOptions(settings))
  }

  /**
   * Sends one message.
   *
   * @throws ErrKafkaSend when the send fails, with the message given.
   */
  async sendMessage<Value = unknown>(
    message: KafkaOutboundMessage<Value, HeaderValue, Key>,
    options: KafkaProduceOptions = {},
  ): Promise<ProduceResult> {
    return this.#send([message], produceOptions(options))
  }

  /**
   * Sends the messages in one call. It is not atomic: when it rejects, some of them may have been written.
   *
   * @throws ErrKafkaSend when the send fails, with every message given, in order.
   */
  async sendBatch(
    messages: readonly KafkaOutboundMessage<unknown, HeaderValue, Key>[],
    options: KafkaProduceOptions = {},
  ): Promise<ProduceResult> {
    if (messages.length === 0) {
      return {}
    }
    return this.#send([...messages], produceOptions(options))
  }

  /**
   * A `Writable` that sends the records written to it in batches. A batch that fails destroys the stream, and the
   * records it still holds are not sent, so listen for `error` or use `pipeline()`.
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
    const send = (
      { messages, ...rest }: LibrarySendOptions<string, unknown, string, KafkaHeaderValue | undefined>,
      callback: CallbackWithPromise<ProduceResult>,
    ): void => {
      opened(() =>
        this.#send(messages as unknown as KafkaOutboundMessage<unknown, HeaderValue, Key>[], rest, producer),
      ).then(
        result => callback(null, result),
        (error: Error) => callback(error),
      )
    }
    // The library's stream only calls `send` on its producer, so it gets ours. `stream.producer` is still the real one.
    const stream = new ProducerStream({ send } as unknown as LibraryProducer, converted)
    Object.defineProperty(stream, 'producer', { value: producer })
    this.#streams.add(stream)
    stream.once('close', () => this.#streams.delete(stream))
    return stream
  }

  // Sends a record as given, unwrapped and unreported. Internal: the engine forwards a retry or dead letter this way
  // when it has no bytes to forward, and reports a failure itself.
  async [kSend](message: KafkaOutboundMessage): Promise<void> {
    await this.producer().send({ messages: outbound([message]) })
  }

  // The header mapper takes the application's header values, whatever their type, and gives text and bytes.
  // A stream's batch goes through the producer the stream was opened on, anything else through the current one.
  async #send(
    given: KafkaOutboundMessage<unknown, HeaderValue, Key>[],
    options: LibraryProduceOptions,
    producer?: LibraryProducer,
  ): Promise<ProduceResult> {
    const records = given as unknown as KafkaOutboundMessage[]
    try {
      const messages = outbound(writeHeaders(this.#runtime.config.headerMapper, records))
      return await (producer ?? this.producer()).send({ messages, ...options })
    } catch (error) {
      const failure = new ErrKafkaSend(records, sendFailure(error), { cause: error })
      this.#report(failure)
      throw failure
    }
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
    headers: Map<string, KafkaHeaderValue | undefined> | Record<string, KafkaHeaderValue | undefined>
  }): Promise<void> {
    const config = this.#runtime.config
    this.#bytesProducer ??= this.#runtime.clients.createProducer({
      ...config,
      serializers: { ...config.serializers, key: noopSerializer, value: noopSerializer } as KafkaSerializers,
    })
    const producer = this.#bytesProducer
    // A tombstone reaches here as undefined, which the library's strict mode refuses; null writes the same bytes.
    const record = { ...message, value: message.value ?? null } as unknown as KafkaOutboundMessage
    await producer.send({ messages: outbound([record]) })
  }

  /**
   * Sends what the open streams hold and ends them, then closes the producer. Stop what writes to a stream first: a
   * later write destroys the stream, and the records it still holds are not sent.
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
