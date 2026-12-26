import type { KafkaMessage } from '../config.js'
import { ErrKafkaNackExhausted, ErrKafkaSend, ErrKafkaStreamEnded } from '../errors.js'

/**
 * What each `@platformatic/kafka` consumer of an instance carries as its `context` option. The library hands it back on
 * its `plt:kafka` diagnostics events, as `client.context`.
 */
export class KafkaClientOwner {
  readonly instance: string
  /** The Kafka consumer group of the consumer. */
  readonly groupID: string

  constructor(instance: string, groupID: string) {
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

/**
 * How much of a failure's error the instance's log lines keep. `minimal`: its type and code only (and the message of
 * the few errors this package writes from topics and counts), so no record data. `message` (default): the message too,
 * which may quote a record. `debug`: the stack and the cause chain too.
 */
export type KafkaErrorDetail = 'minimal' | 'message' | 'debug'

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
export function errorType(error: unknown): string {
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
 * What a log line keeps of an error, as a plain object whatever serializers the application logger has:
 * `type` is the error's non-empty string `name`, else `_OTHER`; `code` is there only when it is a string.
 */
export function errorView(error: unknown, detail: KafkaErrorDetail): unknown {
  return viewOf(error, detail, 0)
}

/** The level an instance runs with: `message` when unset, `minimal` for anything not a level. */
export function resolveErrorDetail(detail: KafkaErrorDetail | undefined): KafkaErrorDetail {
  if (detail === undefined) {
    return 'message'
  }

  return detail === 'message' || detail === 'debug' ? detail : 'minimal'
}
