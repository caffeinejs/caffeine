import { channel, tracingChannel, type TracingChannel } from 'node:diagnostics_channel'

import type { KafkaHeaderValue, KafkaMessage, KafkaOutboundMessage } from '../config.js'
import { ErrKafkaNackExhausted, ErrKafkaSend, ErrKafkaStreamEnded } from '../errors.js'

/**
 * The `node:diagnostics_channel` names every Kafka instance in the process publishes on.
 *
 * `send` and `handle` are tracing channels: subscribe with `tracingChannel(name)` and each call publishes `start`,
 * `end`, `asyncStart` and `asyncEnd` around one context object, with `error` before `asyncEnd` when the call rejects.
 * `send` wraps each send of `KafkaProducer` (so also `KafkaContext.send`, retry-topic forwards and dead letters) and
 * each batch of `asStream()`; `handle` wraps the delivery of one record, or of one batch of a batch listener, to its
 * listeners. `failure` publishes a {@link KafkaFailure} and `lag` a {@link KafkaLagMessage}, both on plain channels.
 * Nothing is published on `write`: while it has a subscriber, an `asStream()` stream keeps the async context of each
 * write, for {@link KafkaSendRecord.written}. `instrumentKafka()` subscribes to it while it runs.
 *
 * Channels are process-wide, so every payload names the instance that published it in `instance`.
 */
export const KAFKA_CHANNELS = {
  send: 'caffeinejs:kafka:send',
  write: 'caffeinejs:kafka:write',
  handle: 'caffeinejs:kafka:handle',
  failure: 'caffeinejs:kafka:failure',
  lag: 'caffeinejs:kafka:lag',
} as const

/**
 * What each `@platformatic/kafka` client of an instance carries as its `context` option. The library hands it back on
 * its `plt:kafka` diagnostics events, as `client.context` and `connection.context`.
 */
export class KafkaClientOwner {
  readonly instance: string
  /** The Kafka consumer group of a consumer. A producer and an admin client have none. */
  readonly groupID: string | undefined

  constructor(instance: string, groupID?: string) {
    this.instance = instance
    this.groupID = groupID
  }
}

export interface KafkaRecordEvent {
  readonly instance: string
  /** The Kafka consumer group that read the record: the listener's, or its retry consumer's. */
  readonly groupID: string
  readonly topic: string
  readonly partition: number
  readonly offset: bigint
  /** Not enumerable, so a logger that prints the payload leaves the key and value out. */
  readonly record: KafkaMessage
  /**
   * The records the event is about: `[record]`, unless it is for a batch listener, whose batch it holds in offset order.
   * `record`, `topic`, `partition` and `offset` are then the first one's. Frozen, and not enumerable, as `record` is.
   */
  readonly records: readonly KafkaMessage[]
}

/**
 * Runs a function inside a context, such as OpenTelemetry's `context.with`. It must call `fn` synchronously, once,
 * and return what `fn` returns (a promise). It may do work before `fn`, and after it through the returned promise.
 */
export type KafkaDeliveryRunner = <T>(fn: () => T) => T

export interface KafkaHandleContext extends KafkaRecordEvent {
  /**
   * Runs this record's, or this batch's, delivery (the listener, retries, forwards, recovery) inside `runner`. Only
   * while `start` is published; later calls are ignored. Several runners nest, the first outermost. The record is
   * delivered once whatever a runner does: one that throws, or returns without calling `fn`, is bypassed.
   *
   * Everything the delivery starts runs inside the runner: the listeners, in-process retries and their backoffs, sends
   * through `KafkaContext.send` or `KafkaProducer`, each batch of `asStream()`, retry-topic forwards, the recoverer and
   * the dead-letter publish. Reading the record and committing it run outside.
   *
   * @example
   * const correlation = new AsyncLocalStorage<string>()
   * tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).subscribe({
   *   start(ctx) {
   *     const id = ctx.record.headers.get('x-correlation-id')?.toString() ?? crypto.randomUUID()
   *     ctx.wrap(fn => correlation.run(id, fn))
   *   },
   * })
   */
  wrap(runner: KafkaDeliveryRunner): void
  /** Set by `node:diagnostics_channel` when the delivery rejected. */
  readonly error?: unknown
}

/** One record of a send: its topic, the record as given, and a way to add a header. */
export interface KafkaSendRecord {
  readonly topic: string
  /**
   * The record as given to the send, before serialization. Read it, never change it. Not enumerable, so a logger that
   * prints the payload leaves the key and value out. A record the engine forwards to a retry or dead-letter topic has
   * the key and value it read, as bytes when it kept them.
   */
  readonly message: Readonly<Omit<KafkaOutboundMessage, 'key'>> & { readonly key?: string | Buffer | null }
  /** Sets one header on the record sent, as a trace propagator does; a header already there is replaced. Bytes are copied. */
  setHeader(name: string, value: KafkaHeaderValue): void
  /**
   * For a record an `asStream()` stream batched, runs `fn` in the async context of the `write` or `end` that gave the
   * record, which the other records of its batch may not share; `null` when the record was written while nothing
   * subscribed to the `write` channel. Absent for a record of a send, which shares the send's own context.
   */
  readonly written?: (<T>(fn: () => T) => T) | null
}

export interface KafkaSendContext {
  readonly instance: string
  /** One frozen view per record, in order, in a frozen array. */
  readonly records: readonly KafkaSendRecord[]
  /** Set by `node:diagnostics_channel` when the send rejected. */
  readonly error?: unknown
}

/**
 * Where in the pipeline a failure happened.
 *
 * - `retry`: the listener threw and the record is tried again, in place or through a retry topic.
 * - `recover`: the listener threw or nacked its last attempt, or the record was refused before the listener ran: its
 *   attempt header was invalid, its key or value could not be deserialized, or its value did not match the listener's
 *   schema; the record goes to recovery.
 * - `forward`: the retry-topic publish rejected.
 * - `dead-letter`: the built-in dead-letter publish rejected.
 * - `recoverer`: a custom recoverer rejected.
 */
export type KafkaFailureStage = 'retry' | 'recover' | 'forward' | 'dead-letter' | 'recoverer'

export interface KafkaFailure extends KafkaRecordEvent {
  readonly stage: KafkaFailureStage
  /** The strategy's 1-based attempt; 0 for a record refused before the listener ran. */
  readonly attempt: number
  readonly error: unknown
  /** True when `maxRecoveryFailures` was reached: the engine commits the record as recovered. */
  readonly capped: boolean
}

export interface KafkaPartitionLag {
  readonly topic: string
  readonly partition: number
  readonly lag: bigint
}

/**
 * How much of a failure's error the instance's log lines and spans keep. `minimal`: its type and code only (and the
 * message of the few errors this package writes from topics and counts), so no record data. `message` (default): the
 * message too, which may quote a record. `debug`: the stack and the cause chain too.
 */
export type KafkaErrorDetail = 'minimal' | 'message' | 'debug'

export interface KafkaLagMessage {
  readonly instance: string
  readonly groupID: string
  /**
   * The consumer that sampled: its group id and its number in the group, such as `orders#1`, the same for as long as
   * the instance runs. A group has one consumer per listener; each reports the partitions it owns.
   */
  readonly consumer: string
  /** Every topic the consumer reads: a topic with no partition below is one with no sample this time. */
  readonly topics: readonly string[]
  /**
   * The library's samples that are 0 or more: a partition the consumer does not own is left out. A consumer that
   * closes publishes once more with no partitions, so a gauge stops reporting its points.
   */
  readonly partitions: readonly KafkaPartitionLag[]
}

export const sendChannel = tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send)
export const writeChannel = channel(KAFKA_CHANNELS.write)
export const handleChannel = tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle)
export const failureChannel = channel(KAFKA_CHANNELS.failure)
export const lagChannel = channel(KAFKA_CHANNELS.lag)

// Runs `fn` inside the tracing channel, or bare when nobody listens: no context is built and no wrapper runs.
export function traced<C extends object, R>(
  tc: TracingChannel<C>,
  context: () => C,
  fn: (ctx: C | undefined) => Promise<R>,
): Promise<R> {
  if (!tc.hasSubscribers) {
    return fn(undefined)
  }

  const ctx = context()

  return tc.tracePromise(() => fn(ctx), ctx)
}

export function recordEvent(
  instance: string,
  groupID: string,
  record: KafkaMessage,
  records: readonly KafkaMessage[] = [record],
): KafkaRecordEvent {
  const event = { instance, groupID, topic: record.topic, partition: record.partition, offset: record.offset }

  Object.defineProperty(event, 'record', { value: record, enumerable: false })
  return Object.defineProperty(event, 'records', {
    value: Object.freeze([...records]),
    enumerable: false,
  }) as KafkaRecordEvent
}

// The deepest cause `debug` follows: the one after it is left out.
const MAX_CAUSE_DEPTH = 5

// The error's name, a bounded set in practice, or `_OTHER` when there is none.
function errorType(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name
    if (typeof name === 'string' && name.length > 0) {
      return name
    }
  }

  return '_OTHER'
}

// The text of a value, or its type tag when it has none: the `toString` of a parsed JSON answer may be data.
function textOf(value: unknown): string {
  try {
    return String(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}

function errorText(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error
    ? textOf((error as { message: unknown }).message)
    : textOf(error)
}

// The errors this package writes from topics, group ids, counts and broker error ids only, so no record data.
function isRecordFree(error: unknown): boolean {
  return error instanceof ErrKafkaSend || error instanceof ErrKafkaNackExhausted || error instanceof ErrKafkaStreamEnded
}

function viewOf(error: unknown, detail: KafkaErrorDetail, depth: number): Record<string, unknown> {
  const view: Record<string, unknown> = { type: errorType(error) }
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  if (typeof code === 'string') {
    view.code = code
  }

  if (detail === 'minimal') {
    if (isRecordFree(error)) {
      view.message = errorText(error)
    }
    return view
  }

  view.message = errorText(error)
  if (detail === 'debug' && typeof error === 'object' && error !== null) {
    const { stack, cause } = error as { stack?: unknown; cause?: unknown }
    if (typeof stack === 'string') {
      view.stack = stack
    }
    if (cause !== undefined && depth < MAX_CAUSE_DEPTH) {
      view.cause = viewOf(cause, 'debug', depth + 1)
    }
  }

  return view
}

/**
 * What a log line or a span keeps of an error, as a plain object whatever serializers the application logger has:
 * `type` is the error's non-empty string `name`, else `_OTHER`; `code` is there only when it is a string.
 */
export function errorView(error: unknown, detail: KafkaErrorDetail): unknown {
  return viewOf(error, detail, 0)
}

/** The level an instance or `instrumentKafka` runs with: `message` when unset, `minimal` for anything not a level. */
export function resolveErrorDetail(detail: KafkaErrorDetail | undefined): KafkaErrorDetail {
  if (detail === undefined) {
    return 'message'
  }

  return detail === 'message' || detail === 'debug' ? detail : 'minimal'
}
