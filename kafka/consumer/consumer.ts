import { AsyncLocalStorage } from 'node:async_hooks'

import { compileValidator, toSchemaIssue } from '@caffeinejs/application/schema'
import type { Provider } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { authenticationFailure } from '../clients.js'
import {
  type ConsumerClient,
  type ConsumerStream,
  isPositiveInteger,
  type KafkaAckMode,
  type KafkaConsumerEvent,
  type KafkaConsumerEventPayload,
  type KafkaDeserializers,
  type KafkaFallbackMode,
  type KafkaHeaderValue,
  type KafkaMessage,
} from '../config.js'
import type { ListenerSpec } from '../decorators/registrar.js'
import {
  ErrKafkaDeserialization,
  ErrKafkaGroupConflict,
  ErrKafkaInvalidOption,
  ErrKafkaInvalidRetryAttempt,
  ErrKafkaInvalidValue,
  ErrKafkaInvalidTopicName,
  ErrKafkaMissingGroupID,
  ErrKafkaMissingTopic,
  ErrKafkaStreamEnded,
  ErrKafkaUnknownGroup,
} from '../errors.js'
import {
  errorView,
  failureChannel,
  handleChannel,
  type KafkaDeliveryRunner,
  type KafkaFailure,
  type KafkaFailureStage,
  type KafkaHandleContext,
  lagChannel,
  type KafkaLagMessage,
  type KafkaPartitionLag,
  recordEvent,
} from '../observability/observability.js'
import {
  type BackOff,
  buildClassifier,
  deadLetterRecoverer,
  delayFor,
  type ErrorClassifier,
  type KafkaRecoverer,
  type RecoverContext,
  type RetryPolicy,
  sleep,
} from '../retry/error_handling.js'
import {
  blockingPolicy,
  blockingRetry,
  kBlocking,
  kRetrying,
  type RetryDelivery,
  type RetryStrategy,
} from '../retry/retry.js'
import type { KafkaRuntime } from '../runtime.js'
import { kSend, kSendBytes, RetryHeaders } from '../symbols.js'
import type { KafkaTemplate } from '../template.js'
import { deliverBatch, type KafkaBatchContext, splitBatch } from './batch.js'
import { KafkaContext, kSignals } from './context.js'
import { extractDeserError, rawOf, wrapDeserializers } from './deser.js'
import type { HandlerObject, Handlers } from './handlers.js'
import { Lanes } from './lanes.js'
import { compileArgs, compileBatchArgs } from './pick_compiler.js'
import { type DeclaredTopics, provisionTopics } from './provisioning.js'

/**
 * Lifecycle state of a {@link KafkaListenerContainer}, for health checks. `failed`: a consumer's loop failed and it is
 * reopening after a backoff. `disconnected`: a consumer lost a broker and showed no sign of working again within the
 * disconnect grace. `rebalancing`: a consumer's group is rebalancing. `failed` wins over `disconnected`, which wins
 * over `rebalancing`.
 */
export type KafkaContainerStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'rebalancing'
  | 'disconnected'
  | 'failed'
  | 'stopped'

type EventListener = (payload: KafkaConsumerEventPayload) => void

/** The container's events: the consumers' lifecycle events, plus `error` when a consume loop fails. */
type ContainerEvent = KafkaConsumerEvent | 'error'

// What the consumers get to close in, out of the time the application has left to stop.
const CLOSE_GRACE: Duration = 2 * Second

// How long a failed consumer waits before each reopen: 1 s, doubling, at most 30 s.
const RESTART_BACKOFF: BackOff = { type: 'exponential', delay: 1 * Second, max: 30 * Second }

// Commits are issued without awaiting each one; past this many still landing, a consumer waits before its next record.
const MAX_PENDING_COMMITS = 1024

// The most records a call of a listener with `batch: true` receives.
const DEFAULT_BATCH_SIZE = 100

/** The resolved error-handling policy for one route (per-listener overrides folded over instance defaults). */
interface RouteErrorHandling {
  strategy: RetryStrategy
  classify: ErrorClassifier
  recover?: KafkaRecoverer
  /** The built-in dead-letter recoverer's topic for a source topic; unset when a recoverer or a `topic` option names it. */
  deadLetterTopic?: (source: string) => string
  /** Whether `recover` is the built-in dead-letter recoverer. */
  deadLetter: boolean
  ackMode: KafkaAckMode
}

/** A resolved dispatch target: which handler, which method, and how to pick args. */
interface Route {
  handlerName: string | symbol
  // Asked for the object on each call, so the handler's scope decides which one a record gets.
  provider: Provider<HandlerObject>
  extract: (message: KafkaMessage, context: KafkaContext) => unknown[] | Promise<unknown[]>
  errorHandling: RouteErrorHandling
  /** Set for a batch listener: how its arguments are picked from a batch, and its retry policy. */
  batch?: { readonly extract: ReturnType<typeof compileBatchArgs>; readonly policy: RetryPolicy }
  /** The compiled `schema.value`, when the listener has one. */
  schema?: ReturnType<typeof compileValidator>['~standard']
}

/** A consumer group: one platformatic `Consumer` subscribed to the union of its listeners' topics. */
interface Group extends DeclaredTopics {
  groupId: string
  deserializers?: KafkaDeserializers
  topics: Set<string>
  autocommit?: boolean | Duration
  concurrency: number
  maxBuffered: number
  routes: Map<string, Route[]>
  /** The batch size of each topic a batch listener reads: it is its topic's only route. */
  batches: Map<string, number>
}

/** What every listener of one Kafka group id must resolve to the same value for. */
interface GroupSettings {
  autocommit: boolean | Duration | undefined
  concurrency: number
  maxBuffered: number
}

/** One start-to-stop lifetime of the container. */
interface Run {
  readonly abort: AbortController
  /** The stop of the run before this one, still finishing when this one started; this run's stop waits for it. */
  readonly after?: Promise<void>
  expired: boolean
  readonly workers: Worker[]
  readonly loops: Set<Promise<void>>
  readonly failed: Set<Worker>
  /** Runs a function in the async context the run started in, the one its consumers start their records in. */
  readonly outside: <R>(fn: () => R) => R
}

/** Where a record failed, for the restart backoff: it resets once a commit passes that record. */
interface FailedAt {
  readonly topic: string
  readonly partition: number
  readonly offset: bigint
}

/**
 * One opened stream of a worker and the records read from it. A record acts only through the session it started in:
 * once the session is retired or replaced, a record still running commits, forwards, recovers and fails nothing.
 */
interface Session {
  readonly consumer: ConsumerClient
  readonly stream: ConsumerStream
  readonly lanes: Lanes
  readonly running: Set<Promise<void>>
  /** Aborted when the session fails, so its records' waits end; the run's stop aborts them too. */
  readonly abort: AbortController
  retired: boolean
  failure?: { readonly error: unknown }
  /** Ends the read the pump is waiting on. */
  interrupt?: () => void
  /** Resolves the pump's wait for room: a record settled, a commit landed, a join, a failure or a stop. */
  wake?: PromiseWithResolvers<void>
  /** The latest commit per partition waiting for a free commit slot. */
  readonly held: Map<string, KafkaMessage>
  /** The pending start of the batches that are ready. */
  batching?: NodeJS.Immediate
}

/** One consumer of a group (or of its retry topics) and the stream it reads. */
interface Worker {
  readonly run: Run
  readonly group: Group
  readonly groupId: string
  /** Names this consumer in lag samples: its group id and its number among the run's consumers of that group. */
  readonly label: string
  readonly topics: string[]
  readonly autocommit: boolean | Duration | undefined
  readonly deserializers: KafkaDeserializers // already wrapped
  readonly fallbackMode: KafkaFallbackMode
  consumer?: ConsumerClient
  stream?: ConsumerStream
  session?: Session
  readonly commits: Set<Promise<void>>
  failures: number
  /** The record whose failure grew the backoff; unset when the failure had no record. */
  backoffUntil?: FailedAt
  /**
   * Failed deliveries of each record whose recovery rejected, by partition and offset, least recently failed first;
   * kept only under `maxRecoveryFailures`, for at most `concurrency` records per owned partition.
   */
  readonly recoveryFailures: Map<string, Map<bigint, number>>
  /** Between a `rebalance` of its current consumer and the next `join`. */
  rebalancing: boolean
  /** Runs from a broker disconnect of its current consumer until a sign it works again, or the grace passes. */
  graceTimer?: ReturnType<typeof setTimeout>
  /** The grace passed after a disconnect with no sign the consumer works again. */
  down: boolean
}

// What Kafka accepts as a topic name: 1 to 249 of letters, digits, '.', '_' and '-', and neither '.' nor '..'.
const TOPIC_NAME = /^[a-zA-Z0-9._-]{1,249}$/

// A listener's own `concurrency`, `maxBuffered` or `batch`: an unset one falls back to the instance's, which
// `resolveConfig` checked, or for `batch` means a record listener.
function checkListenerOption(
  handler: string,
  option: 'concurrency' | 'maxBuffered' | 'batch',
  value: number | undefined,
): void {
  if (value === undefined || isPositiveInteger(value)) {
    return
  }
  throw new ErrKafkaInvalidOption(
    option,
    value,
    'is not a positive integer',
    `Set ${option} on @KafkaListener "${handler}" to a positive integer, such as @KafkaListener({ topic: "orders", ${option}: 4 })`,
  )
}

function checkTopicName(topic: string, groupId: string): void {
  if (TOPIC_NAME.test(topic) && topic !== '.' && topic !== '..') {
    return
  }
  throw new ErrKafkaInvalidTopicName(
    errMessage(
      `Cannot use Kafka topic "${topic}" for group "${groupId}": a topic name holds 1 to 249 letters, digits, ".", "_" or "-"`,
    )
      .solutions(
        'Use a group id of letters, digits, ".", "_" and "-"',
        'Or name the topics with retryTopics(policy, { topicNamer, deadLetterNamer })',
      )
      .reference('@caffeinejs/kafka', ErrKafkaInvalidTopicName)
      .build(),
  )
}

// The attempt a retry-topic record's header names: a positive safe integer in plain decimal, else undefined.
function parseAttempt(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) {
    return undefined
  }
  const attempt = Number(value)
  return Number.isSafeInteger(attempt) ? attempt : undefined
}

type ValueSchema = NonNullable<Route['schema']>

// Checks a record's value against a listener's schema. Resolves with the listener's own copy of the record, holding the
// schema's output, or with the error to recover the record with. A schema that throws refuses the record.
async function checkValue(
  schema: ValueSchema,
  message: KafkaMessage,
  listener: string,
): Promise<{ readonly view: KafkaMessage } | { readonly refused: ErrKafkaInvalidValue }> {
  let result: Awaited<ReturnType<ValueSchema['validate']>>
  try {
    result = await schema.validate(message.value)
  } catch (error) {
    return { refused: new ErrKafkaInvalidValue(message.topic, listener, [], { cause: error }) }
  }
  return result.issues === undefined
    ? { view: { ...message, value: result.value } }
    : { refused: new ErrKafkaInvalidValue(message.topic, listener, result.issues.map(toSchemaIssue)) }
}

/** The one commit decision for a record, shared by every route it is dispatched to. */
interface PendingCommit {
  requested: boolean
  /** Set once the record settled: a later ack goes through the lanes, not this decision. */
  settled: boolean
  /** Under `maxRecoveryFailures`: whether this delivery reached the cap, decided at its first failed recovery. */
  capped?: boolean
  /** The error of the last failure reported for this delivery, so a loop failure with it is not logged twice. */
  reported?: { readonly error: unknown }
}

const partitionKey = (message: KafkaMessage): string => `${message.topic}:${message.partition}`

// The library's lag sample: per topic, the lag of each partition by index. `-1n` is a partition the consumer holds no
// offset for, `-2n` one its options filtered out: both are left out.
function lagPartitions(detail: unknown): KafkaPartitionLag[] {
  const partitions: KafkaPartitionLag[] = []
  for (const [topic, lags] of detail as Map<string, bigint[]>) {
    for (const [partition, lag] of lags.entries()) {
      if (lag >= 0n) {
        partitions.push({ topic, partition, lag })
      }
    }
  }
  return partitions
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

/**
 * The engine of one Kafka instance. It groups the instance's `@KafkaListener` methods by group id, opens one
 * consumer per group (plus one isolated consumer per retry topic a strategy declares), and dispatches each
 * message through the route's {@link RetryStrategy}. The default instance's engine is injectable by this class.
 * It starts in `Application.run()`, once every component is ready, and drains in `Application.close()`, before any
 * component is destroyed.
 */
export class KafkaListenerContainer {
  readonly #runtime: KafkaRuntime
  readonly #template: KafkaTemplate
  readonly #handlers: Handlers
  readonly #listeners = new Map<ContainerEvent, Set<EventListener>>()
  // The listener group ids paused. Kept here, not on a worker: a pause outlives a reopened consumer and a restart.
  readonly #paused = new Set<string>()
  // Where the engine is in its lifecycle; once started, `status()` is computed from the run's workers.
  #phase: 'idle' | 'starting' | 'started' | 'stopped' = 'idle'
  #running = false
  #run?: Run
  #starting?: Promise<void>
  #stopping?: Promise<void>
  // Whether a `wrap` runner that misbehaved was logged already: once per engine.
  #runnerWarned = false
  // Whether the instance's `wrap` that misbehaved was logged already: once per engine.
  #wrapWarned = false

  constructor(runtime: KafkaRuntime, template: KafkaTemplate, handlers: Handlers) {
    this.#runtime = runtime
    this.#template = template
    this.#handlers = handlers
  }

  /** The name of the kafka instance this engine serves. */
  get name(): string {
    return this.#runtime.name
  }

  /** The current lifecycle state, for health checks. */
  status(): KafkaContainerStatus {
    if (this.#phase !== 'started') {
      return this.#phase
    }
    // Set: a run starts before the phase does.
    const run = this.#run!
    if (run.failed.size > 0) {
      return 'failed'
    }
    if (run.workers.some(w => w.down)) {
      return 'disconnected'
    }
    if (run.workers.some(w => w.rebalancing)) {
      return 'rebalancing'
    }
    return 'running'
  }

  /**
   * Subscribes to a consumer lifecycle event across every consumer this engine owns.
   *
   * `error` is the container's own event: a consume loop failed. The payload is `{ groupId, error }`, and the consumer
   * reopens after a backoff. A listener that throws is ignored.
   */
  on(event: ContainerEvent, listener: EventListener): this {
    let set = this.#listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.#listeners.set(event, set)
    }
    set.add(listener)
    return this
  }

  /** Removes a previously registered lifecycle listener. */
  off(event: ContainerEvent, listener: EventListener): this {
    this.#listeners.get(event)?.delete(listener)
    return this
  }

  /**
   * Stops handing the group's records to its listeners, those of its retry topics included, until {@link resume}. The
   * consumers do not leave the group, and neither `status()` nor readiness changes because of it. Pausing a paused group
   * does nothing.
   *
   * The records already started finish, retries included: at most `concurrency` of them, or one batch, per partition of
   * the topic and of each retry topic. One waiting out its retry-topic delay is among them, and a failure still uses up
   * its attempt. Several records may start together, so after a listener or a failure hook pauses its own group, the
   * listener may still be called for the others.
   *
   * It applies to this process only, may be called before the application runs, and holds when a consumer reopens or
   * the container restarts. What the group reads after that depends on what it committed. With autocommit, under
   * `ackMode: 'auto'`, a record fetched before the pause may be committed unhandled, and is then skipped. With
   * `fallbackMode: 'latest'`, a partition without a commit starts at its end, past what arrived during the pause.
   *
   * @param groupID - The group id of the listener, such as `KafkaContext.groupId`. An `onFailure` report and an `error`
   * event of a retry consumer carry that consumer's own group id, which is refused, and what those callbacks throw is
   * ignored.
   * @throws ErrKafkaUnknownGroup when no listener of this instance consumes in the group.
   */
  pause(groupID: string): void {
    this.#assertGroup(groupID)
    if (this.#paused.has(groupID)) {
      return
    }
    this.#paused.add(groupID)
    this.#runtime.log.info({ groupId: groupID }, 'Kafka consumer group paused')
    for (const w of this.#workersOf(groupID)) {
      w.stream?.pause?.()
    }
  }

  /**
   * Hands the group's records to its listeners again: those it already read, then those it fetches from there on. Does
   * nothing for a group that is not paused.
   *
   * @throws ErrKafkaUnknownGroup when no listener of this instance consumes in the group.
   */
  resume(groupID: string): void {
    this.#assertGroup(groupID)
    if (!this.#paused.delete(groupID)) {
      return
    }
    this.#runtime.log.info({ groupId: groupID }, 'Kafka consumer group resumed')
    const workers = this.#workersOf(groupID)
    // Every stream first: a failure hook of a record started below may pause the group again, or stop the container.
    for (const w of workers) {
      w.run.outside(() => w.stream?.resume?.())
    }
    for (const w of workers) {
      const s = w.session
      if (s !== undefined) {
        // The records started here, and those they start in turn, must not inherit the caller's context.
        w.run.outside(() => this.#schedule(w, s))
        // They made room: the pump may be waiting on `maxBuffered`.
        this.#wake(s)
      }
    }
  }

  // The consumers of a listener's group in the current run, its retry consumers included; none once the run stops.
  #workersOf(groupID: string): Worker[] {
    const run = this.#run
    return run === undefined || run.abort.signal.aborted ? [] : run.workers.filter(w => w.group.groupId === groupID)
  }

  // Read from the handlers, not from the run: a group may be paused before the container starts.
  #assertGroup(groupID: string): void {
    const known = new Set<string>()
    for (const { listeners } of this.#handlers) {
      for (const spec of listeners) {
        const id = spec.groupId ?? this.#runtime.config.groupId
        if (id !== undefined) {
          known.add(id)
        }
      }
    }
    if (!known.has(groupID)) {
      throw new ErrKafkaUnknownGroup(
        groupID,
        this.name,
        known.size > 0
          ? `Pass the group id of one of its listeners: ${[...known].map(id => `"${id}"`).join(', ')}`
          : `Declare a listener in the group: @KafkaListener({ topic: "...", groupId: "${groupID}" })`,
      )
    }
  }

  #emit(event: ContainerEvent, payload: KafkaConsumerEventPayload): void {
    for (const listener of this.#listeners.get(event) ?? []) {
      // An observer cannot stop the supervisor, or the consumer whose event it observes, whether it throws or rejects.
      try {
        const result: unknown = listener(payload)
        if (result instanceof Promise) {
          result.catch(() => undefined)
        }
      } catch {
        // Ignored, as above.
      }
    }
  }

  /**
   * Wires and starts one consumer per group (plus one per retry topic). Idempotent: a call while a start is
   * under way joins it. A start after a stop waits for that stop to finish first.
   */
  start(): Promise<void> {
    if (this.#running) {
      return this.#starting ?? Promise.resolve()
    }
    // Claimed before any await, so a concurrent start joins this run and a stop called next stops it.
    this.#running = true
    const previous = this.#stopping
    this.#stopping = undefined
    const run: Run = {
      abort: new AbortController(),
      after: previous,
      expired: false,
      workers: [],
      loops: new Set(),
      failed: new Set(),
      outside: AsyncLocalStorage.snapshot(),
    }
    this.#run = run
    this.#phase = 'starting'

    const starting = this.#start(run, previous)
    this.#starting = starting
    const clear = (): void => {
      if (this.#starting === starting) {
        this.#starting = undefined
      }
    }
    starting.then(clear, clear)
    return starting
  }

  async #start(run: Run, previous: Promise<void> | undefined): Promise<void> {
    await previous?.catch(() => undefined)
    if (run.abort.signal.aborted) {
      return
    }

    const config = this.#runtime.config
    const { ackMode } = config
    // A failure part-way closes what already opened before it is reported: the start failure is the cause, so an error
    // closing must not replace it.
    try {
      const plan = this.#plan()
      await provisionTopics(this.#runtime, plan.values())

      for (const group of plan.values()) {
        if (run.abort.signal.aborted) {
          return
        }
        // One wrapper per group, shared by its main and retry consumers: a retry record is read as the main one was,
        // as a record of its source topic.
        const deserializers = wrapDeserializers(
          { ...config.deserializers, ...group.deserializers },
          this.#keepsBytes(group),
          new Map([...group.retryTopics].map(([retryTopic, { source }]) => [retryTopic, source])),
        )
        // In record/manual ack modes the engine owns commits, so platformatic autocommit is disabled.
        await this.#open(
          this.#addWorker(
            run,
            group,
            group.groupId,
            [...group.topics],
            ackMode === 'auto' ? group.autocommit : false,
            deserializers,
            config.fallbackMode,
          ),
        )

        // Each retry topic gets its own consumer + group, so one tier's block-and-sleep delay never stalls the main
        // topic or another tier.
        for (const retryTopic of group.retryTopics.keys()) {
          if (run.abort.signal.aborted) {
            return
          }
          await this.#open(
            this.#addWorker(
              run,
              group,
              `${group.groupId}.${retryTopic}`,
              [retryTopic],
              ackMode === 'auto',
              deserializers,
              // A group must never skip its own retries, whatever the instance falls back to.
              'earliest',
            ),
          )
        }
      }
    } catch (error) {
      // Only a run still current is stopped here: one already stopped (and perhaps replaced) closed its own consumers.
      if (!run.abort.signal.aborted) {
        await this.stop().catch(() => undefined)
      }
      // A refused SASL handshake surfaces as a clear Err class, not the library's connection error.
      throw authenticationFailure(error, this.#runtime.config)
    }

    if (!run.abort.signal.aborted) {
      this.#phase = 'started'
      this.#runtime.log.info({ consumers: run.workers.length }, 'Kafka consumers started')
    }
  }

  // Whether the group's records keep their bytes: any route can publish one (a strategy that is not blocking retry, or
  // a recoverer).
  #keepsBytes(group: Group): boolean {
    for (const routes of group.routes.values()) {
      for (const { errorHandling } of routes) {
        if (!(kBlocking in errorHandling.strategy) || errorHandling.recover !== undefined) {
          return true
        }
      }
    }
    return false
  }

  #addWorker(
    run: Run,
    group: Group,
    groupId: string,
    topics: string[],
    autocommit: boolean | Duration | undefined,
    deserializers: KafkaDeserializers,
    fallbackMode: KafkaFallbackMode,
  ): Worker {
    const worker: Worker = {
      run,
      group,
      groupId,
      label: `${groupId}#${run.workers.filter(other => other.groupId === groupId).length + 1}`,
      topics,
      autocommit,
      deserializers,
      fallbackMode,
      commits: new Set(),
      failures: 0,
      recoveryFailures: new Map(),
      rebalancing: false,
      down: false,
    }
    run.workers.push(worker)
    return worker
  }

  // Opens the worker's consumer and stream. A first open (from `start()`) also starts the worker's supervisor; a
  // reopen comes from that supervisor, which then pumps the new stream itself.
  async #open(w: Worker, supervise = true): Promise<void> {
    const consumer = this.#runtime.clients.createConsumer(this.#runtime.config, w.groupId, this.#runtime.name)
    w.consumer = consumer
    // The library joins the group before `consume()` returns, so the lanes listen for joins before it is called; and
    // before the engine's listeners, so a listener of a join already sees the partitions it revoked as revoked.
    const abort = new AbortController()
    const signal = AbortSignal.any([w.run.abort.signal, abort.signal])
    const lanes = new Lanes(w.group.concurrency, signal, this.#isMain(w) ? w.group.batches : undefined)
    let session: Session | undefined
    consumer.on?.('join', payload => this.#rejoined(w, lanes, session, payload))
    this.#forwardEvents(consumer, w)

    const stream = await consumer.consume({
      topics: w.topics,
      autocommit: w.autocommit,
      deserializers: w.deserializers,
      // A listener with its own value deserializer reads no schemas, so its bytes must not be taken for a schema id.
      beforeDeserialization:
        w.group.deserializers?.value === undefined ? this.#runtime.config.registry?.beforeDeserialization : undefined,
      fallbackMode: w.fallbackMode,
    })
    w.stream = stream
    session = {
      consumer,
      stream,
      lanes,
      running: new Set(),
      abort,
      retired: false,
      held: new Map(),
    }
    w.session = session
    if (w.run.abort.signal.aborted) {
      await this.#closeWorker(w, true).catch(() => undefined)
      return
    }
    // Before the stream's first read, so a group paused earlier fetches nothing.
    if (this.#paused.has(w.group.groupId)) {
      stream.pause?.()
    }
    // Started only for a run that goes on: closing a consumer is what ends the library's lag timer.
    const { lagInterval } = this.#runtime.config
    if (lagInterval !== undefined && this.#isMain(w)) {
      consumer.startLagMonitoring?.(w.topics, lagInterval)
    }

    if (supervise) {
      const loop = this.#supervise(w)
      w.run.loops.add(loop)
      void loop.finally(() => w.run.loops.delete(loop))
    }
  }

  // Owns the restart of one worker: pumps its stream and, when the loop failed, closes the consumer and reopens it after
  // a growing backoff, until the run stops. Never rejects.
  async #supervise(w: Worker): Promise<void> {
    const signal = w.run.abort.signal
    for (;;) {
      // The failure was reported when it happened (`#fail`), before the pump waited for its records.
      await this.#pump(w)
      if (signal.aborted) {
        return
      }

      await this.#closeWorker(w, true).catch(() => undefined)
      if (signal.aborted) {
        return
      }

      for (;;) {
        w.failures++
        try {
          await sleep(delayFor(RESTART_BACKOFF, w.failures), signal)
        } catch {
          return
        }
        try {
          await this.#open(w, false)
          break
        } catch (openError) {
          if (signal.aborted) {
            return
          }
          await this.#closeWorker(w, true).catch(() => undefined)
          this.#runtime.log.error(
            {
              groupId: w.groupId,
              err: errorView(openError, this.#runtime.config.errorDetail),
              failures: w.failures,
            },
            'Kafka consumer could not reopen: it tries again after a backoff',
          )
          this.#emit('error', { groupId: w.groupId, error: openError })
        }
      }

      if (signal.aborted) {
        await this.#closeWorker(w, true).catch(() => undefined)
        return
      }
      w.run.failed.delete(w)
      this.#runtime.log.info({ groupId: w.groupId, failures: w.failures }, 'Kafka consumer reopened')
    }
  }

  // Bridges a consumer's lifecycle events to this engine's listeners, and to its worker's state: only the events of the
  // worker's current consumer, while its run goes on, change the state. `heartbeat` only changes it.
  #forwardEvents(consumer: ConsumerClient, w: Worker): void {
    if (consumer.on === undefined) {
      return
    }
    const current = (): boolean => consumer === w.consumer && !w.run.abort.signal.aborted
    const events: KafkaConsumerEvent[] = ['join', 'leave', 'rebalance', 'connect', 'disconnect', 'lag']
    for (const event of events) {
      consumer.on(event, payload => {
        if (current()) {
          this.#observe(event, payload, w)
        }
        this.#emit(event, payload)
      })
    }
    consumer.on('heartbeat', () => {
      if (current()) {
        this.#working(w)
      }
    })
  }

  // Applies one event of a worker's current consumer to the worker's state.
  #observe(event: KafkaConsumerEvent, payload: KafkaConsumerEventPayload, w: Worker): void {
    switch (event) {
      case 'lag':
        this.#publishLag(w, lagPartitions(payload.detail))
        return
      case 'rebalance':
        w.rebalancing = true
        this.#runtime.log.info({ groupId: w.groupId }, 'Kafka consumer group rebalancing')
        return
      case 'join': {
        w.rebalancing = false
        this.#working(w)
        const detail = payload.detail as
          | { generationId?: number; assignments?: Array<{ partitions: number[] }> | null }
          | undefined
        this.#runtime.log.info(
          {
            groupId: w.groupId,
            generationId: detail?.generationId,
            ...(Array.isArray(detail?.assignments)
              ? { partitions: detail.assignments.reduce((count, { partitions }) => count + partitions.length, 0) }
              : {}),
          },
          'Kafka consumer joined its group',
        )
        return
      }
      case 'connect':
        this.#working(w)
        return
      case 'disconnect':
        if ((payload.detail as { reason?: string } | undefined)?.reason !== 'idle') {
          this.#disconnected(w)
        }
        return
      default:
        return
    }
  }

  // A broker disconnect of the worker's current consumer: unless a sign it works again comes within the grace, the
  // worker is down. Closing the consumer clears the timer.
  #disconnected(w: Worker): void {
    if (w.graceTimer !== undefined || w.down) {
      return
    }
    const grace = this.#runtime.config.disconnectGrace
    w.graceTimer = setTimeout(() => {
      w.graceTimer = undefined
      // A worker that drains for a stop is not down.
      if (w.run.abort.signal.aborted) {
        return
      }
      w.down = true
      this.#runtime.log.warn(
        { groupId: w.groupId, disconnectGraceMs: grace },
        'Kafka consumer disconnected from a broker past the grace',
      )
    }, Math.ceil(grace))
    // Health bookkeeping: it never keeps the process alive.
    w.graceTimer.unref?.()
  }

  // A sign the worker's current consumer works: a connect, a heartbeat, a join or a record read.
  #working(w: Worker): void {
    clearTimeout(w.graceTimer)
    w.graceTimer = undefined
    if (w.down) {
      w.down = false
      this.#runtime.log.info({ groupId: w.groupId }, 'Kafka consumer works again')
    }
  }

  /**
   * Stops dispatching, waits for in-flight records and their commits, then closes every consumer. The template closes
   * with its binding, after every instance drained. Idempotent: a call made while a stop is under way joins it.
   *
   * The wait is up to `drainTimeout`, or less when `timeLeft` leaves less, keeping 2 seconds of it to close. With no
   * `timeLeft`, or `Infinity`, it waits the full `drainTimeout`; with 2 seconds or less it does not wait.
   * @param timeLeft - What is left of the application's shutdown budget.
   */
  stop(timeLeft: Duration = Infinity): Promise<void> {
    if (this.#stopping !== undefined) {
      return this.#stopping
    }
    const run = this.#run
    // A stop after a finished one has no run left to drain.
    const stopping = run?.abort.signal.aborted ? Promise.resolve() : this.#stopRun(run, performance.now() + timeLeft)
    this.#stopping = stopping
    const clear = (): void => {
      if (this.#stopping === stopping) {
        this.#stopping = undefined
      }
    }
    stopping.then(clear, clear)
    return stopping
  }

  async #stopRun(run: Run | undefined, deadline: number): Promise<void> {
    this.#running = false
    this.#phase = 'stopped'
    run?.abort.abort()
    // Stop fetching at once; what is already buffered is left uncommitted for the next consumer of the group.
    for (const w of run?.workers ?? []) {
      w.stream?.pause?.()
    }
    // A run started while the previous one was still stopping is stopped only once that one has.
    await run?.after?.catch(() => undefined)

    const drainTimeout = Math.max(
      0,
      Math.min(this.#runtime.config.drainTimeout, deadline - performance.now() - CLOSE_GRACE),
    )
    const drained = run === undefined ? true : await this.#drain(run, drainTimeout)
    if (run !== undefined && !drained) {
      run.expired = true
      const inFlight = run.workers.reduce((count, w) => count + (w.session?.running.size ?? 0), 0)
      this.#runtime.log.warn(
        { drained: false, drainTimeoutMs: drainTimeout, inFlight },
        'Kafka consumers stopped before their records settled: those records are redelivered',
      )
    } else if (run !== undefined) {
      this.#runtime.log.info({ drained: true }, 'Kafka consumers drained')
    }
    // Drained together: a record or an ack of one consumer acts no more while another consumer is still closing.
    for (const w of run?.workers ?? []) {
      if (w.session !== undefined) {
        w.session.retired = true
      }
    }

    const errors: unknown[] = []
    for (const w of run?.workers ?? []) {
      try {
        await this.#closeWorker(w, !drained)
      } catch (error) {
        errors.push(error)
      }
    }
    // A loop stuck in a handler that outlived the drain never ends, so only a drained run waits for its loops.
    if (run !== undefined && drained) {
      await Promise.allSettled([...run.loops])
    }
    if (errors.length > 0) {
      throw errors[0]
    }
  }

  // Waits for the records in flight and then the commits they issued, up to `timeout`. True when all settled.
  async #drain(run: Run, timeout: Duration): Promise<boolean> {
    const settled = async (): Promise<true> => {
      await Promise.allSettled(run.workers.flatMap(w => (w.session === undefined ? [] : [...w.session.running])))
      await this.#commitsLanded(run.workers)
      return true
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    // Not unref'd: an unref'd timer could let the process exit in the middle of the drain.
    const expired = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), Math.ceil(timeout))
    })
    try {
      return await Promise.race([settled(), expired])
    } finally {
      clearTimeout(timer)
    }
  }

  // A main consumer is the listener's own: a retry consumer has a group id of its own and reports no lag.
  #isMain(w: Worker): boolean {
    return w.groupId === w.group.groupId
  }

  #publishLag(w: Worker, partitions: readonly KafkaPartitionLag[]): void {
    if (!lagChannel.hasSubscribers) {
      return
    }
    lagChannel.publish({
      instance: this.name,
      groupId: w.groupId,
      consumer: w.label,
      topics: w.topics,
      partitions,
    } satisfies KafkaLagMessage)
  }

  async #closeWorker(w: Worker, force: boolean): Promise<void> {
    const { stream, consumer } = w
    w.stream = undefined
    w.consumer = undefined
    clearTimeout(w.graceTimer)
    w.graceTimer = undefined
    w.down = false
    w.rebalancing = false
    // The last message of a consumer that was monitored, so a gauge drops its points.
    if (consumer !== undefined && this.#runtime.config.lagInterval !== undefined && this.#isMain(w)) {
      this.#publishLag(w, [])
    }
    // A record of a closed stream, or an ack saved from one, acts no more: its commit could only reach a closed stream.
    if (w.session !== undefined) {
      w.session.retired = true
    }

    const errors: unknown[] = []
    try {
      await stream?.close()
    } catch (error) {
      errors.push(error)
    }
    try {
      await consumer?.close(force)
    } catch (error) {
      errors.push(error)
      if (!force) {
        try {
          await consumer?.close(true)
        } catch (forced) {
          errors.push(forced)
        }
      }
    }
    if (errors.length > 0) {
      throw errors[0]
    }
  }

  // Builds the consumer plan from the instance's handlers: one consumer per (groupId, deserializers), each
  // holding a topic -> routes map so a single consumer can fan a message out to every listener on that topic.
  // Retry/dead-letter topics each route's strategy declares are collected onto the group for provisioning and
  // for the isolated retry consumers.
  #plan(): Map<string, Group> {
    const groups = new Map<string, Group>()
    // Distinct deserializer configs get distinct consumers even within the same group id.
    const deserIds = new Map<KafkaDeserializers, number>()
    // The first listener seen in each Kafka group id, with its resolved settings: every other one must match them.
    const settingsByGroup = new Map<string, { handler: string } & GroupSettings>()
    // The (source, group) pair behind each retry topic of the application: two pairs must not share one.
    const retryTopicOwners = new Map<string, { source: string; groupId: string }>()
    // The last listener seen on each topic of each Kafka group id: a batch listener shares its topic with no other.
    const topicReaders = new Map<string, { handler: string; batch: boolean }>()
    const batchTopics: Array<{ handler: string; topic: string; groupId: string }> = []

    for (const { provider, shared, listeners } of this.#handlers) {
      // A lazy handler that cannot be built fails the start, not its first record.
      if (shared) {
        provider.get()
      }
      for (const spec of listeners) {
        if (spec.topics.length === 0) {
          throw new ErrKafkaMissingTopic(String(spec.handlerName))
        }

        const groupId = spec.groupId ?? this.#runtime.config.groupId
        if (groupId === undefined) {
          throw new ErrKafkaMissingGroupID(
            String(spec.handlerName),
            'Set groupId on the listener: @KafkaListener({ topic: "orders", groupId: "orders" })',
            'Or set a default group id on the feature: .install(Kafka(k => k.groupId("orders")))',
          )
        }

        const { config } = this.#runtime
        const handler = String(spec.handlerName)
        checkListenerOption(handler, 'concurrency', spec.concurrency)
        checkListenerOption(handler, 'maxBuffered', spec.maxBuffered)
        const resolved: GroupSettings = {
          autocommit: spec.autocommit,
          concurrency: spec.concurrency ?? config.concurrency,
          maxBuffered: spec.maxBuffered ?? config.maxBuffered,
        }
        this.#checkGroup(spec, groupId, resolved, settingsByGroup)
        const errorHandling = this.#errorHandling(spec, groupId)
        const batch = this.#batchOf(spec, handler, resolved, errorHandling)

        const deserializers = spec.deserializers ?? this.#runtime.config.deserializers
        let deserId = deserIds.get(deserializers)
        if (deserId === undefined) {
          deserId = deserIds.size
          deserIds.set(deserializers, deserId)
        }
        const groupKey = `${groupId}::${deserId}`

        let group = groups.get(groupKey)
        if (group === undefined) {
          group = {
            groupId,
            deserializers: spec.deserializers,
            topics: new Set(),
            autocommit: resolved.autocommit,
            concurrency: resolved.concurrency,
            maxBuffered: resolved.maxBuffered,
            routes: new Map(),
            batches: new Map(),
            retryTopics: new Map(),
            deadLetterTopics: new Map(),
          }
          groups.set(groupKey, group)
        }

        const route: Route = {
          handlerName: spec.handlerName,
          provider,
          extract: compileArgs(spec.parameters),
          errorHandling,
          ...(batch === undefined
            ? {}
            : { batch: { extract: compileBatchArgs(spec.parameters), policy: batch.policy } }),
          ...(spec.schema === undefined ? {} : { schema: compileValidator(spec.schema.value)['~standard'] }),
        }

        // A listener that names a topic twice reads it once.
        for (const topic of new Set(spec.topics)) {
          const readerKey = JSON.stringify([groupId, topic])
          const reader = topicReaders.get(readerKey)
          if (reader !== undefined && (reader.batch || batch !== undefined)) {
            throw new ErrKafkaGroupConflict(
              errMessage(
                `Cannot start Kafka listener "${handler}": topic "${topic}" already has listener "${reader.handler}" in group "${groupId}", and a batch listener must be its topic's only one`,
              )
                .solutions(
                  'Give the listener its own group: @KafkaListener({ topic: "...", groupId: "..." })',
                  'Or handle the topic in one method',
                )
                .reference('@caffeinejs/kafka', ErrKafkaGroupConflict)
                .build(),
            )
          }
          topicReaders.set(readerKey, { handler, batch: batch !== undefined })
          if (batch !== undefined) {
            group.batches.set(topic, batch.size)
            batchTopics.push({ handler, topic, groupId })
          }
          group.topics.add(topic)
          let routes = group.routes.get(topic)
          if (routes === undefined) {
            routes = []
            group.routes.set(topic, routes)
          }
          routes.push(route)

          // Collect the strategy's retry + dead-letter topics, remembering the source topic each derives from
          // (provisioning inherits its partition count).
          const eh = route.errorHandling
          for (const retryTopic of eh.strategy.topics(topic, groupId)) {
            checkTopicName(retryTopic.topic, groupId)
            const owner = retryTopicOwners.get(retryTopic.topic)
            if (owner !== undefined && (owner.source !== topic || owner.groupId !== groupId)) {
              throw new ErrKafkaInvalidTopicName(
                errMessage(
                  `Cannot use Kafka topic "${retryTopic.topic}": source "${owner.source}" in group "${owner.groupId}" and source "${topic}" in group "${groupId}" both name it`,
                )
                  .solutions('Name the topics with retryTopics(policy, { topicNamer })')
                  .reference('@caffeinejs/kafka', ErrKafkaInvalidTopicName)
                  .build(),
              )
            }
            retryTopicOwners.set(retryTopic.topic, { source: topic, groupId })
            group.retryTopics.set(retryTopic.topic, { spec: retryTopic, source: topic })
          }
          // With the built-in recoverer, the strategy's dead-letter topic comes through its resolved name.
          const dlt =
            eh.deadLetterTopic !== undefined && eh.strategy.deadLetterTopic !== undefined
              ? eh.deadLetterTopic(topic)
              : eh.strategy.deadLetterTopic?.(topic, groupId)
          if (dlt !== undefined) {
            checkTopicName(dlt, groupId)
            if (!group.deadLetterTopics.has(dlt)) {
              group.deadLetterTopics.set(dlt, topic)
            }
          }
          // The built-in dead-letter topic is checked, not provisioned: one `deadLetter({ topic })` may serve many groups.
          const recovererTopic = eh.deadLetterTopic?.(topic)
          if (recovererTopic !== undefined) {
            checkTopicName(recovererTopic, groupId)
          }
        }
      }
    }

    // Checked last, whichever listener came first: a record of a retry topic belongs to its source topic's listener.
    for (const { handler, topic, groupId } of batchTopics) {
      const owner = retryTopicOwners.get(topic)
      if (owner?.groupId === groupId) {
        throw new ErrKafkaGroupConflict(
          errMessage(
            `Cannot start Kafka listener "${handler}": topic "${topic}" is a retry topic of source "${owner.source}" in group "${groupId}", and a batch listener cannot read it`,
          )
            .solutions('Give the listener its own group: @KafkaListener({ topic: "...", groupId: "..." })')
            .reference('@caffeinejs/kafka', ErrKafkaGroupConflict)
            .build(),
        )
      }
    }

    return groups
  }

  // The batch size and retry policy of a batch listener; undefined for a record listener. A batch runs alone in its
  // partition and is retried in place, so a listener that asks for more fails the start.
  #batchOf(
    spec: ListenerSpec,
    handler: string,
    settings: GroupSettings,
    errorHandling: RouteErrorHandling,
  ): { size: number; policy: RetryPolicy } | undefined {
    if (spec.batch === undefined || spec.batch === false) {
      return undefined
    }
    const size = spec.batch === true ? DEFAULT_BATCH_SIZE : spec.batch
    checkListenerOption(handler, 'batch', size)
    if (size > settings.maxBuffered) {
      throw new ErrKafkaInvalidOption(
        'batch',
        size,
        `is more than maxBuffered ${settings.maxBuffered}, so a batch of listener "${handler}" could never fill`,
        `Set batch to at most ${settings.maxBuffered} on @KafkaListener "${handler}"`,
        `Or raise maxBuffered to at least ${size}`,
      )
    }
    if (settings.concurrency > 1) {
      throw new ErrKafkaInvalidOption(
        'concurrency',
        settings.concurrency,
        `does not apply to batch listener "${handler}", which handles one batch of a partition at a time`,
        `Set concurrency: 1 on @KafkaListener "${handler}"`,
      )
    }
    const policy = blockingPolicy(errorHandling.strategy)
    if (policy === undefined) {
      throw new ErrKafkaInvalidOption(
        'batch',
        size,
        `needs blocking retry, and listener "${handler}" resolves to another retry strategy`,
        `Set a retry policy on listener "${handler}", such as @KafkaRetry({ attempts: 3 })`,
      )
    }
    return { size, policy }
  }

  // Kafka commits per group and partition, so a listener's `autocommit`, `concurrency` and `maxBuffered` are the whole
  // group's: every listener of a group id must resolve to the same values. `autocommit` means something only under
  // the `auto` ack mode.
  #checkGroup(
    spec: ListenerSpec,
    groupId: string,
    resolved: GroupSettings,
    seen: Map<string, { handler: string } & GroupSettings>,
  ): void {
    const handler = String(spec.handlerName)
    const { ackMode } = this.#runtime.config

    if (spec.autocommit !== undefined && ackMode !== 'auto') {
      throw new ErrKafkaGroupConflict(
        errMessage(`Cannot start Kafka listener "${handler}": autocommit is set but the ack mode is "${ackMode}"`)
          .solutions(
            'Remove autocommit from the @KafkaListener',
            'Or set the ack mode to auto: .install(Kafka(k => k.ackMode("auto")))',
          )
          .reference('@caffeinejs/kafka', ErrKafkaGroupConflict)
          .build(),
      )
    }

    const first = seen.get(groupId)
    if (first === undefined) {
      seen.set(groupId, { handler, ...resolved })
      return
    }

    const fmt = (setting: string, value: boolean | number | undefined): string => {
      if (value === undefined) {
        return 'unset'
      }
      return setting === 'autocommit' && typeof value === 'number' ? `${value}ms` : String(value)
    }
    for (const setting of ['autocommit', 'concurrency', 'maxBuffered'] as const) {
      if (first[setting] !== resolved[setting]) {
        throw new ErrKafkaGroupConflict(
          errMessage(
            `Cannot start Kafka listener "${handler}": its ${setting} ${fmt(setting, resolved[setting])} differs from ` +
              `${fmt(setting, first[setting])} on listener "${first.handler}" in group "${groupId}"`,
          )
            .solutions(
              `Set the same ${setting} on every @KafkaListener of group "${groupId}"`,
              'Or give the listener its own group: @KafkaListener({ topic: "...", groupId: "..." })',
            )
            .reference('@caffeinejs/kafka', ErrKafkaGroupConflict)
            .build(),
        )
      }
    }
  }

  // Reads the worker's stream into the session's lanes and starts each record its lanes allow: partitions in parallel,
  // each in order. Resolves once the run stopped (undefined) or the session failed (the failure, already reported),
  // after the failed session's records settled or `drainTimeout` passed; never rejects.
  async #pump(w: Worker): Promise<unknown> {
    const s = w.session!
    const signal = w.run.abort.signal
    // Read with the iterator itself, never `for await`: leaving that loop early would destroy the stream, and with it
    // the commits still queued for records already handled. Closing the stream is `#closeWorker`'s, after the drain.
    const records = s.stream[Symbol.asyncIterator]()
    const onStop = (): void => {
      s.interrupt?.()
      this.#wake(s)
    }
    // On a signal already aborted it never fires: the loop checks the signal before each read.
    signal.addEventListener('abort', onStop, { once: true })
    try {
      for (;;) {
        // Room for the next record: the lanes hold fewer than `maxBuffered`, and fewer commits are still landing than
        // the limit.
        while (
          !signal.aborted &&
          s.failure === undefined &&
          (s.lanes.waiting >= w.group.maxBuffered || w.commits.size >= MAX_PENDING_COMMITS)
        ) {
          await this.#changed(s)
        }
        if (signal.aborted || s.failure !== undefined) {
          break
        }

        const read = records.next()
        const interrupted = new Promise<'interrupted'>(resolve => {
          s.interrupt = () => resolve('interrupted')
        })
        let result: IteratorResult<KafkaMessage> | 'interrupted'
        try {
          result = await Promise.race([read, interrupted])
        } catch (error) {
          this.#fail(w, s, error)
          break
        } finally {
          s.interrupt = undefined
        }
        // An abandoned read needs no handler: the race already observes its rejection.
        if (result === 'interrupted') {
          break
        }
        // A stream that ends once the run stopped fails nothing: `#fail` reports only while the run goes on.
        if (result.done === true) {
          this.#fail(w, s, new ErrKafkaStreamEnded(w.groupId))
          break
        }
        if (signal.aborted) {
          break
        }
        this.#working(w)
        s.lanes.push(result.value, rawOf(result.value)?.orderKey)
        this.#schedule(w, s)
      }
    } finally {
      signal.removeEventListener('abort', onStop)
    }

    // A stopped run's records are the drain's to wait for.
    if (signal.aborted) {
      return undefined
    }
    await this.#settleFailed(w, s)
    s.retired = true
    return s.failure?.error
  }

  // Waits until the workers have no commit landing: a landed commit can issue one that was waiting for a slot.
  async #commitsLanded(workers: readonly Worker[]): Promise<void> {
    for (;;) {
      const landing = workers.flatMap(w => [...w.commits])
      if (landing.length === 0) {
        return
      }
      await Promise.allSettled(landing)
    }
  }

  // Waits, up to `drainTimeout`, for the failed session's running records and the commits they issued, so the reopened
  // stream does not hand their records to a second handler while the first still runs.
  async #settleFailed(w: Worker, s: Session): Promise<void> {
    const settled = (async (): Promise<void> => {
      await Promise.allSettled([...s.running])
      await this.#commitsLanded([w])
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.ceil(this.#runtime.config.drainTimeout))
      // Background work of the supervisor: it never keeps the process alive on its own.
      timer.unref?.()
    })
    try {
      await Promise.race([settled, expired])
    } finally {
      clearTimeout(timer)
    }
  }

  // Fails the session once: reports the failure at once (log, event and status), aborts its records' waits and ends
  // the pump's read or wait. A failure from a session already replaced or failed is ignored. `logged`: the error was
  // already logged as a record's failure.
  #fail(w: Worker, s: Session, error: unknown, at?: FailedAt, logged = false): void {
    if (s !== w.session || s.failure !== undefined) {
      return
    }
    s.failure = { error }
    s.abort.abort()
    s.interrupt?.()
    this.#wake(s)
    if (w.run.abort.signal.aborted) {
      return
    }
    if (!logged) {
      this.#runtime.log.error(
        { groupId: w.groupId, err: errorView(error, this.#runtime.config.errorDetail) },
        'Kafka consumer loop failed: the consumer reopens after a backoff',
      )
    }
    // A failure without a record keeps the record an earlier failure named: no commit has passed it yet.
    if (at !== undefined) {
      w.backoffUntil = at
    }
    w.run.failed.add(w)
    this.#emit('error', { groupId: w.groupId, error })
  }

  // True once a record of `s` must not act any more: the drain gave up on the run, or the session was retired or
  // replaced by a reopened one.
  #halted(w: Worker, s: Session): boolean {
    return w.run.expired || s.retired || s !== w.session
  }

  // True while a record may act: its session is live and its partition is still this consumer's.
  #acts(w: Worker, s: Session, message: KafkaMessage): boolean {
    return !this.#halted(w, s) && s.lanes.holds(message)
  }

  // False once the run stopped or the session failed, while the group is paused and while too many commits are landing.
  #mayStart(w: Worker, s: Session): boolean {
    return (
      !w.run.abort.signal.aborted &&
      s.failure === undefined &&
      !this.#halted(w, s) &&
      !this.#paused.has(w.group.groupId) &&
      w.commits.size < MAX_PENDING_COMMITS
    )
  }

  // Starts every record the lanes allow, and has the batches that are ready start on the next turn of the event loop:
  // by then the pump has read everything the stream already buffered, so a batch does not start with its first record.
  #schedule(w: Worker, s: Session): void {
    if (!this.#mayStart(w, s)) {
      return
    }
    for (const message of s.lanes.take()) {
      // Asked again for each: a failure hook of the one before may have paused the group, or stopped the container.
      if (this.#mayStart(w, s)) {
        this.#trackRunning(s, this.#handle(w, s, message))
      } else {
        s.lanes.release([message])
      }
    }
    if (s.batching === undefined && s.lanes.batchReady) {
      s.batching = setImmediate(() => {
        s.batching = undefined
        this.#startBatches(w, s)
      })
    }
  }

  #startBatches(w: Worker, s: Session): void {
    if (!this.#mayStart(w, s)) {
      return
    }
    for (const records of s.lanes.takeBatches()) {
      // Asked again for each, as in `#schedule`.
      if (this.#mayStart(w, s)) {
        this.#trackRunning(s, this.#handleBatch(w, s, records))
      } else {
        s.lanes.release(records)
      }
    }
    // The records taken made room: the pump may be waiting on `maxBuffered`.
    this.#wake(s)
  }

  // Counts a delivery as running until it settles, for the drain. `handled` never rejects.
  #trackRunning(s: Session, handled: Promise<void>): void {
    s.running.add(handled)
    void handled.finally(() => s.running.delete(handled))
  }

  // Delivers one record and settles it in its lanes, committing what the watermark passed. A rejection fails the
  // session: the record stays uncommitted. Never rejects.
  async #handle(w: Worker, s: Session, message: KafkaMessage, refused?: Error): Promise<void> {
    const pending: PendingCommit = { requested: false, settled: false }
    const { wrap } = this.#runtime.config
    try {
      await (handleChannel.hasSubscribers || wrap !== undefined
        ? this.#wrapDelivery(w, [message], () => this.#deliver(w, s, message, pending, refused))
        : this.#deliver(w, s, message, pending, refused))
    } catch (error) {
      // A record a join detached fails nothing: the partition's new owner handles it.
      if (!this.#halted(w, s) && !s.lanes.holds(message)) {
        s.lanes.settle(message, false)
        return
      }
      const logged = pending.reported !== undefined && Object.is(pending.reported.error, error)
      this.#fail(w, s, error, { topic: message.topic, partition: message.partition, offset: message.offset }, logged)
      return
    }
    pending.settled = true
    this.#settle(w, s, [message], pending.requested)
  }

  // Settles records of one partition, in offset order, in their lanes, commits what the watermark passed and starts what
  // may run next.
  #settle(w: Worker, s: Session, records: readonly KafkaMessage[], commit: boolean): void {
    if (this.#halted(w, s)) {
      return
    }
    let target: KafkaMessage | undefined
    for (const message of records) {
      // A record whose partition a join detached is not this consumer's any more: its replay keeps its own count.
      if (s.lanes.holds(message)) {
        const id = partitionKey(message)
        const counts = w.recoveryFailures.get(id)
        if (counts?.delete(message.offset) === true && counts.size === 0) {
          w.recoveryFailures.delete(id)
        }
      }
      target = s.lanes.settle(message, commit) ?? target
    }
    if (target !== undefined) {
      this.#issue(w, s, target)
    }
    // A failure without a record resets at the first record a healthy stream settles; one with a record, once a commit
    // past it lands (`#progressed`).
    if (w.backoffUntil === undefined && s.failure === undefined) {
      w.failures = 0
    }
    this.#wake(s)
    this.#schedule(w, s)
  }

  // Delivers one batch of a batch listener, part by part: a record that failed to deserialize, or whose value its schema
  // refused, is handled alone, in its place, and never reaches the listener. The schema runs before the parts are
  // delivered, so outside the `handle` span and `wrap`. A rejection fails the session at the first record still running:
  // that one and the ones after it stay uncommitted. Never rejects.
  async #handleBatch(w: Worker, s: Session, records: KafkaMessage[]): Promise<void> {
    const signal = s.lanes.signalOf(records[0])
    const pending: PendingCommit = { requested: false, settled: false }
    // Settling starts the next batch, which must not inherit the context a `handle` subscriber or the instance's `wrap`
    // runs this one in.
    const outside = AsyncLocalStorage.snapshot()
    const { wrap } = this.#runtime.config
    try {
      // Set: a batch lane exists only for a topic whose one route is a batch listener.
      const route = w.group.routes.get(records[0].topic)![0]
      // What the listener's schema made of each record, when it has one.
      let checks:
        | {
            readonly refusals: Map<KafkaMessage, ErrKafkaInvalidValue>
            readonly views: Map<KafkaMessage, KafkaMessage>
          }
        | undefined
      if (route.schema !== undefined) {
        checks = { refusals: new Map(), views: new Map() }
        for (const record of records) {
          signal.throwIfAborted()
          if (extractDeserError(record) !== undefined) {
            continue
          }
          const checked = await checkValue(route.schema, record, String(route.handlerName))
          if ('refused' in checked) {
            checks.refusals.set(record, checked.refused)
          } else {
            checks.views.set(record, checked.view)
          }
        }
      }
      const alone = (record: KafkaMessage): boolean =>
        extractDeserError(record) !== undefined || checks?.refusals.has(record) === true
      for (const part of splitBatch(records, alone)) {
        signal.throwIfAborted()
        // Handed its refusal: a second run of the schema cannot decide otherwise, nor call the batch listener with the
        // arguments of one record.
        if (part.length === 1 && alone(part[0])) {
          await this.#handle(w, s, part[0], checks?.refusals.get(part[0]))
          continue
        }
        const deliver = (): Promise<void> => this.#deliverBatch(w, s, part, pending, signal, outside, checks?.views)
        await (handleChannel.hasSubscribers || wrap !== undefined ? this.#wrapDelivery(w, part, deliver) : deliver())
      }
    } catch (error) {
      // None is held once a join revoked the partition: nothing failed, the new owner handles the records.
      const at = records.find(message => s.lanes.holds(message))
      if (at !== undefined) {
        const logged = pending.reported !== undefined && Object.is(pending.reported.error, error)
        this.#fail(w, s, error, { topic: at.topic, partition: at.partition, offset: at.offset }, logged)
      }
    }
    // The records a join revoked leave the lanes, also when their recovery stopped early. It does nothing for the rest.
    for (const message of records) {
      if (!s.lanes.holds(message)) {
        s.lanes.settle(message, false)
      }
    }
  }

  // Runs records of one partition through their topic's batch listener, retrying and recovering as `deliverBatch` says.
  // The listener gets the copy `views` holds for a record its schema checked; everything else keeps the records.
  #deliverBatch(
    w: Worker,
    s: Session,
    records: readonly KafkaMessage[],
    pending: PendingCommit,
    signal: AbortSignal,
    outside: <R>(fn: () => R) => R,
    views: ReadonlyMap<KafkaMessage, KafkaMessage> | undefined,
  ): Promise<void> {
    // Set: a batch lane exists only for a topic whose one route is a batch listener.
    const route = w.group.routes.get(records[0].topic)![0]
    const { extract, policy } = route.batch!
    const eh = route.errorHandling
    // The last call's own ack: one kept from an earlier, failed call never counts for a later one.
    let current = { acked: false, failed: false }

    return deliverBatch({
      records,
      policy,
      signal,
      classify: eh.classify,
      invoke: async (rest, attempt) => {
        const state = { acked: false, failed: false }
        current = state
        const last = rest[rest.length - 1]
        const context: KafkaBatchContext = {
          attempt,
          ack: (): Promise<void> => {
            if (state.failed) {
              return Promise.resolve()
            }
            if (eh.ackMode === 'auto') {
              return outside(() => this.#commitNow(w, s, last))
            }
            if (s.lanes.holds(last)) {
              state.acked = true
            } else if (!this.#halted(w, s) && s.lanes.request(last) === 'commit') {
              outside(() => this.#issue(w, s, last))
            }
            return Promise.resolve()
          },
        }
        try {
          const args = await extract(
            views === undefined ? rest : rest.map(record => views.get(record) ?? record),
            context,
          )
          // As for one record: a join or an expired drain in between means the listener never starts.
          if (!this.#acts(w, s, rest[0])) {
            return
          }
          await route.provider.get()[route.handlerName](...args)
        } catch (error) {
          state.failed = true
          throw error
        }
      },
      misnamed: (index, rest) => {
        const [{ topic, partition, offset }] = rest
        this.#runtime.log.warn(
          { groupId: w.groupId, topic, partition, offset: String(offset), records: rest.length, index },
          'A Kafka batch listener named a record its batch does not hold: the whole batch failed',
        )
      },
      retrying: (failed, error, attempt) => {
        // A batch whose partition a join revoked is not called again: the wait that follows rejects.
        if (this.#acts(w, s, failed[0])) {
          this.#report(w, failed[0], pending, 'retry', attempt, error, false, failed)
        }
      },
      recover: async (failed, error, attempt) => {
        if (!this.#acts(w, s, failed[0])) {
          return
        }
        this.#report(w, failed[0], pending, 'recover', attempt, error, false, failed)
        // Settled one by one, so a recoverer that rejects half-way has only the rest redelivered.
        for (const message of failed) {
          if (!this.#acts(w, s, message)) {
            return
          }
          // Each record counts its own recovery failures.
          pending.capped = undefined
          const ctx = {
            attempt,
            sourceTopic: message.topic,
            groupId: w.group.groupId,
            instance: this.#runtime.name,
          }
          await this.#runRecoverer(w, s, eh, message, pending, error, ctx, attempt)
          outside(() => this.#settle(w, s, [message], eh.ackMode !== 'auto'))
        }
      },
      settle: (done, named) => {
        // Naming a record says the ones before it are handled: under `manual` they need no ack.
        const commit = eh.ackMode === 'record' || (eh.ackMode === 'manual' && (named || current.acked))
        outside(() => this.#settle(w, s, done, commit))
      },
    })
  }

  // Runs `delivery` of a record, or of a batch, inside the instance's `wrap`, and that inside the `handle` channel when
  // it has subscribers: a subscriber's runner that is bypassed still leaves the delivery inside the instance's wrap.
  #wrapDelivery(w: Worker, records: readonly KafkaMessage[], delivery: () => Promise<void>): Promise<void> {
    const { wrap } = this.#runtime.config
    let wrapped = delivery
    if (wrap !== undefined) {
      const event = recordEvent(this.name, w.groupId, records[0], records)
      const runner: KafkaDeliveryRunner = fn => wrap(event, fn)
      wrapped = () => this.#enterRunners([runner], delivery, error => this.#warnWrap(error))
    }
    return handleChannel.hasSubscribers ? this.#traceDelivery(w, records, wrapped) : wrapped()
  }

  // Runs `delivery` of a record, or of a batch, inside the `handle` channel. The `wrap` runners its `start` subscribers
  // gave run around the delivery, the first outermost; whatever they do, it is delivered once and the delivery's own
  // promise decides the outcome.
  #traceDelivery(w: Worker, records: readonly KafkaMessage[], delivery: () => Promise<void>): Promise<void> {
    const runners: KafkaDeliveryRunner[] = []
    let open = true
    const ctx = Object.assign(recordEvent(this.name, w.groupId, records[0], records), {
      wrap: (runner: KafkaDeliveryRunner): void => {
        if (open) {
          runners.push(runner)
        }
      },
    }) satisfies KafkaHandleContext
    return handleChannel.tracePromise(() => {
      // Runs right after the `start` subscribers: a later `wrap` is ignored.
      open = false
      return this.#enterRunners(runners, delivery, error => this.#warnRunner(error))
    }, ctx)
  }

  // Runs `delivery` inside `runners`, the first outermost. Whatever a runner does, it is delivered once and the
  // delivery's own promise decides the outcome. `warn` gets what a runner threw, or `undefined` when none called its
  // function.
  #enterRunners(
    runners: readonly KafkaDeliveryRunner[],
    delivery: () => Promise<void>,
    warn: (error: unknown) => void,
  ): Promise<void> {
    let result: Promise<void> | undefined
    const deliver = (): Promise<void> => (result ??= delivery())
    // Runs runner `i` around the rest of the chain. Its `next` enters the rest once; a second call returns the first
    // value.
    const enter = (i: number): unknown => {
      if (i === runners.length) {
        return deliver()
      }
      let entered: { value: unknown } | undefined
      const next = (): unknown => {
        entered ??= { value: enter(i + 1) }
        return entered.value
      }
      const returned = runners[i]!(next)
      if (returned !== result && isThenable(returned)) {
        // The delivery's own promise decides the outcome: a runner's rejection is observed here and dropped.
        Promise.resolve(returned).catch(() => undefined)
      }
      return returned
    }
    try {
      enter(0)
    } catch (error) {
      warn(error)
    }
    if (result === undefined) {
      warn(undefined)
    }
    return result ?? deliver()
  }

  // A `wrap` runner threw (`error`), or returned without calling its function (`undefined`): logged once per engine.
  #warnRunner(error: unknown): void {
    if (this.#runnerWarned) {
      return
    }
    this.#runnerWarned = true
    const { log, config } = this.#runtime
    if (error === undefined) {
      log.warn('A Kafka handle subscriber wrap runner did not call its function: the record was delivered without it')
    } else {
      log.warn({ err: errorView(error, config.errorDetail) }, 'A Kafka handle subscriber wrap runner threw')
    }
  }

  // The instance's `wrap` threw (`error`), or returned without calling its function (`undefined`): logged once per
  // engine.
  #warnWrap(error: unknown): void {
    if (this.#wrapWarned) {
      return
    }
    this.#wrapWarned = true
    const { log, config } = this.#runtime
    if (error === undefined) {
      log.warn('The Kafka instance wrap did not call its function: the record was delivered without it')
    } else {
      log.warn({ err: errorView(error, config.errorDetail) }, 'The Kafka instance wrap threw')
    }
  }

  // Issues a commit when a slot is free; otherwise keeps it, the latest per partition, for the next free slot.
  #issue(w: Worker, s: Session, target: KafkaMessage): void {
    if (w.commits.size < MAX_PENDING_COMMITS) {
      this.#commit(w, s, target)
    } else {
      s.held.set(partitionKey(target), target)
    }
  }

  // Resolves at the session's next change: a record settled, a commit landed, a join, a failure or a stop.
  #changed(s: Session): Promise<void> {
    s.wake ??= Promise.withResolvers<void>()
    return s.wake.promise
  }

  #wake(s: Session): void {
    const wake = s.wake
    s.wake = undefined
    wake?.resolve()
  }

  // A group join: with the classic protocol it names the partitions this consumer owns now. The lanes stop committing
  // for the revoked ones and drop what was fetched for a partition before it was acquired.
  #rejoined(w: Worker, lanes: Lanes, s: Session | undefined, payload: KafkaConsumerEventPayload): void {
    const detail = payload.detail as
      | { generationId?: number; assignments?: Array<{ topic: string; partitions: number[] }> | null }
      | undefined
    if (detail?.assignments === undefined || detail.assignments === null) {
      return
    }
    const assigned = new Set(
      detail.assignments.flatMap(({ topic, partitions }) => partitions.map(partition => `${topic}:${partition}`)),
    )
    lanes.rejoin(detail.generationId ?? 0, assigned)
    // A partition this consumer lost counts its records' recovery failures afresh if it comes back.
    for (const id of [...w.recoveryFailures.keys()]) {
      if (!assigned.has(id)) {
        w.recoveryFailures.delete(id)
      }
    }
    if (s !== undefined) {
      // A commit waiting for a slot is no longer this consumer's to make once its partition is revoked.
      for (const id of [...s.held.keys()]) {
        if (!assigned.has(id)) {
          s.held.delete(id)
        }
      }
      this.#wake(s)
      this.#schedule(w, s)
    }
  }

  // A retry topic maps to its source topic, so routing is by that source, not the retry topic the record arrived on;
  // the attempt comes from the record's header.
  // Sets `pending.requested` when the record is to be committed; the caller commits it through the lanes. `refused` is
  // the error a batch's check already refused the record with: it is recovered with it, unchecked again.
  async #deliver(w: Worker, s: Session, message: KafkaMessage, pending: PendingCommit, refused?: Error): Promise<void> {
    const group = w.group
    const deserError = extractDeserError(message)
    // No listener runs for this record: recovery gets the bytes the broker sent, in place of the failure the wrappers
    // left on it. They are the engine's copies when the group keeps them, else the buffers the deserializer received.
    let keyBytes: Buffer | null | undefined
    if (deserError !== undefined) {
      const raw = rawOf(message)
      message.value = raw?.captured ? raw.value : deserError.rawValue
      if (deserError.payloadType === 'key') {
        keyBytes = raw?.captured ? raw.key : deserError.rawKey
        message.key = undefined
      }
    }

    // The `x-original-topic` header is provenance metadata only (a dead-letter listener must route by its actual
    // topic, not the origin), so a record on a non-retry topic dispatches by `message.topic` at attempt 1.
    const retryTopic = group.retryTopics.get(message.topic)
    const sourceTopic = retryTopic !== undefined ? retryTopic.source : message.topic
    const header = retryTopic !== undefined ? message.headers.get(RetryHeaders.ATTEMPT)?.toString() : undefined
    const attempt = retryTopic !== undefined ? parseAttempt(header) : 1

    const routes = group.routes.get(sourceTopic)
    if (routes === undefined) {
      return
    }

    // Every route runs in order and the record is committed once, after the last. A route that rejects ends the
    // record: later routes do not run, nothing is committed, and the rejection fails the loop.
    for (const route of routes) {
      // Once the session is retired, the drain gave up or a join revoked the partition, nothing more is dispatched.
      if (!this.#acts(w, s, message)) {
        return
      }
      // Refused before the listener runs: a deserialization failure first; then, in `#dispatch`, an invalid attempt
      // header; the schema runs only when the attempt header is valid.
      let refusal = refused
      let view = message
      if (refusal === undefined && deserError !== undefined) {
        refusal = new ErrKafkaDeserialization(message.topic, deserError.payloadType, keyBytes, {
          cause: deserError.error,
        })
      } else if (refusal === undefined && attempt !== undefined && route.schema !== undefined) {
        const checked = await checkValue(route.schema, message, String(route.handlerName))
        // The check can outlive the drain or a join that revoked the partition: the record then goes no further.
        if (!this.#acts(w, s, message)) {
          return
        }
        if ('refused' in checked) {
          refusal = checked.refused
        } else {
          view = checked.view
        }
      }
      const context = new KafkaContext({
        message: view,
        groupId: group.groupId,
        instance: this.#runtime.name,
        consumer: s.consumer,
        stream: s.stream,
        template: this.#template,
        sourceTopic,
        attempt: refusal !== undefined ? 0 : (attempt ?? 0),
      })
      await this.#dispatch(w, s, route, message, context, sourceTopic, attempt, header, pending, refusal)
    }
  }

  // Issues a record's commit without awaiting it: the library coalesces commits per partition, which awaiting each
  // would defeat. A rejected commit is requeued by the library or fails the stream, so at worst the record is
  // redelivered; stop() waits for the pending ones inside the drain.
  #commit(w: Worker, s: Session, message: KafkaMessage): void {
    // Checked when the commit is made: a join in between may have revoked the partition. Only a commit made counts as
    // progress.
    let made = false
    const committed = Promise.resolve().then(() => {
      if (this.#halted(w, s) || !s.lanes.owns(message)) {
        return undefined
      }
      made = true
      return message.commit()
    })
    void committed.then(
      () => {
        if (made) {
          this.#progressed(w, s, message)
        }
      },
      () => undefined,
    )
    this.#track(w, committed)
  }

  // An ack under `auto`: calls the record's own commit at once, unless the session or the partition is gone.
  #commitNow(w: Worker, s: Session, message: KafkaMessage): Promise<void> {
    if (this.#halted(w, s) || !s.lanes.owns(message)) {
      return Promise.resolve()
    }
    const committed = Promise.resolve(message.commit())
    void committed.then(
      () => this.#progressed(w, s, message),
      () => undefined,
    )
    this.#track(w, committed)
    return committed
  }

  // A commit of the live session landed: past the record whose failure grew the restart backoff, the backoff starts
  // over.
  #progressed(w: Worker, s: Session, message: KafkaMessage): void {
    const until = w.backoffUntil
    if (
      s === w.session &&
      s.failure === undefined &&
      until !== undefined &&
      message.topic === until.topic &&
      message.partition === until.partition &&
      message.offset >= until.offset
    ) {
      w.failures = 0
      w.backoffUntil = undefined
    }
  }

  // Counts a commit still landing, for the drain and the pending-commit limit. Its rejection is the caller's to see.
  // A landed commit frees a slot: a held commit takes it, and the pump and the lanes may go on.
  #track(w: Worker, commit: Promise<void>): void {
    const landed = commit.catch(() => undefined)
    w.commits.add(landed)
    void landed.finally(() => {
      w.commits.delete(landed)
      // Set: a commit is made only for a record of an opened session.
      const s = w.session!
      const [held] = s.held
      if (held !== undefined && w.commits.size < MAX_PENDING_COMMITS) {
        s.held.delete(held[0])
        this.#commit(w, s, held[1])
      }
      this.#wake(s)
      this.#schedule(w, s)
    })
  }

  // Folds the per-listener overrides over the instance-default error handling into one resolved policy. The
  // retry mechanism is a pluggable strategy; a plain `retry` policy becomes blocking retry (v3 behaviour).
  #errorHandling(spec: ListenerSpec, groupId: string): RouteErrorHandling {
    const config = this.#runtime.config
    const deadLetter = spec.deadLetter ?? config.deadLetter

    const strategy =
      spec.retryStrategy ??
      (spec.retry !== undefined ? blockingRetry(spec.retry) : undefined) ??
      config.retryStrategy ??
      blockingRetry(config.retry ?? { attempts: 1 })

    let recover = config.recoverer
    let deadLetterTopic: ((source: string) => string) | undefined
    const builtIn = recover === undefined && deadLetter !== undefined && deadLetter !== false
    if (builtIn) {
      const options = typeof deadLetter === 'object' ? deadLetter : {}
      if (options.topic === undefined) {
        // The strategy's dead-letter topic, when it names one, is where the built-in recoverer publishes.
        // Resolved once per source, so the topic recovery publishes to is the one start validated and provisioned.
        const resolved = new Map<string, string>()
        deadLetterTopic = (source: string): string => {
          let topic = resolved.get(source)
          if (topic === undefined) {
            topic = strategy.deadLetterTopic?.(source, groupId) ?? `${source}-${groupId}.DLT`
            resolved.set(source, topic)
          }
          return topic
        }
        const named = deadLetterTopic
        recover = (record, error, ctx) =>
          deadLetterRecoverer(this.#template, { ...options, topic: () => named(ctx.sourceTopic) })(record, error, ctx)
      } else {
        recover = deadLetterRecoverer(this.#template, options)
      }
    }

    return {
      strategy,
      classify: buildClassifier({
        notRetryable: config.notRetryable,
        retryable: config.retryable,
        classifier: config.classifier,
      }),
      recover,
      deadLetterTopic,
      deadLetter: builtIn,
      ackMode: config.ackMode,
    }
  }

  // Hands one delivery to the route's retry strategy, exposing the invoke/classify/forward/recover/commit
  // primitives as closures over this route, message, and context.
  async #dispatch(
    w: Worker,
    s: Session,
    route: Route,
    message: KafkaMessage,
    context: KafkaContext,
    sourceTopic: string,
    attempt: number | undefined,
    header: string | undefined,
    pending: PendingCommit,
    refusal?: Error,
  ): Promise<void> {
    const eh = route.errorHandling
    const signals = context[kSignals]
    // Ends the record's waits when the session fails or stops, or a join revokes its partition.
    const signal = s.lanes.signalOf(message)
    // The listener's last rejection not reported yet. A strategy that tries the record again reports it as `retry`;
    // one that only invokes again or forwards reports it at that next step; recovery reports it unless it recovers
    // that very error.
    let unreported: { error: unknown; attempt: number } | undefined
    // Called by a built-in strategy after the attempt that failed, before the next one starts. A record whose partition
    // a join revoked is not tried again here: its new owner handles it.
    const reportRetry = (error: unknown, attempt = context.attempt): void => {
      unreported = undefined
      if (this.#acts(w, s, message)) {
        this.#report(w, message, pending, 'retry', attempt, error, false)
      }
    }
    const reportUnreported = (): void => {
      if (unreported !== undefined) {
        reportRetry(unreported.error, unreported.attempt)
      }
    }

    // Under `record` and `manual`, `ctx.ack()` joins the record's one commit while the record runs; after it settled,
    // the lanes decide, so an ack never commits past an earlier record still running nor below a commit made. Under
    // `auto` it calls the record's own commit, unless the session can no longer act.
    if (eh.ackMode === 'auto') {
      signals.commit = (): Promise<void> => this.#commitNow(w, s, message)
    } else {
      signals.commit = (): Promise<void> => {
        if (!pending.settled) {
          pending.requested = true
        } else if (!this.#halted(w, s) && s.lanes.request(message) === 'commit') {
          this.#issue(w, s, message)
        }
        return Promise.resolve()
      }
    }

    const delivery: RetryDelivery = {
      message,
      sourceTopic,
      groupId: w.group.groupId,
      initialAttempt: attempt ?? 0,
      signal,
      get acked(): boolean {
        return signals.acked
      },
      get nacked(): boolean {
        return signals.nacked
      },
      get nackDelay(): Duration | undefined {
        return signals.nackDelay
      },
      reset: (n: number): void => {
        signals.attempt = n
        signals.acked = false
        signals.nacked = false
        signals.nackDelay = undefined
      },
      invoke: async (): Promise<void> => {
        reportUnreported()
        try {
          await this.#invoke(w, s, route, message, context)
        } catch (error) {
          unreported = { error, attempt: context.attempt }
          throw error
        }
      },
      [kRetrying]: reportRetry,
      classify: (error: unknown, n: number): boolean => eh.classify(error, n),
      sleepUntilReady: async (): Promise<void> => {
        // Only the engine's own retry topics carry a delay it honours: on any other topic the header is a producer's,
        // and honouring it would let that producer stall the consumer.
        const notBefore = message.headers.get(RetryHeaders.NOT_BEFORE)?.toString()
        // The retry consumer is the one in its own group, apart from the listener's; a main consumer that also
        // subscribes to a retry topic dispatches such a record at once rather than stall its other topics.
        const onRetryConsumer = w.groupId !== w.group.groupId
        if (notBefore === undefined || !onRetryConsumer || !w.group.retryTopics.has(message.topic)) {
          return
        }
        await sleep(Number(notBefore) - Date.now(), signal)
      },
      forward: async (topic: string, extra?: Record<string, KafkaHeaderValue>): Promise<void> => {
        if (!this.#acts(w, s, message)) {
          return
        }
        reportUnreported()
        const headers = new Map<string, KafkaHeaderValue | undefined>(message.headers)
        headers.set(RetryHeaders.ORIGINAL_TOPIC, sourceTopic)
        // The first forward records where the record was consumed, over whatever its producer stamped; a forward from a
        // retry topic keeps what the first one recorded.
        const fromSource = message.topic === sourceTopic
        if (
          fromSource ||
          (headers.get('x-original-partition') === undefined && headers.get('x-original-offset') === undefined)
        ) {
          headers.set('x-original-partition', String(message.partition))
          headers.set('x-original-offset', String(message.offset))
        }
        for (const [name, value] of Object.entries(extra ?? {})) {
          headers.set(name, value)
        }
        // The bytes the broker sent when the record kept them, else its deserialized key and value.
        const raw = rawOf(message)
        try {
          if (raw?.captured) {
            await this.#template[kSendBytes]({ topic, key: raw.key, value: raw.value, headers })
          } else {
            await this.#template[kSend]({ topic, key: message.key, value: message.value, headers })
          }
        } catch (error) {
          this.#report(w, message, pending, 'forward', context.attempt, error, false)
          throw error
        }
      },
      recover: async (error: unknown): Promise<void> => {
        // After an expired drain, once the session is retired or once a join revoked the partition, the record is
        // redelivered: nothing to recover.
        if (!this.#acts(w, s, message)) {
          return
        }
        let attempt = context.attempt
        if (unreported !== undefined && Object.is(unreported.error, error)) {
          attempt = unreported.attempt
          unreported = undefined
        }
        reportUnreported()
        this.#report(w, message, pending, 'recover', attempt, error, false)
        const ctx = {
          attempt: context.attempt,
          sourceTopic,
          groupId: context.groupId,
          instance: context.instance,
        }
        await this.#runRecoverer(w, s, eh, message, pending, error, ctx, attempt)
      },
      // Both only mark the record: it is committed once, after every route settled. `auto` leaves commits to the
      // library's autocommit; `manual` relies on the handler's ctx.ack() for a success.
      commitSuccess: (): Promise<void> => {
        if (eh.ackMode === 'record' && !signals.acked) {
          pending.requested = true
        }
        return Promise.resolve()
      },
      commitAdvance: (): Promise<void> => {
        if (eh.ackMode !== 'auto') {
          pending.requested = true
        }
        return Promise.resolve()
      },
    }

    // Refused before the listener ran: its key or value could not be deserialized, its value failed the schema, or, on a
    // retry topic, its attempt header is missing or malformed. It is recovered and never retried.
    if (refusal !== undefined || attempt === undefined) {
      await delivery.recover(refusal ?? new ErrKafkaInvalidRetryAttempt(message.topic, header))
      await delivery.commitAdvance()
      return
    }
    return eh.strategy.dispatch(delivery)
  }

  async #invoke(w: Worker, s: Session, route: Route, message: KafkaMessage, context: KafkaContext): Promise<void> {
    if (!this.#acts(w, s, message)) {
      return
    }
    // The listener's own copy of the record, which holds its schema's output.
    const args = await route.extract(context.message, context)
    // Arguments can resolve after the drain gave up on this run or a join revoked its partition; the handler then
    // never starts.
    if (!this.#acts(w, s, message)) {
      return
    }
    await route.provider.get()[route.handlerName](...args)
  }

  // Runs the route's recoverer, if it has one, on a record whose failure was reported. Rejects when the recoverer does,
  // until `maxRecoveryFailures` is reached.
  async #runRecoverer(
    w: Worker,
    s: Session,
    eh: RouteErrorHandling,
    message: KafkaMessage,
    pending: PendingCommit,
    error: unknown,
    ctx: RecoverContext,
    attempt: number,
  ): Promise<void> {
    if (eh.recover === undefined) {
      return
    }
    try {
      await eh.recover(message, error, ctx)
    } catch (recoverError) {
      const stage = eh.deadLetter ? 'dead-letter' : 'recoverer'
      this.#recoveryFailed(w, s, message, pending, recoverError, stage, attempt)
    }
  }

  // A recoverer or dead-letter publish rejected: reports it and rethrows, so the record
  // stays uncommitted and the loop fails. Under `maxRecoveryFailures`, the nth failed delivery of the record returns
  // instead, and the record is treated as recovered.
  #recoveryFailed(
    w: Worker,
    s: Session,
    message: KafkaMessage,
    pending: PendingCommit,
    error: unknown,
    stage: 'dead-letter' | 'recoverer',
    attempt: number,
  ): void {
    const { maxRecoveryFailures } = this.#runtime.config
    // A record of a retired or replaced session, or of a partition a join detached, neither reports nor counts: the
    // replay of the record does.
    if (this.#halted(w, s) || !s.lanes.holds(message)) {
      throw error
    }
    if (maxRecoveryFailures === undefined) {
      this.#report(w, message, pending, stage, attempt, error, false)
      throw error
    }

    // One count per delivery of the record, whichever of its listeners failed recovery; the record's count is cleared
    // once it settles.
    if (pending.capped === undefined) {
      const id = partitionKey(message)
      let counts = w.recoveryFailures.get(id)
      if (counts === undefined) {
        counts = new Map()
        w.recoveryFailures.set(id, counts)
      }
      const failures = (counts.get(message.offset) ?? 0) + 1
      // Re-inserted, so the map runs from the least to the most recently failed record.
      counts.delete(message.offset)
      counts.set(message.offset, failures)
      // At most `concurrency` records of a partition run, and fail, in one session: past that, the least recently
      // failed one is not being read again.
      if (counts.size > w.group.concurrency) {
        const [stale] = counts.keys()
        counts.delete(stale)
      }
      pending.capped = failures >= maxRecoveryFailures
    }
    this.#report(w, message, pending, stage, attempt, error, pending.capped)
    if (!pending.capped) {
      throw error
    }
  }

  // Reports one failure of a record, or of the `records` of a batch, `message` the first of them: the `failure` channel,
  // `onFailure` and the log. The hook only observes: neither its throw nor its rejection reaches the record or the
  // process.
  #report(
    w: Worker,
    message: KafkaMessage,
    pending: PendingCommit,
    stage: KafkaFailureStage,
    attempt: number,
    error: unknown,
    capped: boolean,
    records: readonly KafkaMessage[] = [message],
  ): void {
    pending.reported = { error }
    const { config, log } = this.#runtime
    const failure = Object.assign(recordEvent(this.name, w.groupId, message, records), {
      stage,
      attempt,
      error,
      capped,
    }) satisfies KafkaFailure
    if (failureChannel.hasSubscribers) {
      failureChannel.publish(failure)
    }
    if (config.onFailure !== undefined) {
      try {
        const result: unknown = config.onFailure(failure)
        Promise.resolve(result).catch(() => undefined)
      } catch {
        // Ignored: see above.
      }
    }
    const fields = {
      groupId: w.groupId,
      stage,
      topic: message.topic,
      partition: message.partition,
      offset: String(message.offset),
      ...(records.length > 1
        ? { lastOffset: String(records[records.length - 1].offset), records: records.length }
        : {}),
      attempt,
      err: errorView(error, config.errorDetail),
    }
    if (stage === 'retry') {
      log.warn(fields, 'Kafka record failed')
    } else {
      log.error({ ...fields, capped }, 'Kafka record failed')
    }
  }
}
