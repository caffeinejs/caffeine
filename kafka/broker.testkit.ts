import type { Feature } from '@caffeinejs/application'
import type { Duration } from '@caffeinejs/std/duration'
import {
  type BeforeDeserializationHook,
  kValidateOptions,
  type ProduceResult,
  type TopicWithPartitionAndOffset,
} from '@platformatic/kafka'

import type {
  AdminClient,
  ConsumerClient,
  ConsumerStream,
  KafkaClients,
  KafkaConsumerConfig,
  KafkaConsumerEvent,
  KafkaDeserializers,
  KafkaFallbackMode,
  KafkaMessage,
  KafkaOutboundMessage,
  LibraryProducer,
  TopicSpec,
} from './config.js'
import { kRaw } from './consumer/deser.js'
import type { KafkaConfigurer } from './feature.js'
import { KafkaBuilder } from './kafka_builder.js'
import { DEFAULT_INSTANCE } from './symbols.js'

/** One consumer the engine created, with the consumer settings it was created with. */
export interface CreatedConsumer {
  groupID: string
  settings: KafkaConsumerConfig
}

/** One call to a fake consumer's `consume`, as the engine made it. */
export interface ConsumeCall {
  groupID: string
  topics: string[]
  autocommit?: boolean | Duration
  fallbackMode?: KafkaFallbackMode
}

/** One call to a fake consumer's `startLagMonitoring`, as the engine made it. */
export interface LagMonitor {
  groupID: string
  topics: string[]
  interval: Duration
}

/** Options controlling the in-memory broker's behaviour. */
export interface FakeBrokerOptions {
  /** When true, consumers run the (wrapped) value deserializer over delivered values — used for deser-error tests. */
  applyDeserializers?: boolean
  /** Existing topics' partition counts, returned by the fake admin's `partitionCounts` (retry-topic inheritance). */
  partitions?: Record<string, number>
  /** Makes `consume` reject for a group: `attempt` is the 1-based consume count of that group id. */
  consumeError?: (groupID: string, attempt: number) => Error | undefined
  /** When true, a commit lands only on {@link FakeBroker.releaseCommits}; until then its promise stays pending. */
  holdCommits?: boolean
  /** When it returns an error, the commit of `message` rejects with it and records nothing. */
  commitError?: (message: KafkaMessage) => Error | undefined
  /** When set, every consumer's `close()` waits for it before it resolves. */
  closeGate?: Promise<void>
  /** When it returns a promise, `consume` waits for it before it resolves or rejects (`attempt` as for `consumeError`). */
  consumeGate?: (groupID: string, attempt: number) => Promise<void> | undefined
  /**
   * When it returns anything but `undefined`, the producer's `send` rejects with it and records nothing. `attempt` is
   * the 1-based count of sends to `message.topic`, rejected ones included.
   */
  sendError?: (message: KafkaOutboundMessage, attempt: number) => unknown
  /** When set, every producer `send` waits for it, after it has the messages, before it rejects or records them. */
  sendGate?: Promise<void>
  /** Fails the admin client's `createTopics` or `partitionCounts` with the error it returns for the topics asked. */
  adminError?: (operation: 'createTopics' | 'partitionCounts', topics: string[]) => Error | undefined
  /** Fails the admin client's `close()` with the error it returns. */
  adminCloseError?: () => Error | undefined
}

// A key, value or header value as bytes: a Buffer stays, a string becomes its UTF-8 bytes.
function toBytes(data: unknown): Buffer | undefined {
  return typeof data === 'string' ? Buffer.from(data) : (data as Buffer | undefined)
}

type RawDeserializer = (data?: unknown, headers?: unknown, message?: unknown) => unknown

interface RecordInput {
  topic: string
  partition: number
  offset: bigint
  key?: Buffer
  value: unknown
  metadata?: object
}

interface StreamHooks {
  /** `gone` tells, when the commit is issued and again when it lands, whether its stream was closed or destroyed. */
  onCommit(message: KafkaMessage, gone: () => boolean): Promise<void>
  onDelivered(message: KafkaMessage): void
  onPause(): void
}

interface LiveConsumer {
  readonly groupID: string
  readonly listeners: Array<
    [KafkaConsumerEvent | 'consumer:heartbeat:end' | 'lost', (payload: { groupID: string }) => void]
  >
}

class FakeStream implements ConsumerStream {
  readonly groupID: string
  readonly topics: Set<string>
  /** The group generation stamped as `metadata.consumer.generationId` on records delivered from now on. */
  generation = 0
  readonly #hooks: StreamHooks
  readonly #deserializers?: KafkaDeserializers
  readonly #beforeDeserialization?: BeforeDeserializationHook
  // With a hook, a record waits here for the ones before it: they reach the queue in the order they were delivered.
  #hooked: Promise<void> = Promise.resolve()
  #queue: KafkaMessage[] = []
  #waiters: Array<{ resolve: (r: IteratorResult<KafkaMessage>) => void; reject: (error: unknown) => void }> = []
  #closed = false
  #destroyed = false
  #paused = false
  // What was produced since the pause: as a library stream, a paused one fetches nothing and still hands over the rest.
  #unfetched: Array<{ out: KafkaOutboundMessage; offset: bigint }> = []
  #ended = false
  #failure?: { error: unknown }

  constructor(
    groupID: string,
    topics: string[],
    hooks: StreamHooks,
    deserializers?: KafkaDeserializers,
    beforeDeserialization?: BeforeDeserializationHook,
  ) {
    this.groupID = groupID
    this.topics = new Set(topics)
    this.#hooks = hooks
    this.#deserializers = deserializers
    this.#beforeDeserialization = beforeDeserialization
  }

  get isClosed(): boolean {
    return this.#closed
  }

  get isPaused(): boolean {
    return this.#paused
  }

  pause(): void {
    this.#paused = true
    this.#hooks.onPause()
  }

  resume(): void {
    this.#paused = false
    for (const { out, offset } of this.#unfetched.splice(0)) {
      this.deliver(out, offset)
    }
  }

  deliver(out: KafkaOutboundMessage, offset: bigint): void {
    if (this.#closed || this.#ended) {
      return
    }
    if (this.#paused) {
      this.#unfetched.push({ out, offset })
      return
    }
    if (this.#beforeDeserialization === undefined || this.#deserializers === undefined) {
      this.#accept(out, offset)
      return
    }

    // Differs from the library, which runs the hook over every record of a fetch before it delivers any: here each
    // record is hooked in turn, and a failure ends the stream before the records after it.
    const hook = this.#beforeDeserialization
    this.#hooked = this.#hooked.then(async () => {
      if (this.#closed || this.#ended) {
        return
      }
      const mtc = this.#input(out, offset)
      try {
        const run = (data: unknown, type: 'key' | 'value' | 'headerKey' | 'headerValue'): Promise<void> =>
          new Promise((resolve, reject) => {
            void hook(data as Buffer | null, type, mtc as never, error => (error ? reject(error) : resolve()))
          })
        await run(mtc.key ?? null, 'key')
        await run(mtc.value ?? null, 'value')
        for (const [name, value] of this.#headersOf(out)) {
          await run(Buffer.from(name), 'headerKey')
          await run(value ?? null, 'headerValue')
        }
      } catch (error) {
        this.fail(error)
        return
      }
      if (!this.#closed && !this.#ended) {
        this.#accept(out, offset, mtc)
      }
    })
  }

  // As consumed: every header value is bytes, and a null one stays `undefined`.
  #headersOf(out: KafkaOutboundMessage): Map<string, Buffer | undefined> {
    const headers = new Map<string, Buffer | undefined>()
    if (out.headers instanceof Map) {
      for (const [k, v] of out.headers) {
        headers.set(k, toBytes(v))
      }
    } else if (out.headers !== undefined) {
      for (const [k, v] of Object.entries(out.headers)) {
        headers.set(k, toBytes(v))
      }
    }
    return headers
  }

  // The per-record object the library hands its hooks and its key and value deserializers, whose metadata they merge.
  #input(out: KafkaOutboundMessage, offset: bigint): RecordInput {
    return { topic: out.topic, partition: out.partition ?? 0, offset, key: toBytes(out.key), value: out.value }
  }

  #accept(out: KafkaOutboundMessage, offset: bigint, input?: RecordInput): void {
    const headers = this.#headersOf(out)
    const partition = out.partition ?? 0
    const message: KafkaMessage = {
      key: out.key ?? '',
      value: out.value,
      topic: out.topic,
      partition,
      offset,
      timestamp: out.timestamp ?? 0n,
      headers,
      headerEntries: Array.from(headers.entries()),
      leaderEpoch: 0,
      metadata: { consumer: { generationId: this.generation } },
      commit: () => this.#hooks.onCommit(message, () => this.#closed || this.#destroyed),
      toJSON: () => ({}) as never,
    }

    const key = toBytes(out.key)
    if (this.#deserializers === undefined) {
      // Stands in for the capture the wrapped deserializers make on a real stream.
      message.metadata = {
        ...message.metadata,
        [kRaw]: { captured: true, orderKey: key?.toString('latin1'), key, value: out.value as Buffer },
      }
    } else {
      // As the library does: the key deserializer, then the value one, over the same `mtc`, whose metadata is merged.
      const mtc = input ?? this.#input(out, offset)
      const deserializeKey = this.#deserializers.key as RawDeserializer | undefined
      if (deserializeKey !== undefined) {
        message.key = deserializeKey(mtc.key, headers, mtc) as never
      }
      const deserializeValue = this.#deserializers.value as RawDeserializer | undefined
      if (deserializeValue !== undefined) {
        message.value = deserializeValue(out.value, headers, mtc) as never
      }
      message.metadata = { ...message.metadata, ...mtc.metadata }
    }

    const waiter = this.#waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve({ value: message, done: false })
      this.#hooks.onDelivered(message)
    } else {
      this.#queue.push(message)
    }
  }

  /** Rejects the pending or next read with `error`. */
  fail(error: unknown): void {
    this.#ended = true
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) {
      waiter.reject(error)
    } else {
      this.#failure = { error }
    }
  }

  /** Ends the pending or next read, without closing the stream. */
  end(): void {
    this.#ended = true
    for (const waiter of this.#waiters.splice(0)) {
      waiter.resolve({ value: undefined as unknown as KafkaMessage, done: true })
    }
  }

  close(): Promise<void> {
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) {
      waiter.resolve({ value: undefined as unknown as KafkaMessage, done: true })
    }
    return Promise.resolve()
  }

  [Symbol.asyncIterator](): AsyncIterator<KafkaMessage> {
    return {
      next: (): Promise<IteratorResult<KafkaMessage>> => {
        if (this.#closed) {
          return Promise.resolve({ value: undefined as unknown as KafkaMessage, done: true })
        }
        if (this.#failure !== undefined) {
          const { error } = this.#failure
          this.#failure = undefined
          return Promise.reject(error)
        }
        if (this.#ended) {
          return Promise.resolve({ value: undefined as unknown as KafkaMessage, done: true })
        }
        const queued = this.#queue.shift()
        if (queued !== undefined) {
          this.#hooks.onDelivered(queued)
          return Promise.resolve({ value: queued, done: false })
        }
        return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }))
      },
      // Leaving a `for await` early destroys a real stream: its commits still queued are lost.
      return: (): Promise<IteratorResult<KafkaMessage>> => {
        this.#destroyed = true
        return Promise.resolve({ value: undefined as unknown as KafkaMessage, done: true })
      },
    }
  }
}

/** An in-memory Kafka broker for tests: producers deliver to consumer streams by topic; commits are recorded. */
export class FakeBroker {
  readonly streams: FakeStream[] = []
  readonly committed: KafkaMessage[] = []
  readonly lateCommits: KafkaMessage[] = []
  readonly sent: KafkaOutboundMessage[] = []
  /** The `acks` each producer was built with, in creation order. */
  readonly producerAcks: number[] = []
  readonly createdTopics: TopicSpec[] = []
  readonly consumes: ConsumeCall[] = []
  readonly created: CreatedConsumer[] = []
  readonly closed: string[] = []
  /** The records streams handed to their readers, in order. */
  readonly delivered: KafkaMessage[] = []
  /** Producers created and not yet closed. */
  openProducers = 0
  /** The group id of each stream paused, in order. */
  readonly paused: string[] = []
  /** Each `startLagMonitoring` call of a consumer, in order. */
  readonly lagMonitors: LagMonitor[] = []
  // A retained log per topic and partition: a record's offset is its index in its partition log, so a consumer
  // created after a message was produced reads from its group's committed position — the real broker's
  // persistence, approximated.
  readonly #log = new Map<string, Map<number, KafkaOutboundMessage[]>>()
  // Per group, the next offset to read of each `topic:partition` (the last committed offset + 1).
  readonly #positions = new Map<string, Map<string, bigint>>()
  readonly #liveConsumers = new Set<LiveConsumer>()
  readonly #applyDeserializers: boolean
  readonly #partitions: Record<string, number>
  readonly #adminError: FakeBrokerOptions['adminError']
  readonly #adminCloseError: FakeBrokerOptions['adminCloseError']
  readonly #consumeError?: (groupID: string, attempt: number) => Error | undefined
  readonly #holdCommits: boolean
  readonly #commitError?: (message: KafkaMessage) => Error | undefined
  readonly #closeGate?: Promise<void>
  readonly #consumeGate?: (groupID: string, attempt: number) => Promise<void> | undefined
  readonly #sendError?: (message: KafkaOutboundMessage, attempt: number) => unknown
  readonly #sendGate?: Promise<void>
  readonly #sendsTo = new Map<string, number>()
  #heldCommits: Array<() => void> = []
  #waits: Array<() => boolean> = []

  constructor(options: FakeBrokerOptions = {}) {
    this.#applyDeserializers = options.applyDeserializers ?? false
    this.#partitions = options.partitions ?? {}
    this.#consumeError = options.consumeError
    this.#holdCommits = options.holdCommits ?? false
    this.#commitError = options.commitError
    this.#closeGate = options.closeGate
    this.#consumeGate = options.consumeGate
    this.#sendError = options.sendError
    this.#sendGate = options.sendGate
    this.#adminError = options.adminError
    this.#adminCloseError = options.adminCloseError
  }

  /** Fires a lifecycle event, or `consumer:heartbeat:end`, with `{ groupID, detail }` to the listeners of `groupID`'s live consumers. */
  fireEvent(event: KafkaConsumerEvent | 'consumer:heartbeat:end', groupID = 'g', detail?: unknown): void {
    for (const consumer of this.#liveConsumers) {
      if (consumer.groupID !== groupID) {
        continue
      }
      for (const [registered, listener] of consumer.listeners) {
        if (registered === event) {
          listener({ groupID, detail } as { groupID: string })
        }
      }
    }
  }

  /** Fires `consumer:lag` with `{ groupID, detail: lag }` to the live consumers of `groupID` only. */
  fireLag(groupID: string, lag: Map<string, bigint[]>): void {
    for (const consumer of this.#liveConsumers) {
      if (consumer.groupID !== groupID) {
        continue
      }
      for (const [registered, listener] of consumer.listeners) {
        if (registered === 'consumer:lag') {
          listener({ groupID, detail: lag } as { groupID: string })
        }
      }
    }
  }

  /** Fires `lost` with `{ groupID, error }` to the live consumers of `groupID` only: their group membership is gone. */
  loseGroup(groupID: string, error: unknown): void {
    for (const consumer of this.#liveConsumers) {
      if (consumer.groupID !== groupID) {
        continue
      }
      for (const [registered, listener] of consumer.listeners) {
        if (registered === 'lost') {
          listener({ groupID, error } as { groupID: string })
        }
      }
    }
  }

  /**
   * Starts a new group generation: stamps `detail.generationId`, when given, on the records `groupID`'s open streams
   * deliver from now on, and fires `consumer:group:join` with `{ groupID, detail }` to that group's live consumers only.
   */
  rejoin(
    groupID: string,
    detail: { generationId?: number; assignments?: Array<{ topic: string; partitions: number[] }> },
  ): void {
    for (const stream of this.streams) {
      if (detail.generationId !== undefined && stream.groupID === groupID && !stream.isClosed) {
        stream.generation = detail.generationId
      }
    }
    for (const consumer of this.#liveConsumers) {
      if (consumer.groupID !== groupID) {
        continue
      }
      for (const [registered, listener] of consumer.listeners) {
        if (registered === 'consumer:group:join') {
          listener({ groupID, detail } as { groupID: string })
        }
      }
    }
  }

  /**
   * Appends a record to its partition log and delivers it to every open stream on its topic, as a producer's send does,
   * and returns its offset.
   */
  produce(message: KafkaOutboundMessage): bigint {
    const partition = message.partition ?? 0
    let partitions = this.#log.get(message.topic)
    if (partitions === undefined) {
      partitions = new Map()
      this.#log.set(message.topic, partitions)
    }
    let records = partitions.get(partition)
    if (records === undefined) {
      records = []
      partitions.set(partition, records)
    }
    const offset = BigInt(records.length)
    records.push(message)
    for (const stream of this.streams) {
      if (stream.topics.has(message.topic)) {
        stream.deliver(message, offset)
      }
    }
    this.#settle()
    return offset
  }

  /** Resolves once `count` records of `topic` have been committed, with those records. */
  committedOn(topic: string, count: number): Promise<readonly KafkaMessage[]> {
    return this.#until(() => this.committed.filter(m => m.topic === topic), count)
  }

  /** Resolves once `count` records have been sent to `topic`, with those records. */
  sentTo(topic: string, count: number): Promise<readonly KafkaOutboundMessage[]> {
    return this.#until(() => this.sent.filter(m => m.topic === topic), count)
  }

  /** Resolves once `groupID` has made `count` consume calls (rejected calls count), with those calls. */
  consumesOf(groupID: string, count: number): Promise<readonly ConsumeCall[]> {
    return this.#until(() => this.consumes.filter(c => c.groupID === groupID), count)
  }

  /** Resolves once streams have handed out `count` records of `topic` to their readers, with those records. */
  deliveredTo(topic: string, count: number): Promise<readonly KafkaMessage[]> {
    return this.#until(() => this.delivered.filter(m => m.topic === topic), count)
  }

  /** Resolves once a stream of `groupID` has been paused, as the engine does when it starts to stop. */
  async pausedOf(groupID: string): Promise<void> {
    await this.#until(() => this.paused.filter(g => g === groupID), 1)
  }

  /** How many commits `holdCommits` is holding. */
  get heldCommits(): number {
    return this.#heldCommits.length
  }

  /** Lands every commit held by `holdCommits`, in order. */
  releaseCommits(): void {
    for (const land of this.#heldCommits.splice(0)) {
      land()
    }
  }

  /** Makes the newest open stream of `groupID` reject its pending or next read with `error`. */
  failStream(groupID: string, error: unknown): void {
    this.#newestOpenStream(groupID).fail(error)
  }

  /** Makes the newest open stream of `groupID` end its pending or next read. */
  endStream(groupID: string): void {
    this.#newestOpenStream(groupID).end()
  }

  // A producer's send: rejects with the first error `sendError` gives for its messages, else records and delivers them.
  #send(messages: KafkaOutboundMessage[], acks: number): Promise<ProduceResult> {
    const failure = messages
      .map(message => {
        const attempt = (this.#sendsTo.get(message.topic) ?? 0) + 1
        this.#sendsTo.set(message.topic, attempt)
        return this.#sendError?.(message, attempt)
      })
      .find(error => error !== undefined)
    if (failure !== undefined) {
      return Promise.reject(failure)
    }
    const written = new Map<string, TopicWithPartitionAndOffset>()
    for (const message of messages) {
      this.sent.push(message)
      const partition = message.partition ?? 0
      const offset = this.produce(message)
      const key = `${message.topic}\0${partition}`
      if (!written.has(key)) {
        written.set(key, { topic: message.topic, partition, offset })
      }
    }
    return Promise.resolve(acks === 0 ? { unwritableNodes: [] } : { offsets: [...written.values()] })
  }

  clients(): KafkaClients {
    return {
      createProducer: config => {
        this.openProducers++
        this.producerAcks.push(config.producer.acks)
        // The library's own fallback: an idempotent producer sends with `all`, any other with its `acks`.
        const effectiveAcks = (acks: number | undefined): number =>
          acks ?? (config.producer.idempotent ? -1 : config.producer.acks)
        return {
          send: (options: { messages: KafkaOutboundMessage[]; acks?: number } & Record<string, unknown>) => {
            if (this.#sendGate !== undefined) {
              const messages = [...options.messages]
              return this.#sendGate.then(() => this.#send(messages, effectiveAcks(options.acks)))
            }
            return this.#send(options.messages, effectiveAcks(options.acks))
          },
          [kValidateOptions]: () => null,
          close: () => {
            this.openProducers--
            return Promise.resolve()
          },
        } as unknown as LibraryProducer
      },
      createConsumer: (config, groupID): ConsumerClient => {
        this.created.push({ groupID, settings: config.consumer })
        const live: LiveConsumer = { groupID, listeners: [] }
        this.#liveConsumers.add(live)
        return {
          consume: async options => {
            this.consumes.push({
              groupID,
              topics: [...options.topics],
              autocommit: options.autocommit,
              fallbackMode: options.fallbackMode,
            })
            this.#settle()
            const attempt = this.consumes.filter(c => c.groupID === groupID).length
            await this.#consumeGate?.(groupID, attempt)
            const error = this.#consumeError?.(groupID, attempt)
            if (error !== undefined) {
              throw error
            }

            const stream = new FakeStream(
              groupID,
              options.topics,
              {
                onCommit: (message, gone) => this.#commit(groupID, message, gone),
                onDelivered: message => {
                  this.delivered.push(message)
                  this.#settle()
                },
                onPause: () => {
                  this.paused.push(groupID)
                  this.#settle()
                },
              },
              this.#applyDeserializers ? options.deserializers : undefined,
              this.#applyDeserializers ? options.beforeDeserialization : undefined,
            )
            this.streams.push(stream)
            this.#replay(stream, groupID, options.topics, options.fallbackMode)
            return stream
          },
          close: async () => {
            await this.#closeGate
            live.listeners.length = 0
            this.#liveConsumers.delete(live)
            this.closed.push(groupID)
          },
          on: (event, listener) => {
            live.listeners.push([event, listener as (payload: { groupID: string }) => void])
          },
          startLagMonitoring: (topics, interval) => {
            this.lagMonitors.push({ groupID, topics: [...topics], interval })
          },
        }
      },
      createAdmin: (): AdminClient => ({
        createTopics: (topics: TopicSpec[]) => {
          const failure = this.#adminError?.(
            'createTopics',
            topics.map(spec => spec.topic),
          )
          if (failure !== undefined) {
            return Promise.reject(failure)
          }
          this.createdTopics.push(...topics)
          return Promise.resolve()
        },
        partitionCounts: (topics: string[]) => {
          const failure = this.#adminError?.('partitionCounts', topics)
          if (failure !== undefined) {
            return Promise.reject(failure)
          }
          const counts = new Map<string, number>()
          for (const topic of topics) {
            if (this.#partitions[topic] !== undefined) {
              counts.set(topic, this.#partitions[topic])
            }
          }
          return Promise.resolve(counts)
        },
        close: () => {
          const failure = this.#adminCloseError?.()
          return failure === undefined ? Promise.resolve() : Promise.reject(failure)
        },
      }),
    }
  }

  // Replays each subscribed partition from the group's position. A partition without a position follows the
  // fallback mode: `earliest` replays it all, `latest` (and the library default, `undefined`) nothing, `fail` fails
  // the stream.
  #replay(stream: FakeStream, groupID: string, topics: string[], fallbackMode: KafkaFallbackMode | undefined): void {
    const positions = this.#positions.get(groupID)
    for (const topic of topics) {
      const logged = this.#log.get(topic)
      const count = Math.max(this.#partitions[topic] ?? 1, ...[...(logged?.keys() ?? [])].map(p => p + 1))
      for (let partition = 0; partition < count; partition++) {
        const position = positions?.get(`${topic}:${partition}`)
        let from: number
        if (position !== undefined) {
          from = Number(position)
        } else if (fallbackMode === 'earliest') {
          from = 0
        } else if (fallbackMode === 'fail') {
          stream.fail(new Error('no committed offset'))
          return
        } else {
          continue
        }
        for (const [index, record] of (logged?.get(partition) ?? []).slice(from).entries()) {
          stream.deliver(record, BigInt(from + index))
        }
      }
    }
  }

  #newestOpenStream(groupID: string): FakeStream {
    const stream = this.streams.findLast(s => s.groupID === groupID && !s.isClosed)
    if (stream === undefined) {
      throw new Error(`No open stream for group "${groupID}"`)
    }
    return stream
  }

  #commit(groupID: string, message: KafkaMessage, gone: () => boolean): Promise<void> {
    const error = this.#commitError?.(message)
    if (error !== undefined) {
      return Promise.reject(error)
    }
    if (!this.#holdCommits) {
      this.#land(groupID, message, gone())
      return Promise.resolve()
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#heldCommits.push(() => {
      this.#land(groupID, message, gone())
      resolve()
    })
    return promise
  }

  // A commit whose stream is gone by the time it lands is lost, as on a real broker: it is kept in `lateCommits`.
  #land(groupID: string, message: KafkaMessage, late: boolean): void {
    if (late) {
      this.lateCommits.push(message)
      this.#settle()
      return
    }
    this.committed.push(message)
    let positions = this.#positions.get(groupID)
    if (positions === undefined) {
      positions = new Map()
      this.#positions.set(groupID, positions)
    }
    const key = `${message.topic}:${message.partition}`
    const next = message.offset + 1n
    if (next > (positions.get(key) ?? 0n)) {
      positions.set(key, next)
    }
    this.#settle()
  }

  #settle(): void {
    this.#waits = this.#waits.filter(wait => !wait())
  }

  #until<T>(read: () => readonly T[], count: number): Promise<readonly T[]> {
    const { promise, resolve } = Promise.withResolvers<readonly T[]>()
    const check = (): boolean => {
      if (read().length < count) {
        return false
      }
      resolve(read())
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }
}

/** A resolvable promise for asserting async delivery. */
export function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

/** `Kafka(...)` over the given clients instead of real ones, to drive the integration without a broker. */
export function KafkaWithClients<C = unknown>(clients: KafkaClients, configure?: KafkaConfigurer<C>): Feature<C>
export function KafkaWithClients<C = unknown>(
  clients: KafkaClients,
  instance: string,
  configure?: KafkaConfigurer<C>,
): Feature<C>
export function KafkaWithClients<C = unknown>(
  clients: KafkaClients,
  instanceOrConfigure?: string | KafkaConfigurer<C>,
  maybeConfigure?: KafkaConfigurer<C>,
): Feature<C> {
  const named = typeof instanceOrConfigure === 'string'
  const instance = named ? instanceOrConfigure : DEFAULT_INSTANCE
  const configure = named ? maybeConfigure : instanceOrConfigure
  return new KafkaBuilder<C>(clients, instance, configure)
}
