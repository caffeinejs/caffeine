import type { ConfigSnapshot } from '@caffeinejs/application/config'
import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaConsumerOptions, KafkaDeserializers, KafkaMessage } from '../config.js'
import { ErrKafkaListenerConfiguration } from '../errors.js'
import type { DeadLetterOptions, RetryPolicy } from '../retry/error_handling.js'
import type { RetryStrategy } from '../retry/retry.js'
import type { KafkaListenerOptions } from './kafka_listener.js'

/**
 * The frozen, read-only output of a {@link ListenerBuilder} — the shape the runtime container consumes when
 * planning consumers. Analogous to the HTTP `RouteSpec` produced by `RouteBuilder.toRoute()`.
 */
export interface ListenerSpec {
  /** Method name on the handler class to invoke for each message. */
  handlerName: string | symbol
  /** Topics this method subscribes to. */
  topics: string[]
  /**
   * Consumer group id; falls back to the instance's `groupId` when omitted.
   *
   * Each listener reads with a consumer of its own. Listeners of one group split the partitions of a topic they share:
   * each record reaches one of them, and one left without a partition receives nothing. Give a listener its own group
   * to have it receive every record. They also share that topic's retry topics, so a record one of them failed may be
   * retried by another.
   */
  groupID?: string
  /**
   * The `@platformatic/kafka` autocommit of this listener's consumer, used only under `ackMode: 'auto'`. Unset or
   * `true` commits each fetched batch as it arrives, before its records are handled. A `Duration` of at least
   * `100 * Millisecond` commits on that interval, whatever has been handled. `false` turns autocommit off: then only
   * `ctx.ack()` commits. When it is set under another ack mode, start fails with `ErrKafkaInvalidOption`.
   */
  autocommit?: boolean | Duration
  /** Ordered parameter pickers (from `@KafkaParams`); when absent the handler receives the raw message. */
  parameters?: ParameterPickOptions<KafkaMessage>[]
  /** Per-listener retry policy (from `@KafkaRetry` with a policy); becomes blocking retry. */
  retry?: RetryPolicy
  /** Per-listener retry strategy (from `@KafkaRetry` with a strategy); overrides `retry` and the instance default. */
  retryStrategy?: RetryStrategy
  /** Per-listener dead-letter config (from `@KafkaDeadLetter`); overrides the instance default. */
  deadLetter?: DeadLetterOptions | boolean
  /** This listener's deserializers, over the instance's. */
  deserializers?: KafkaDeserializers
  /**
   * Records of one partition handled at once. Default 1: each partition in offset order, partitions in parallel. Above
   * 1, records with the same key stay in order, and a record without a key waits for every earlier record of its
   * partition and holds back later ones. Under `record` and `manual` ack modes a record is committed only once every
   * earlier record of its partition settled; under `auto` the library commits. A record that leaves for a retry topic
   * no longer holds back later records of its key.
   */
  concurrency?: number
  /**
   * Records a consumer holds ahead of its commits: read and not started, or finished while an earlier record of their
   * partition still runs. Past it the consumer stops reading, which holds back every partition it reads. Default 1024.
   */
  maxBuffered?: number
  /**
   * Hands the method an array of records in place of one record: the records of one partition, in offset order. A
   * number is the most records a call receives; `true` is 100. It is a maximum: a call receives what the consumer
   * already read, without waiting for more.
   *
   * One batch of a partition is handled at a time. When the method throws, the whole batch is retried, and after the
   * last attempt every record of it is recovered, those already handled included. When it throws an
   * `ErrKafkaBatchRecord`, retries start at the record the error names, and after the last attempt only that record is
   * recovered: the method is then called with the records after it. Without a dead-letter topic or a recoverer, what
   * would be recovered is logged and skipped.
   *
   * Start fails with `ErrKafkaInvalidOption` when it is not a positive integer, exceeds `maxBuffered`, or meets
   * `concurrency` above 1 or a retry strategy other than blocking retry.
   */
  batch?: boolean | number
  /** The value schema from `@KafkaListener` `schema`; checked before the listener runs. */
  schema?: KafkaListenerOptions['schema']
  /** This listener's consumer settings, over the instance's. */
  consumer?: KafkaConsumerOptions
}

/**
 * Accumulates a single `@KafkaListener` method's configuration across the decorators applied to it, then
 * freezes it via {@link toListener}. Mirrors the HTTP `RouteBuilder` in
 * `http/decorators/registrar/routing.ts`: private fields, fluent setters returning `this`, a `to*()` freezer.
 */
export class ListenerBuilder {
  #handlerName?: string | symbol
  #topics?: string[]
  #groupID?: string
  #autocommit?: boolean | Duration
  #parameters?: ParameterPickOptions<KafkaMessage>[]
  #retry?: RetryPolicy
  #retryStrategy?: RetryStrategy
  #deadLetter?: DeadLetterOptions | boolean
  #deserializers?: KafkaDeserializers
  #concurrency?: number
  #maxBuffered?: number
  #batch?: boolean | number
  #schema?: KafkaListenerOptions['schema']
  #consumer?: KafkaConsumerOptions

  handler(handler: string | symbol): this {
    this.#handlerName = handler
    return this
  }

  topics(topics: readonly string[]): this {
    this.#topics ??= []
    this.#topics.push(...topics)
    return this
  }

  groupID(groupID: string): this {
    this.#groupID = groupID
    return this
  }

  autocommit(autocommit: boolean | Duration): this {
    this.#autocommit = autocommit
    return this
  }

  parameters(parameters: ParameterPickOptions<KafkaMessage>[]): this {
    this.#parameters ??= []
    this.#parameters.push(...parameters)
    return this
  }

  retry(policy: RetryPolicy): this {
    this.#retry = policy
    return this
  }

  retryStrategy(strategy: RetryStrategy): this {
    this.#retryStrategy = strategy
    return this
  }

  deadLetter(deadLetter: DeadLetterOptions | boolean): this {
    this.#deadLetter = deadLetter
    return this
  }

  deserializers(deserializers: KafkaDeserializers): this {
    this.#deserializers = deserializers
    return this
  }

  concurrency(concurrency: number): this {
    this.#concurrency = concurrency
    return this
  }

  maxBuffered(maxBuffered: number): this {
    this.#maxBuffered = maxBuffered
    return this
  }

  batch(batch: boolean | number): this {
    this.#batch = batch
    return this
  }

  schema(schema: NonNullable<KafkaListenerOptions['schema']>): this {
    this.#schema = schema
    return this
  }

  consumer(consumer: KafkaConsumerOptions): this {
    this.#consumer = consumer
    return this
  }

  toListener(): ListenerSpec {
    return {
      handlerName: this.#handlerName ?? '',
      topics: [...(this.#topics ?? [])],
      groupID: this.#groupID,
      autocommit: this.#autocommit,
      parameters: this.#parameters === undefined ? undefined : [...this.#parameters],
      retry: this.#retry,
      retryStrategy: this.#retryStrategy,
      deadLetter: this.#deadLetter,
      deserializers: this.#deserializers,
      concurrency: this.#concurrency,
      maxBuffered: this.#maxBuffered,
      batch: this.#batch,
      schema: this.#schema,
      consumer: this.#consumer,
    }
  }
}

/** What one decorator sets on its method's listener, given the configuration of the application it runs in. */
type ListenerMutation = (builder: ListenerBuilder, config: ConfigSnapshot<unknown>) => void

// Keyed by `context.metadata` (per decorated class), then by method name — the same WeakMap idiom the HTTP
// package uses so method decorators can accumulate before the class decorator runs.
const ListenerRegistry = new WeakMap<object, Map<string | symbol, ListenerMutation[]>>()

// Keyed by the class constructor: what `@KafkaHandler` declared, with the decorators' functions harvested when it ran.
const HandlerRegistry = new WeakMap<
  Function,
  { instance: string; listeners: ReadonlyMap<string | symbol, readonly ListenerMutation[]> }
>()

/** Records a decorator's function for a decorated method; runs nothing. Called by `@KafkaListener`/`@KafkaParams`/… */
export function configureListener(ctx: ClassMethodDecoratorContext, mut: ListenerMutation): void {
  let listeners = ListenerRegistry.get(ctx.metadata)
  if (!listeners) {
    listeners = new Map<string | symbol, ListenerMutation[]>()
    ListenerRegistry.set(ctx.metadata, listeners)
  }

  let mutations = listeners.get(ctx.name)
  if (!mutations) {
    mutations = []
    listeners.set(ctx.name, mutations)
  }

  mutations.push(mut)
}

/**
 * Harvests the functions accumulated on a class's metadata, and keys them by the class constructor, with the Kafka
 * instance the class belongs to. Called by `@KafkaHandler` after the method decorators have run.
 */
export function registerHandler(metadata: object, target: Function, instance: string): void {
  HandlerRegistry.set(target, { instance, listeners: ListenerRegistry.get(metadata) ?? new Map() })
}

/**
 * Builds the listener specs declared on a handler class for one application, or an empty array when there are none. It
 * runs the callbacks of the class's decorators with that application's configuration.
 *
 * @throws ErrKafkaListenerConfiguration when a callback throws.
 */
export function getHandlerListeners(key: Function, config: ConfigSnapshot<unknown>): ListenerSpec[] {
  return Array.from(HandlerRegistry.get(key)?.listeners ?? [], ([name, mutations]) => {
    const builder = new ListenerBuilder()
    try {
      for (const mutate of mutations) {
        mutate(builder, config)
      }
    } catch (error) {
      throw new ErrKafkaListenerConfiguration(`${key.name}.${String(name)}`, error)
    }
    return builder.toListener()
  })
}

/** Returns the name of the Kafka instance a handler class belongs to, or undefined for a class without `@KafkaHandler`. */
export function getHandlerInstance(key: Function): string | undefined {
  return HandlerRegistry.get(key)?.instance
}
