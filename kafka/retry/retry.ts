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
 * A retry topic of a {@link RetryStrategy}. A record waits in it until the time its `x-retry-not-before` header gives,
 * whatever `delay` says.
 */
export interface RetryTopic {
  topic: string
  delay: Duration
  partitions?: number
}

/** One record on its way through a {@link RetryStrategy}, with the operations the strategy may use on it. */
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
   * Aborted when the record must stop waiting, such as when the application stops. Pass it to every wait and let the
   * rejection through.
   */
  readonly signal: AbortSignal
  /** Starts an attempt: clears the `ack` and `nack` of the last one, and sets the number `ctx.attempt` gives. */
  reset(attempt: number): void
  /** Runs the handler once. Throws whatever the handler throws. */
  invoke(): Promise<void>
  /** Classifies a thrown error: `true` = retry, `false` = terminal (recover). */
  classify(error: unknown, attempt: number): boolean
  /** Waits until a record read from a retry topic is due. */
  sleepUntilReady(): Promise<void>
  /** Publishes this record to `topic`, with headers that say where it came from. */
  forward(topic: string, headers?: Record<string, KafkaHeaderValue>): Promise<void>
  /**
   * Reports the failure and hands the record to the recoverer, without committing it. When it rejects, let the
   * rejection through and do not commit.
   */
  recover(error: unknown): Promise<void>
  /** Marks the record for commit after its handler succeeded, as the ack mode allows. */
  commitSuccess(): Promise<void>
  /** Marks the record for commit after it was forwarded or recovered, as the ack mode allows. */
  commitAdvance(): Promise<void>
  /** Internal: reports that the listener threw `error` and the record is tried again. */
  [kRetrying]?(error: unknown): void
}

/** How failed records are retried: {@link blockingRetry}, {@link retryTopics} or your own. */
export interface RetryStrategy {
  /** The retry topics of a consumer group for a source topic, each read by a consumer of its own. */
  topics(source: string, groupID: string): RetryTopic[]
  /**
   * The dead-letter topic of a consumer group for a source topic, if this strategy names one: `deadLetter` then
   * publishes to it.
   */
  deadLetterTopic?(source: string, groupID: string): string | undefined
  /** Drives one record to its commit, its forward or its recovery. */
  dispatch(delivery: RetryDelivery): Promise<void>
}

export interface RetryTopicOptions {
  /**
   * Names the retry topic of a level, counted from 0. Default `${source}-${groupID}-retry-${level}`: listeners of one
   * group on one topic share it, so one may retry a record another failed.
   */
  topicNamer?: (source: string, level: number, groupID: string) => string
  /**
   * Names the dead-letter topic. Default `${source}-${groupID}.DLT`, which listeners of one group on one topic share.
   */
  deadLetterNamer?: (source: string, groupID: string) => string
  /** Partition count for auto-created retry topics. */
  partitions?: number
}

/**
 * Retries a record in place, up to `attempts` calls in all. Once they are spent, or at once for an error that is not
 * retryable, the record goes to recovery.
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
 * Internal: the policy of a strategy {@link blockingRetry} returned, or undefined for any other, a changed copy
 * included.
 */
export function blockingPolicy(strategy: RetryStrategy): RetryPolicy | undefined {
  const marker = (strategy as { [kBlocking]?: BlockingMarker })[kBlocking]
  return marker !== undefined && marker.dispatch === strategy.dispatch && marker.topics === strategy.topics
    ? marker.policy
    : undefined
}

/**
 * Retries a record through topics of their own, `${source}-${groupID}-retry-N` by default, so that a failing record
 * does not hold back the ones after it. A retried record loses its place in the order.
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
