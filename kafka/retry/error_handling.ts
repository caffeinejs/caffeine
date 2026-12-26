import type { AbstractCtor } from '@caffeinejs/di'
import { type Duration, MAX_TIMER_DELAY } from '@caffeinejs/std/duration'

import type { KafkaHeaderValue, KafkaMessage } from '../config.js'
import { rawOf } from '../consumer/deser.js'
import { ErrKafkaInvalidDuration } from '../errors.js'
import type { KafkaProducer } from '../producer.js'
import { kSend, kSendBytes } from '../symbols.js'

/** Backoff strategy between retry attempts. */
export type BackOff =
  | { type: 'fixed'; delay: Duration }
  | { type: 'exponential'; delay: Duration; multiplier?: number; max?: Duration }

/** A retry policy: `attempts` is the total number of tries (at least 1); `backoff` spaces them out. */
export interface RetryPolicy {
  attempts: number
  backoff?: BackOff
}

const isTimerDuration = (value: Duration): boolean => Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_DELAY

const TIMER_RANGE = 'is not a duration from 0ms to 2147483647ms'

/**
 * Checks the durations of a backoff. `option` is the path the reader set it under, such as `retry.backoff`.
 *
 * @throws ErrKafkaInvalidDuration when `delay` or `max` is not a duration from 0ms to 2147483647ms.
 */
export function assertBackOff(backoff: BackOff | undefined, option: string): void {
  if (backoff === undefined) {
    return
  }
  if (!isTimerDuration(backoff.delay)) {
    throw new ErrKafkaInvalidDuration(
      `${option}.delay`,
      backoff.delay,
      TIMER_RANGE,
      `Set ${option}.delay to a duration such as 500 * Millisecond`,
    )
  }
  if (backoff.type === 'exponential' && backoff.max !== undefined && !isTimerDuration(backoff.max)) {
    throw new ErrKafkaInvalidDuration(
      `${option}.max`,
      backoff.max,
      TIMER_RANGE,
      `Set ${option}.max to a duration such as 500 * Millisecond`,
    )
  }
}

/**
 * The delay to wait before the attempt following `attempt` (1-based). An exponential delay never exceeds `max`, nor
 * 2147483647ms when `max` is unset.
 */
export function delayFor(backoff: BackOff | undefined, attempt: number): Duration {
  if (backoff === undefined) {
    return 0
  }
  if (backoff.type === 'fixed') {
    return backoff.delay
  }
  if (backoff.delay === 0) {
    return 0
  }
  const multiplier = backoff.multiplier ?? 2
  const raw = backoff.delay * multiplier ** (attempt - 1)
  return Math.min(raw, backoff.max ?? MAX_TIMER_DELAY)
}

/**
 * Resolves after `delay` (immediately for non-positive values). Rejects with `signal.reason` once `signal` aborts, at
 * once when it already has.
 */
export function sleep(delay: Duration, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason)
  }
  if (delay <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.ceil(delay))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Decides whether a thrown error is worth retrying. `true` = retry, `false` = go straight to the recoverer. */
export type ErrorClassifier = (error: unknown, attempt: number) => boolean

/** Declarative classification config; `classifier` (if given) wins over the allow/deny lists. */
export interface ClassifierConfig {
  notRetryable?: AbstractCtor<Error>[]
  retryable?: AbstractCtor<Error>[]
  classifier?: ErrorClassifier
}

/** Builds a classifier: retry everything except `notRetryable`; if `retryable` is set, retry only those. */
export function buildClassifier(config: ClassifierConfig): ErrorClassifier {
  if (config.classifier !== undefined) {
    return config.classifier
  }
  const notRetryable = config.notRetryable ?? []
  const retryable = config.retryable

  return (error: unknown): boolean => {
    if (notRetryable.some(type => error instanceof type)) {
      return false
    }
    if (retryable !== undefined && retryable.length > 0) {
      return retryable.some(type => error instanceof type)
    }
    return true
  }
}

/** Context handed to a recoverer when retries are exhausted (or the error is not retryable). */
export interface RecoverContext {
  /**
   * The 1-based attempt that failed; 0 when the listener never ran: an invalid attempt header, a key or value that
   * could not be deserialized, or a value its schema refused.
   */
  attempt: number
  /** The topic the record was first consumed from: the source on a retry topic. */
  sourceTopic: string
  groupID: string
  instance: string
}

/**
 * Terminal handler invoked after all retries fail. Publishes to a dead-letter topic, logs, stores, etc.
 *
 * For `ErrKafkaDeserialization`, `record.value` holds bytes and the key may be `undefined`: see that error. After a
 * schema that changes its input, as a `$t` schema does, `record.value` is as the schema left it.
 */
export type KafkaRecoverer = (record: KafkaMessage, error: unknown, ctx: RecoverContext) => void | Promise<void>

/** Options for the built-in dead-letter recoverer. */
export interface DeadLetterOptions {
  /**
   * Target topic; defaults to `${sourceTopic}-${groupID}.DLT`. Naming a topic here does not have it created at
   * start-up.
   */
  topic?: (record: KafkaMessage) => string
  /** Extra headers to add, merged over the default exception headers. */
  headers?: (record: KafkaMessage, error: unknown) => Record<string, KafkaHeaderValue>
  /**
   * Adds the error's stack trace as the `x-exception-stacktrace` header. Off by default: a stack trace shows the
   * service's file paths and code to anyone who can read the dead-letter topic.
   */
  stackTrace?: boolean
}

/**
 * A recoverer that republishes the failed record to a dead-letter topic (default `${sourceTopic}-${groupID}.DLT`) via the
 * instance's {@link KafkaProducer}, stamping exception + provenance headers.
 */
export function deadLetterRecoverer(producer: KafkaProducer, options: DeadLetterOptions = {}): KafkaRecoverer {
  return async (record, error, ctx) => {
    // On a retry topic the record's own topic is the group's retry topic; the dead-letter topic and provenance track
    // the source topic, not the last retry tier, and the coordinates and the timestamp are those the first forward
    // stamped.
    const topic = options.topic?.(record) ?? `${ctx.sourceTopic}-${ctx.groupID}.DLT`
    const original = (name: string, own: string): string =>
      (record.topic !== ctx.sourceTopic ? record.headers.get(name)?.toString() : undefined) ?? own
    const err = error instanceof Error ? error : new Error(String(error))

    const headers: Record<string, KafkaHeaderValue> = {
      'x-exception-class': err.name,
      'x-exception-message': err.message,
      'x-original-topic': ctx.sourceTopic,
      'x-original-partition': original('x-original-partition', String(record.partition)),
      'x-original-offset': original('x-original-offset', String(record.offset)),
      'x-original-timestamp': original('x-original-timestamp', String(record.timestamp)),
      'x-attempts': String(ctx.attempt),
      ...(options.stackTrace === true && err.stack !== undefined ? { 'x-exception-stacktrace': err.stack } : {}),
      ...(options.headers?.(record, error) ?? {}),
    }

    // The bytes the broker sent when the record kept them, else its deserialized key and value.
    const raw = rawOf(record)
    if (raw?.captured) {
      await producer[kSendBytes]({ topic, key: raw.key, value: raw.value, headers })
    } else {
      await producer[kSend]({ topic, key: record.key, value: record.value, headers })
    }
  }
}
