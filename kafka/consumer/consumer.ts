import { type Provider, Scopes } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type {
  ConsumerClient,
  ConsumerStream,
  DeserializationErrorRecord,
  KafkaAckMode,
  KafkaConsumerEvent,
  KafkaConsumerEventPayload,
  KafkaDeserializers,
  KafkaFallbackMode,
  KafkaMessage,
} from '../config.js'
import { getHandlerListeners, type ListenerSpec } from '../decorators/registrar.js'
import {
  ErrKafkaAutocommitConflict,
  ErrKafkaMissingGroupID,
  ErrKafkaMissingTopic,
  ErrKafkaStreamEnded,
} from '../errors.js'
import {
  type BackOff,
  buildClassifier,
  deadLetterRecoverer,
  delayFor,
  type ErrorClassifier,
  type KafkaRecoverer,
  sleep,
} from '../retry/error_handling.js'
import { blockingRetry, type RetryDelivery, type RetryStrategy } from '../retry/retry.js'
import type { KafkaRuntime } from '../runtime.js'
import { DEFAULT_INSTANCE, Keys, RetryHeaders } from '../symbols.js'
import type { KafkaTemplate } from '../template.js'
import { KafkaContext, kSignals } from './context.js'
import { type DeserError, extractDeserError, wrapDeserializers } from './deser.js'
import { compileArgs } from './pick_compiler.js'
import { type DeclaredTopics, provisionTopics } from './provisioning.js'

type HandlerInstance = Record<string | symbol, (...args: unknown[]) => unknown>

/**
 * Lifecycle state of a {@link KafkaListenerContainer}, for health checks. `failed`: a consumer's loop failed and it is
 * reopening after a backoff.
 */
export type KafkaContainerStatus = 'idle' | 'starting' | 'running' | 'rebalancing' | 'failed' | 'stopped'

type EventListener = (payload: KafkaConsumerEventPayload) => void

/** The container's events: the consumers' lifecycle events, plus `error` when a consume loop fails. */
type ContainerEvent = KafkaConsumerEvent | 'error'

// How long a failed consumer waits before each reopen: 1 s, doubling, at most 30 s.
const RESTART_BACKOFF: BackOff = { type: 'exponential', delay: 1 * Second, max: 30 * Second }

// Commits are issued without awaiting each one; past this many still landing, a consumer waits before its next record.
const MAX_PENDING_COMMITS = 1024

/** The resolved error-handling policy for one route (per-listener overrides folded over instance defaults). */
interface RouteErrorHandling {
  strategy: RetryStrategy
  classify: ErrorClassifier
  recover?: KafkaRecoverer
  onError?: (error: unknown, message: KafkaMessage) => void
  ackMode: KafkaAckMode
}

/** A resolved dispatch target: which class, which method, how to obtain the instance, and how to pick args. */
interface Route {
  handlerName: string | symbol
  provider: Provider<HandlerInstance>
  requestScoped: boolean
  extract: (message: KafkaMessage, context: KafkaContext) => unknown[] | Promise<unknown[]>
  errorHandling: RouteErrorHandling
}

/** A consumer group: one platformatic `Consumer` subscribed to the union of its listeners' topics. */
interface Group extends DeclaredTopics {
  groupId: string
  deserializers?: KafkaDeserializers
  topics: Set<string>
  autocommit?: boolean | number
  routes: Map<string, Route[]>
}

/** One start-to-stop lifetime of the container. */
interface Run {
  readonly abort: AbortController
  /** Resolves when `abort` aborts, for waits that must end with the run. */
  readonly stopped: Promise<void>
  /** The stop of the run before this one, still finishing when this one started; this run's stop waits for it. */
  readonly after?: Promise<void>
  expired: boolean
  readonly workers: Worker[]
  readonly loops: Set<Promise<void>>
  readonly failed: Set<Worker>
}

/** One consumer of a group (or of its retry topics) and the stream it reads. */
interface Worker {
  readonly run: Run
  readonly group: Group
  readonly groupId: string
  readonly topics: string[]
  readonly autocommit: boolean | number | undefined
  readonly deserializers: KafkaDeserializers // already wrapped
  readonly fallbackMode: KafkaFallbackMode
  consumer?: ConsumerClient
  stream?: ConsumerStream
  inflight?: Promise<void>
  readonly commits: Set<Promise<void>>
  failures: number
}

/** The one commit decision for a record, shared by every route it is dispatched to. */
interface PendingCommit {
  requested: boolean
}

/**
 * The engine of one Kafka instance. It groups the instance's `@KafkaListener` methods by group id, opens one
 * consumer per group (plus an isolated retry consumer when a strategy declares retry topics), and dispatches each
 * message through the route's {@link RetryStrategy}. The default instance's engine is injectable by this class.
 * It starts during `container.init()` and stops during `container.dispose()`.
 */
export class KafkaListenerContainer {
  readonly #runtime: KafkaRuntime
  readonly #template: KafkaTemplate
  readonly #listeners = new Map<ContainerEvent, Set<EventListener>>()
  #status: KafkaContainerStatus = 'idle'
  #running = false
  #run?: Run
  #starting?: Promise<void>
  #stopping?: Promise<void>

  constructor(runtime: KafkaRuntime, template: KafkaTemplate) {
    this.#runtime = runtime
    this.#template = template
  }

  /** The name of the kafka instance this engine serves. */
  get name(): string {
    return this.#runtime.name
  }

  /** The current lifecycle state, for health checks. */
  status(): KafkaContainerStatus {
    return this.#status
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
   * Wires and starts one consumer per group (plus a retry consumer when needed). Idempotent: a call while a start is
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
    const abort = new AbortController()
    const stopped = new Promise<void>(resolve =>
      abort.signal.addEventListener('abort', () => resolve(), { once: true }),
    )
    const run: Run = {
      abort,
      stopped,
      after: previous,
      expired: false,
      workers: [],
      loops: new Set(),
      failed: new Set(),
    }
    this.#run = run
    this.#status = 'starting'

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
        // In record/manual ack modes the engine owns commits, so platformatic autocommit is disabled.
        await this.#open(
          this.#addWorker(
            run,
            group,
            group.groupId,
            [...group.topics],
            ackMode === 'auto' ? group.autocommit : false,
            wrapDeserializers(group.deserializers ?? config.deserializers),
            config.fallbackMode,
          ),
        )

        // Retry topics get their own consumer + group so their block-and-sleep delay never stalls the main topic.
        // They carry the instance's wire format (the template re-serialized the record), so use its deserializers.
        if (group.retryTopics.size > 0) {
          if (run.abort.signal.aborted) {
            return
          }
          await this.#open(
            this.#addWorker(
              run,
              group,
              `${group.groupId}-retry`,
              [...group.retryTopics.keys()],
              ackMode === 'auto',
              wrapDeserializers(config.deserializers),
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
      throw error
    }

    if (!run.abort.signal.aborted) {
      this.#status = run.failed.size === 0 ? 'running' : 'failed'
    }
  }

  #addWorker(
    run: Run,
    group: Group,
    groupId: string,
    topics: string[],
    autocommit: boolean | number | undefined,
    deserializers: KafkaDeserializers,
    fallbackMode: KafkaFallbackMode,
  ): Worker {
    const worker: Worker = {
      run,
      group,
      groupId,
      topics,
      autocommit,
      deserializers,
      fallbackMode,
      commits: new Set(),
      failures: 0,
    }
    run.workers.push(worker)
    return worker
  }

  // Opens the worker's consumer and stream. A first open (from `start()`) also starts the worker's supervisor; a
  // reopen comes from that supervisor, which then pumps the new stream itself.
  async #open(w: Worker, supervise = true): Promise<void> {
    const consumer = this.#runtime.clients.createConsumer(this.#runtime.config, w.groupId)
    w.consumer = consumer
    this.#forwardEvents(consumer)

    w.stream = await consumer.consume({
      topics: w.topics,
      autocommit: w.autocommit,
      deserializers: w.deserializers,
      fallbackMode: w.fallbackMode,
    })
    if (w.run.abort.signal.aborted) {
      await this.#closeWorker(w, true).catch(() => undefined)
      return
    }

    if (supervise) {
      const loop = this.#supervise(w)
      w.run.loops.add(loop)
      void loop.finally(() => w.run.loops.delete(loop))
    }
  }

  // Owns every status transition of one worker: pumps its stream and, when the loop fails, reports it, closes the
  // consumer and reopens it after a growing backoff, until the run stops. Never rejects.
  async #supervise(w: Worker): Promise<void> {
    const signal = w.run.abort.signal
    for (;;) {
      const failure = await this.#pump(w)
      if (signal.aborted) {
        return
      }

      w.run.failed.add(w)
      this.#status = 'failed'
      // Reported before the cleanup, which a stop arriving meanwhile would otherwise cut short.
      this.#emit('error', { groupId: w.groupId, error: failure })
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
          this.#emit('error', { groupId: w.groupId, error: openError })
        }
      }

      if (signal.aborted) {
        await this.#closeWorker(w, true).catch(() => undefined)
        return
      }
      w.run.failed.delete(w)
      if (w.run.failed.size === 0) {
        this.#status = 'running'
      }
    }
  }

  // Bridges a consumer's normalized lifecycle events to this engine's listeners + status.
  #forwardEvents(consumer: ConsumerClient): void {
    if (consumer.on === undefined) {
      return
    }
    const events: KafkaConsumerEvent[] = ['join', 'leave', 'rebalance', 'connect', 'disconnect', 'lag']
    for (const event of events) {
      consumer.on(event, payload => {
        const failed = (this.#run?.failed.size ?? 0) > 0
        if (event === 'rebalance' && this.#running && !failed) {
          this.#status = 'rebalancing'
        } else if (event === 'join' && this.#running) {
          this.#status = failed ? 'failed' : 'running'
        }
        this.#emit(event, payload)
      })
    }
  }

  /**
   * Stops dispatching, waits up to `drainTimeout` for in-flight records and their commits, then closes every consumer
   * and the producer. Idempotent.
   */
  stop(): Promise<void> {
    if (this.#stopping !== undefined) {
      return this.#stopping
    }
    const run = this.#run
    // A stop after a finished one has no run left to drain, but closes a producer a later send opened.
    const stopping = run !== undefined && run.abort.signal.aborted ? this.#template.close() : this.#stopRun(run)
    this.#stopping = stopping
    const clear = (): void => {
      if (this.#stopping === stopping) {
        this.#stopping = undefined
      }
    }
    stopping.then(clear, clear)
    return stopping
  }

  async #stopRun(run: Run | undefined): Promise<void> {
    this.#running = false
    this.#status = 'stopped'
    run?.abort.abort()
    // Stop fetching at once; what is already buffered is left uncommitted for the next consumer of the group.
    for (const w of run?.workers ?? []) {
      w.stream?.pause?.()
    }
    // A run started while the previous one was still stopping is stopped only once that one has.
    await run?.after?.catch(() => undefined)

    const drained = run === undefined ? true : await this.#drain(run)
    if (run !== undefined && !drained) {
      run.expired = true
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
    try {
      await this.#template.close()
    } catch (error) {
      errors.push(error)
    }
    if (errors.length > 0) {
      throw errors[0]
    }
  }

  // Waits for the records in flight and then the commits they issued, up to `drainTimeout`. True when all settled.
  async #drain(run: Run): Promise<boolean> {
    const settled = async (): Promise<true> => {
      await Promise.allSettled(run.workers.flatMap(w => (w.inflight === undefined ? [] : [w.inflight])))
      await Promise.allSettled(run.workers.flatMap(w => [...w.commits]))
      return true
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    // Not unref'd: an unref'd timer could let the process exit in the middle of the drain.
    const expired = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), Math.ceil(this.#runtime.config.drainTimeout))
    })
    try {
      return await Promise.race([settled(), expired])
    } finally {
      clearTimeout(timer)
    }
  }

  async #closeWorker(w: Worker, force: boolean): Promise<void> {
    const { stream, consumer } = w
    w.stream = undefined
    w.consumer = undefined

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

  // Builds the consumer plan from the labelled handler classes: one consumer per (groupId, deserializers), each
  // holding a topic -> routes map so a single consumer can fan a message out to every listener on that topic.
  // Retry/dead-letter topics each route's strategy declares are collected onto the group for provisioning and
  // for the isolated retry consumer.
  #plan(): Map<string, Group> {
    const container = this.#runtime.container
    const groups = new Map<string, Group>()
    // Distinct deserializer configs get distinct consumers even within the same group id.
    const deserIds = new Map<KafkaDeserializers, number>()
    // The first listener seen in each Kafka group id, with its autocommit: every other one must match it.
    const autocommitByGroup = new Map<string, { handler: string; autocommit: boolean | number | undefined }>()

    for (const { key, binding } of container.getBindingsByLabel(Keys.KAFKA_HANDLER)) {
      // Only handlers tagged for this instance (untagged handlers belong to the default instance).
      const instance = (binding.tags.get(Keys.KAFKA_INSTANCE) as string | undefined) ?? DEFAULT_INSTANCE
      if (instance !== this.#runtime.name) {
        continue
      }

      const specs = getHandlerListeners(binding.type as Function)
      const requestScoped = container.hasScopeInGraph(key, Scopes.REQUEST)

      for (const spec of specs) {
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

        this.#checkAutocommit(spec, groupId, autocommitByGroup)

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
            deserializers,
            topics: new Set(),
            autocommit: spec.autocommit,
            routes: new Map(),
            retryTopics: new Map(),
            deadLetterTopics: new Map(),
          }
          groups.set(groupKey, group)
        }

        const route: Route = {
          handlerName: spec.handlerName,
          provider: container.wrapBinding<HandlerInstance>(binding),
          requestScoped,
          extract: compileArgs(spec.parameters),
          errorHandling: this.#errorHandling(spec),
        }

        for (const topic of spec.topics) {
          group.topics.add(topic)
          let routes = group.routes.get(topic)
          if (routes === undefined) {
            routes = []
            group.routes.set(topic, routes)
          }
          routes.push(route)

          // Collect the strategy's retry + dead-letter topics, remembering the source topic each derives from
          // (provisioning inherits its partition count).
          for (const retryTopic of route.errorHandling.strategy.topics(topic)) {
            group.retryTopics.set(retryTopic.topic, { spec: retryTopic, source: topic })
          }
          const dlt = route.errorHandling.strategy.deadLetterTopic?.(topic)
          if (dlt !== undefined && !group.deadLetterTopics.has(dlt)) {
            group.deadLetterTopics.set(dlt, topic)
          }
        }
      }
    }

    return groups
  }

  // Kafka commits per group and partition, so a listener's `autocommit` is the whole group's: every listener of a
  // group id must agree on it, and it means something only under the `auto` ack mode.
  #checkAutocommit(
    spec: ListenerSpec,
    groupId: string,
    seen: Map<string, { handler: string; autocommit: boolean | number | undefined }>,
  ): void {
    const handler = String(spec.handlerName)
    const { ackMode } = this.#runtime.config

    if (spec.autocommit !== undefined && ackMode !== 'auto') {
      throw new ErrKafkaAutocommitConflict(
        errMessage(`Cannot start Kafka listener "${handler}": autocommit is set but the ack mode is "${ackMode}"`)
          .solutions(
            'Remove autocommit from the @KafkaListener',
            'Or set the ack mode to auto: .install(Kafka(k => k.ackMode("auto")))',
          )
          .reference('@caffeinejs/kafka', ErrKafkaAutocommitConflict)
          .build(),
      )
    }

    const first = seen.get(groupId)
    if (first === undefined) {
      seen.set(groupId, { handler, autocommit: spec.autocommit })
      return
    }
    if (first.autocommit !== spec.autocommit) {
      const fmt = (value: boolean | number | undefined): string => (value === undefined ? 'unset' : String(value))
      throw new ErrKafkaAutocommitConflict(
        errMessage(
          `Cannot start Kafka listener "${handler}": its autocommit ${fmt(spec.autocommit)} differs from ` +
            `${fmt(first.autocommit)} on listener "${first.handler}" in group "${groupId}"`,
        )
          .solutions(
            `Set the same autocommit on every @KafkaListener of group "${groupId}"`,
            'Or give the listener its own group: @KafkaListener({ topic: "...", groupId: "..." })',
          )
          .reference('@caffeinejs/kafka', ErrKafkaAutocommitConflict)
          .build(),
      )
    }
  }

  // Consumes the worker's stream and dispatches each message to its topic's routes. Resolves with the failure that
  // ended the loop, or undefined once the run stopped; never rejects. A stream that ends while the run is live is a
  // failure too.
  async #pump(w: Worker): Promise<unknown> {
    const signal = w.run.abort.signal
    // Read with the iterator itself, never `for await`: leaving that loop early would destroy the stream, and with it
    // the commits still queued for records already handled. Closing the stream is `#closeWorker`'s, after the drain.
    const records = w.stream![Symbol.asyncIterator]()
    try {
      for (;;) {
        const { value: message, done } = await records.next()
        if (done === true) {
          break
        }
        if (signal.aborted) {
          return undefined
        }
        w.inflight = this.#deliver(w, message)
        await w.inflight
        w.inflight = undefined
        w.failures = 0
        while (w.commits.size >= MAX_PENDING_COMMITS && !signal.aborted) {
          await Promise.race([...w.commits, w.run.stopped])
        }
        // Checked before the next read, which would take another record from the stream.
        if (signal.aborted) {
          return undefined
        }
      }
      return signal.aborted ? undefined : new ErrKafkaStreamEnded(w.groupId)
    } catch (error) {
      w.inflight = undefined
      return signal.aborted ? undefined : error
    }
  }

  // Retry-topic records carry the origin topic + attempt in headers, so routing is by the source topic, not the
  // (possibly retry) topic the record arrived on.
  async #deliver(w: Worker, message: KafkaMessage): Promise<void> {
    const group = w.group
    const deserError = extractDeserError(message)
    if (deserError !== undefined) {
      await this.#handleDeserError(w, deserError, message)
      return
    }

    // The `x-original-topic` header only redirects routing on the engine's own retry topics. Elsewhere the
    // header is provenance metadata (a dead-letter listener must route by its actual topic, not the origin),
    // so a record on any non-retry topic dispatches by `message.topic` at attempt 1.
    const onRetryTopic = group.retryTopics.has(message.topic)
    const origin = message.headers.get(RetryHeaders.ORIGINAL_TOPIC) ?? message.topic
    const sourceTopic = onRetryTopic ? origin : message.topic
    const attempt = onRetryTopic ? Number(message.headers.get(RetryHeaders.ATTEMPT) ?? '1') : 1

    const routes = group.routes.get(sourceTopic)
    if (routes === undefined) {
      return
    }

    // Every route runs in order and the record is committed once, after the last. A route that rejects ends the
    // record: later routes do not run, nothing is committed, and the rejection fails the loop.
    const pending: PendingCommit = { requested: false }
    for (const route of routes) {
      // After an expired drain, nothing more is dispatched for this run: the record is redelivered.
      if (w.run.expired) {
        return
      }
      const context = new KafkaContext({
        message,
        groupId: group.groupId,
        instance: this.#runtime.name,
        consumer: w.consumer!,
        stream: w.stream!,
        template: this.#template,
        sourceTopic,
        attempt,
      })
      await this.#dispatch(w, route, message, context, sourceTopic, attempt, pending)
    }
    if (pending.requested) {
      this.#commit(w, message)
    }
  }

  // Issues a record's commit without awaiting it: the library coalesces commits per partition, which awaiting each
  // would defeat. A rejected commit is requeued by the library or fails the stream, so at worst the record is
  // redelivered; stop() waits for the pending ones inside the drain.
  #commit(w: Worker, message: KafkaMessage): void {
    if (w.run.expired) {
      return
    }
    this.#track(
      w,
      Promise.resolve().then(() => message.commit()),
    )
  }

  // Counts a commit still landing, for the drain and the pending-commit limit. Its rejection is the caller's to see.
  #track(w: Worker, commit: Promise<void>): void {
    const landed = commit.catch(() => undefined)
    w.commits.add(landed)
    void landed.finally(() => w.commits.delete(landed))
  }

  // Folds the per-listener overrides over the instance-default error handling into one resolved policy. The
  // retry mechanism is a pluggable strategy; a plain `retry` policy becomes blocking retry (v3 behaviour).
  #errorHandling(spec: ListenerSpec): RouteErrorHandling {
    const config = this.#runtime.config
    const deadLetter = spec.deadLetter ?? config.deadLetter

    let recover = config.recoverer
    if (recover === undefined && deadLetter !== undefined && deadLetter !== false) {
      recover = deadLetterRecoverer(this.#template, typeof deadLetter === 'object' ? deadLetter : {})
    }

    const strategy =
      spec.retryStrategy ??
      (spec.retry !== undefined ? blockingRetry(spec.retry) : undefined) ??
      config.retryStrategy ??
      blockingRetry(config.retry ?? { attempts: 1 })

    return {
      strategy,
      classify: buildClassifier({
        notRetryable: config.notRetryable,
        retryable: config.retryable,
        classifier: config.classifier,
      }),
      recover,
      onError: config.onError,
      ackMode: config.ackMode,
    }
  }

  // Hands one delivery to the route's retry strategy, exposing the invoke/classify/forward/recover/commit
  // primitives as closures over this route, message, and context.
  #dispatch(
    w: Worker,
    route: Route,
    message: KafkaMessage,
    context: KafkaContext,
    sourceTopic: string,
    attempt: number,
    pending: PendingCommit,
  ): Promise<void> {
    const eh = route.errorHandling
    const signals = context[kSignals]

    // `ctx.ack()` joins the record's one commit under `record`; under `manual` and `auto` it calls the record's own
    // commit, unless the drain gave up on this run.
    if (eh.ackMode === 'record') {
      signals.commit = (): Promise<void> => {
        pending.requested = true
        return Promise.resolve()
      }
    } else {
      signals.commit = (): Promise<void> => {
        if (w.run.expired) {
          return Promise.resolve()
        }
        const committed = Promise.resolve(message.commit())
        this.#track(w, committed)
        return committed
      }
    }

    const delivery: RetryDelivery = {
      message,
      sourceTopic,
      initialAttempt: attempt,
      signal: w.run.abort.signal,
      get acked(): boolean {
        return signals.acked
      },
      get nacked(): boolean {
        return signals.nacked
      },
      get nackDelay(): number | undefined {
        return signals.nackDelay
      },
      reset: (n: number): void => {
        signals.attempt = n
        signals.acked = false
        signals.nacked = false
        signals.nackDelay = undefined
      },
      invoke: (): Promise<void> => this.#invoke(w, route, message, context),
      classify: (error: unknown, n: number): boolean => eh.classify(error, n),
      sleepUntilReady: async (): Promise<void> => {
        // Only the engine's own retry topics carry a delay it honours: on any other topic the header is a producer's,
        // and honouring it would let that producer stall the consumer.
        const notBefore = message.headers.get(RetryHeaders.NOT_BEFORE)
        // The retry consumer is the one in its own `-retry` group; a main consumer that also subscribes to a retry
        // topic dispatches such a record at once rather than stall its other topics.
        const onRetryConsumer = w.groupId !== w.group.groupId
        if (notBefore === undefined || !onRetryConsumer || !w.group.retryTopics.has(message.topic)) {
          return
        }
        await sleep(Number(notBefore) - Date.now(), w.run.abort.signal)
      },
      forward: async (topic: string, extra?: Record<string, string>): Promise<void> => {
        if (w.run.expired) {
          return
        }
        const headers: Record<string, string> = {}
        for (const [headerKey, value] of message.headers) {
          headers[headerKey] = value
        }
        headers[RetryHeaders.ORIGINAL_TOPIC] = sourceTopic
        Object.assign(headers, extra)
        await this.#template.sendMessage({ topic, key: message.key, value: message.value, headers })
      },
      recover: async (error: unknown): Promise<void> => {
        // After an expired drain the producer is closed and the record is redelivered: nothing to recover.
        if (w.run.expired) {
          return
        }
        eh.onError?.(error, message)
        if (eh.recover !== undefined) {
          try {
            await eh.recover(message, error, {
              attempt: context.attempt,
              groupId: context.groupId,
              instance: context.instance,
            })
          } catch (recoverError) {
            eh.onError?.(recoverError, message)
          }
        }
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

    return eh.strategy.dispatch(delivery)
  }

  #invoke(w: Worker, route: Route, message: KafkaMessage, context: KafkaContext): Promise<void> {
    const run = async (): Promise<void> => {
      if (w.run.expired) {
        return
      }
      const args = await route.extract(message, context)
      // Arguments can resolve after the drain gave up on this run; the handler then never starts.
      if (w.run.expired) {
        return
      }
      const instance = route.provider.get()
      await instance[route.handlerName](...args)
    }
    return route.requestScoped ? this.#runtime.container.requestScopeManager.run(run) : run()
  }

  // A record whose key/value failed to deserialize never reaches the listener — it goes to the dedicated
  // deserialization-error handler (falling back to the observation hook), then the offset is advanced.
  async #handleDeserError(w: Worker, deserError: DeserError, message: KafkaMessage): Promise<void> {
    const config = this.#runtime.config
    const record: DeserializationErrorRecord = {
      topic: message.topic,
      partition: message.partition,
      offset: message.offset,
      rawValue: deserError.raw,
      headers: message.headers,
    }

    try {
      if (config.onDeserializationError !== undefined) {
        await config.onDeserializationError(deserError.error, record)
      } else {
        config.onError?.(deserError.error, message)
      }
    } catch (error) {
      config.onError?.(error, message)
    }

    if (config.ackMode !== 'auto') {
      this.#commit(w, message)
    }
  }
}
