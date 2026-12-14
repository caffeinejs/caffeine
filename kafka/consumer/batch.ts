import type { KafkaMessage } from '../config.js'
import { ErrKafkaBatchRecord } from '../errors.js'
import { delayFor, type RetryPolicy, sleep } from '../retry/error_handling.js'
import { extractDeserError } from './deser.js'

/** What a batch listener receives for `@KafkaParams` `context()`: the attempt and the commit of its batch. */
export interface KafkaBatchContext {
  /** The 1-based attempt of the batch's first record. */
  readonly attempt: number
  /**
   * Commits the batch. Under `ackMode: 'record'` a handled batch is committed without it. Under `manual` it is what
   * commits the batch. Under `auto` it calls the library's commit for the last record, which does something only with
   * the listener's `autocommit: false`. After a call that failed, its `ack()` does nothing.
   */
  ack(): Promise<void>
}

/** What {@link deliverBatch} needs from the engine to run one batch. */
export interface BatchDelivery {
  readonly records: readonly KafkaMessage[]
  readonly policy: RetryPolicy
  readonly signal: AbortSignal
  invoke(records: readonly KafkaMessage[], attempt: number): Promise<void>
  classify(error: unknown, attempt: number): boolean
  /** The listener named an index its batch does not hold. */
  misnamed(index: number, records: readonly KafkaMessage[]): void
  retrying(failed: readonly KafkaMessage[], error: unknown, attempt: number): void
  /** Reports the failure once, then recovers and settles each record. */
  recover(failed: readonly KafkaMessage[], error: unknown, attempt: number): Promise<void>
  /** Settles records the listener handled: a whole call's, or (`named`) those before the record it named. */
  settle(records: readonly KafkaMessage[], named: boolean): void
}

interface Failure {
  readonly error: unknown
  // The position, in the records of the failed call, of the record the listener named; undefined for a whole batch.
  readonly index: number | undefined
}

/**
 * Runs a batch to its end: invokes the listener, retries what failed, recovers what ran out of attempts and settles
 * what was handled. A failure that names a record moves the batch's head to it and restarts the attempts there.
 */
export async function deliverBatch(d: BatchDelivery): Promise<void> {
  let rest = d.records
  let attempt = 1
  const attempts = Math.max(1, d.policy.attempts)

  while (rest.length > 0) {
    let failure: Failure | undefined
    try {
      await d.invoke(rest, attempt)
    } catch (thrown) {
      failure = { error: thrown, index: undefined }
      if (thrown instanceof ErrKafkaBatchRecord) {
        if (Number.isInteger(thrown.index) && thrown.index >= 0 && thrown.index < rest.length) {
          failure = { error: thrown.cause, index: thrown.index }
        } else {
          d.misnamed(thrown.index, rest)
          failure = { error: thrown.cause, index: undefined }
        }
      }
    }

    if (failure === undefined) {
      d.settle(rest, false)
      return
    }

    const { error, index } = failure
    if (index !== undefined && index > 0) {
      d.settle(rest.slice(0, index), true)
      rest = rest.slice(index)
      attempt = 1
    }

    const failed = index === undefined ? rest : rest.slice(0, 1)
    if (d.classify(error, attempt) && attempt < attempts) {
      d.retrying(failed, error, attempt)
      await sleep(delayFor(d.policy.backoff, attempt), d.signal)
      attempt++
      continue
    }

    await d.recover(failed, error, attempt)
    rest = rest.slice(failed.length)
    attempt = 1
    if (rest.length > 0) {
      d.signal.throwIfAborted()
    }
  }
}

/** Cuts a batch at each record that failed to deserialize; such a record is alone in its part. */
export function splitBatch(records: readonly KafkaMessage[]): KafkaMessage[][] {
  const parts: KafkaMessage[][] = []
  let run: KafkaMessage[] = []
  for (const record of records) {
    if (extractDeserError(record) === undefined) {
      run.push(record)
      continue
    }
    if (run.length > 0) {
      parts.push(run)
      run = []
    }
    parts.push([record])
  }
  if (run.length > 0) {
    parts.push(run)
  }
  return parts
}
