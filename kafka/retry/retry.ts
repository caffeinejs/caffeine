import type { Duration } from '@caffeinejs/std/duration'

import { checkPartitions, type KafkaHeaderValue, type KafkaMessage } from '../config.js'
import { ErrKafkaNackExhausted } from '../errors.js'
import { RetryHeaders } from '../symbols.js'
import { assertBackOff, delayFor, type RetryPolicy, sleep } from './error_handling.js'

/** Internal: marks the strategy {@link blockingRetry} returns, which never publishes a record. */
export const kBlocking = Symbol('@caffeinejs/kafka:blocking')

interface BlockingMarker {
  readonly policy: RetryPolicy
  readonly dispatch: RetryStrategy['dispatch']
  readonly topics: RetryStrategy['topics']
}

/** Internal: the hook a built-in strategy calls when it retries a record whose listener threw, before it waits. */
export const kRetrying = Symbol('@caffeinejs/kafka:retrying')

/**
 * A retry destination a {@link RetryStrategy} consumes from beyond the main topic: one delay tier. The engine
 * opens an isolated consumer for `topic` and auto-provisions it (with `partitions`, if given). `delay` is the
 * block-and-sleep floor a record waits before the retry consumer invokes the handler.
 */
export interface RetryTopic {
  topic: string
  delay: Duration
  partitions?: number
}

/**
 * One record's journey through a retry strategy, handed to {@link RetryStrategy.dispatch}. The listener
 * container implements it, closing over the route, message, ack mode, and `KafkaProducer`; a strategy only orchestrates
 * the primitives (invoke → classify → forward/recover → commit) without touching the engine internals.
 */
export interface RetryDelivery {
  /** The consumed record (its topic may be a retry topic; `sourceTopic` is the origin). */
  readonly message: KafkaMessage
  /** The topic this record originated on: the source of its retry topic, or `message.topic`. */
  readonly sourceTopic: string
  /** The listener's consumer group, also on a retry consumer. */
  readonly groupID: string
  /** The 1-based attempt this delivery represents (from `x-retry-attempt`, or 1 on the main topic). */
  readonly initialAttempt: number
  /** Whether the handler called `ctx.ack()` during the last {@link invoke}. */
  readonly acked: boolean
  /** Whether the handler called `ctx.nack()` during the last {@link invoke}. */
  readonly nacked: boolean
  /** The delay the handler requested via `ctx.nack(delay)`, if any. */
  readonly nackDelay?: Duration
  /**
   * Aborted when the container starts to stop, the consumer fails, or a join revokes the record's partition. A strategy
   * passes it to every wait; a wait it ends rejects, and the record stays uncommitted for redelivery.
   */
  readonly signal: AbortSignal
  /** Resets the per-attempt signal state and sets the current 1-based attempt (drives `ctx.attempt`). */
  reset(attempt: number): void
  /** Runs the handler once. Throws whatever the handler throws. */
  invoke(): Promise<void>
  /** Classifies a thrown error: `true` = retry, `false` = terminal (recover). */
  classify(error: unknown, attempt: number): boolean
  /** Blocks until the record's `x-retry-not-before` time (no-op when absent or already past). */
  sleepUntilReady(): Promise<void>
  /** Publishes this record to `topic` (a retry or dead-letter topic), stamping the journey headers. */
  forward(topic: string, headers?: Record<string, KafkaHeaderValue>): Promise<void>
  /**
   * Terminal path: reports the failure to `onFailure` and runs the resolved recoverer. Does not commit.
   *
   * Rejects when the recoverer rejects, until `maxRecoveryFailures` is reached: the record stays uncommitted, the
   * consume loop fails, and the record is redelivered.
   */
  recover(error: unknown): Promise<void>
  /**
   * Marks the record for commit after a successful handler run, honouring the ack mode (`record` marks it; `auto` and
   * `manual` do not). The container commits once the record has settled.
   */
  commitSuccess(): Promise<void>
  /**
   * Marks the record for commit after forwarding or recovery, honouring the ack mode (`auto` leaves it to autocommit).
   * The container commits once the record has settled.
   */
  commitAdvance(): Promise<void>
  /** Internal: reports that the listener threw `error` and the record is tried again. */
  [kRetrying]?(error: unknown): void
}

/**
 * The retry SPI the listener container delegates every dispatch to. A strategy declares the retry topics it needs
 * consumed and created ({@link topics}), names its dead-letter topic ({@link deadLetterTopic}) and drives one delivery
 * ({@link dispatch}).
 * Ship-with builtins: {@link blockingRetry} (in-process, the default) and {@link retryTopics} (per-level
 * non-blocking, Uber reliable-reprocessing).
 */
export interface RetryStrategy {
  /** Extra retry topics (delay tiers) a consumer group consumes + auto-creates for a source topic. Blocking returns `[]`. */
  topics(source: string, groupID: string): RetryTopic[]
  /**
   * The dead-letter topic of a consumer group for a source topic, if this strategy names one: where `deadLetter` then
   * publishes, and what the engine creates for it.
   */
  deadLetterTopic?(source: string, groupID: string): string | undefined
  /** Drives one record through the strategy. */
  dispatch(delivery: RetryDelivery): Promise<void>
}

/** Tuning for the topic-forwarding strategies ({@link retryTopics}). */
export interface RetryTopicOptions {
  /**
   * Names a retry topic for a source topic, 0-based level and consumer group. Default `${source}-${groupID}-retry-${level}`.
   *
   * Listeners of one group on one topic share the default names: a record one of them failed may be retried by
   * another, with that listener's handler and retry policy. Give each its own names to keep their retries apart.
   */
  topicNamer?: (source: string, level: number, groupID: string) => string
  /**
   * Names the dead-letter topic for a source topic and consumer group. Default `${source}-${groupID}.DLT`.
   *
   * Listeners of one group on one topic share the default name; give each its own name to keep their dead-lettered
   * records apart. Their retry topics stay shared unless `topicNamer` names them apart too.
   */
  deadLetterNamer?: (source: string, groupID: string) => string
  /** Partition count for auto-created retry topics. */
  partitions?: number
}

/**
 * In-process blocking retry: re-invokes the handler up to `attempts` times with backoff, stalling only the
 * current partition (other partitions of the same consumer keep flowing). On exhaustion — or a non-retryable
 * error — it recovers (dead-letter/custom). This is v3's behaviour and the default when `.retry(policy)` is set.
 *
 * @throws ErrKafkaInvalidDuration when the backoff `delay` or `max` is not a duration from 0ms to 2147483647ms.
 */
export function blockingRetry(policy: RetryPolicy): RetryStrategy {
  assertBackOff(policy.backoff, 'backoff')
  const attempts = Math.max(1, policy.attempts)

  async function dispatch(delivery: RetryDelivery): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      delivery.reset(attempt)

      try {
        await delivery.invoke()
      } catch (error) {
        if (delivery.classify(error, attempt) && attempt < attempts) {
          delivery[kRetrying]?.(error)
          await sleep(delayFor(policy.backoff, attempt), delivery.signal)
          continue
        }
        await delivery.recover(error)
        await delivery.commitAdvance()
        return
      }

      if (delivery.nacked) {
        if (attempt < attempts) {
          await sleep(delivery.nackDelay ?? delayFor(policy.backoff, attempt), delivery.signal)
          continue
        }
        await delivery.recover(new ErrKafkaNackExhausted(delivery.sourceTopic, attempt))
        await delivery.commitAdvance()
        return
      }

      await delivery.commitSuccess()
      return
    }
  }

  const topics = (): RetryTopic[] => []
  const strategy: RetryStrategy & { [kBlocking]: BlockingMarker } = {
    [kBlocking]: { policy, dispatch, topics },
    topics,
    dispatch,
  }
  return strategy
}

/**
 * Internal: the policy of a strategy {@link blockingRetry} returned; undefined for any other strategy, a copy of one
 * that replaced `dispatch` or `topics` included.
 */
export function blockingPolicy(strategy: RetryStrategy): RetryPolicy | undefined {
  const marker = (strategy as { [kBlocking]?: BlockingMarker })[kBlocking]
  return marker !== undefined && marker.dispatch === strategy.dispatch && marker.topics === strategy.topics
    ? marker.policy
    : undefined
}

/**
 * Non-blocking per-level retry topics (the pattern Uber documented as reliable reprocessing). A failing record
 * is published to the group's next `${source}-${groupID}-retry-N` topic — each an isolated consumer with its own escalating delay
 * tier — and the source offset advances immediately, so live traffic never blocks. Exhausting the last tier (or
 * a non-retryable error) recovers the record, as blocking retry does.
 *
 * @throws ErrKafkaInvalidDuration when the backoff `delay` or `max` is not a duration from 0ms to 2147483647ms.
 * @throws ErrKafkaInvalidOption when `partitions` is not an integer from 1 to 2147483647.
 */
export function retryTopics(policy: RetryPolicy, options: RetryTopicOptions = {}): RetryStrategy {
  assertBackOff(policy.backoff, 'backoff')
  checkPartitions(
    'retryTopics partitions',
    options.partitions,
    'Set the retryTopics partitions to an integer such as 3',
  )
  const attempts = Math.max(1, policy.attempts)
  const namer = options.topicNamer ?? ((source, level, groupID) => `${source}-${groupID}-retry-${level}`)
  const dltNamer = options.deadLetterNamer ?? ((source, groupID) => `${source}-${groupID}.DLT`)

  return {
    topics(source: string, groupID: string): RetryTopic[] {
      const list: RetryTopic[] = []
      for (let level = 0; level < attempts - 1; level++) {
        const delay = delayFor(policy.backoff, level + 1)
        list.push({ topic: namer(source, level, groupID), delay, partitions: options.partitions })
      }
      return list
    },
    deadLetterTopic: (source: string, groupID: string) => dltNamer(source, groupID),
    // Honour the not-before delay, invoke once, then forward to the next retry topic (retryable and budget
    // remaining) or recover (non-retryable or exhausted).
    async dispatch(delivery: RetryDelivery): Promise<void> {
      await delivery.sleepUntilReady()

      const attempt = delivery.initialAttempt
      delivery.reset(attempt)

      let failure: unknown
      let thrown = false
      try {
        await delivery.invoke()
        if (!delivery.nacked) {
          await delivery.commitSuccess()
          return
        }
        failure = new ErrKafkaNackExhausted(delivery.sourceTopic, attempt)
      } catch (error) {
        if (!delivery.classify(error, attempt)) {
          await delivery.recover(error)
          await delivery.commitAdvance()
          return
        }
        failure = error
        thrown = true
      }

      if (attempt < attempts) {
        if (thrown) {
          delivery[kRetrying]?.(failure)
        }
        const delay = delivery.nackDelay ?? delayFor(policy.backoff, attempt)
        const err = failure instanceof Error ? failure : new Error(String(failure))
        await delivery.forward(namer(delivery.sourceTopic, attempt - 1, delivery.groupID), {
          [RetryHeaders.ATTEMPT]: String(attempt + 1),
          [RetryHeaders.NOT_BEFORE]: String(Date.now() + Math.ceil(delay)),
          'x-exception-class': err.name,
          'x-exception-message': err.message,
        })
        await delivery.commitAdvance()
        return
      }

      await delivery.recover(failure)
      await delivery.commitAdvance()
    },
  }
}
