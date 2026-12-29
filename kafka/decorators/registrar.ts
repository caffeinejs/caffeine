import type { ConfigSnapshot } from '@caffeinejs/application/config'
import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaConsumerOptions, KafkaDeserializers, KafkaMessage } from '../config.js'
import { ErrKafkaListenerConfiguration } from '../errors.js'
import type { DeadLetterOptions, RetryPolicy } from '../retry/error_handling.js'
import type { RetryStrategy } from '../retry/retry.js'
import type { KafkaListenerOptions } from './kafka_listener.js'

/** What one `@KafkaListener` method declares, as the container reads it. */
export interface ListenerSpec {
  /** Method name on the handler class to invoke for each message. */
  handlerName: string | symbol
  topics: string[]
  groupID?: string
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
  concurrency?: number
  maxBuffered?: number
  batch?: boolean | number
  /** The value schema from `@KafkaListener` `schema`; checked before the listener runs. */
  schema?: KafkaListenerOptions['schema']
  /** This listener's consumer settings, over the instance's. */
  consumer?: KafkaConsumerOptions
}

/** Accumulates what the decorators of one `@KafkaListener` method set. */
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

/** Records what a decorator sets on a method's listener, without running it. */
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

/** Keeps what the decorators of a class declared, with the Kafka instance the class belongs to. */
export function registerHandler(metadata: object, target: Function, instance: string): void {
  HandlerRegistry.set(target, { instance, listeners: ListenerRegistry.get(metadata) ?? new Map() })
}

/**
 * Builds the listeners a handler class declares, running its decorators' callbacks with one application's
 * configuration.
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
