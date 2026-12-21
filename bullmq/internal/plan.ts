import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { ConfigSnapshot } from '@caffeinejs/application/config'
import { type Ctor, type InjectionToken, isValidKey, reflect } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import type {
  DefaultJobOptions,
  FlowProducerOptions,
  QueueEventsOptions,
  QueueEventsProducerOptions,
  QueueOptions,
  Telemetry,
  WorkerListener,
  WorkerOptions,
} from 'bullmq'

import {
  type BullMQClasses,
  type BullMQConnection,
  type ConnectionFlags,
  connectionOnly,
  type ConnectionSettings,
  definedOnly,
  type JobProcessor,
  type JobWrapper,
  type QueueEventsSettings,
  type QueueSettings,
  type WorkerSettings,
} from '../config.js'
import type { QueueRef } from '../contract.js'
import {
  JobHandler,
  OnJobError,
  OnQueueEvent,
  OnWorkerEvent,
  type QueueEventsHandlerConfigurer,
  type QueueEventsHandlerOptions,
  type QueueProcessorConfigurer,
  type QueueProcessorOptions,
} from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { kProcessor, kQueueEvents } from '../symbols.js'
import type { ClassSource } from './instance.js'

type Method = string | symbol

export interface ClassWork {
  readonly kind: 'class'
  readonly target: ClassSource
  readonly handlers: ReadonlyMap<string, Method>
  readonly errors: ReadonlyMap<Function, Method>
  readonly events: ReadonlyMap<Method, keyof WorkerListener>
}

export interface FunctionWork {
  readonly kind: 'functions'
  readonly handlers: ReadonlyMap<string, (...args: Parameters<JobProcessor>) => unknown>
}

export interface FileWork {
  readonly kind: 'file'
  readonly file: string | URL
}

/** What one worker runs. `owner` names it in a message: a class, or the builder call that declared it. */
export interface WorkerPlan {
  readonly queue: QueueRef
  readonly owner: string
  readonly settings: WorkerSettings
  readonly notRetryable: readonly Ctor<Error>[]
  readonly work: ClassWork | FunctionWork | FileWork
}

export interface QueueEventsPlan {
  readonly queue: QueueRef
  readonly target: ClassSource
  readonly settings: QueueEventsSettings
  readonly events: ReadonlyMap<Method, string>
}

/** A worker declared with `b.worker(...)`. */
export interface WorkerRegistration {
  readonly queue: QueueRef
  readonly work: FunctionWork | FileWork
  readonly settings: WorkerSettings
}

/** What the builder settled on for one instance. */
export interface InstanceSettings {
  readonly label: string
  readonly config: ConfigSnapshot<unknown>
  readonly flags: ConnectionFlags
  readonly prefix?: string
  readonly classes: BullMQClasses
  readonly defaultJobOptions: DefaultJobOptions
  readonly defaultWorkerOptions: WorkerSettings
  readonly flowProducer: ConnectionSettings
  readonly queues: ReadonlyMap<QueueRef, QueueSettings>
  readonly registrations: readonly WorkerRegistration[]
  readonly around: readonly JobWrapper[]
  readonly notRetryable: readonly Ctor<Error>[]
  readonly startWorkers: boolean
  readonly drainTimeout: Duration
}

export interface QueuePlan {
  readonly ref: QueueRef
  readonly worker?: WorkerPlan
  readonly listeners: readonly QueueEventsPlan[]
}

/** Gives the client a container key stands for. */
export type ConnectionLookup = (key: InjectionToken<BullMQConnection>) => BullMQConnection

export class InstancePlan {
  readonly queues: ReadonlyMap<QueueRef, QueuePlan>
  readonly #settings: InstanceSettings
  readonly #connection: BullMQConnection
  readonly #telemetry: Telemetry | undefined
  readonly #lookup: ConnectionLookup

  constructor(
    settings: InstanceSettings,
    connection: BullMQConnection,
    telemetry: Telemetry | undefined,
    processors: readonly ClassSource[],
    listeners: readonly ClassSource[],
    lookup: ConnectionLookup,
  ) {
    this.#settings = settings
    this.#connection = connection
    this.#telemetry = telemetry
    this.#lookup = lookup

    const workers = planWorkers(settings, processors)
    const events = planListeners(settings, listeners)
    this.queues = new Map(
      [...settings.queues.keys()].map(ref => [
        ref,
        { ref, worker: workers.get(ref), listeners: events.get(ref) ?? [] },
      ]),
    )
  }

  queueOptions(ref: QueueRef): QueueOptions {
    const {
      queueEvents: _events,
      worker: _worker,
      queueEventsProducer: _producer,
      defaultJobOptions,
      ...own
    } = this.#settings.queues.get(ref)!

    return {
      ...this.#baseOptions(own),
      defaultJobOptions: { ...definedOnly(this.#settings.defaultJobOptions), ...definedOnly(defaultJobOptions) },
    }
  }

  workerOptions(ref: QueueRef): WorkerOptions {
    return { ...this.#baseOptions(this.queues.get(ref)!.worker!.settings), autorun: false }
  }

  /** The options of a `QueueEvents` of the queue: `own` over the queue's `queueEvents`. */
  eventsOptions(ref: QueueRef, own: QueueEventsSettings = {}): QueueEventsOptions {
    const queue = this.#settings.queues.get(ref)!
    const { telemetry: _, ...base } = this.#baseOptions({
      ...definedOnly({ connection: queue.connection }),
      ...definedOnly(queue.queueEvents),
      ...definedOnly(own),
    })

    return { ...base, autorun: false }
  }

  /** The options of a queue's `QueueEventsProducer`, which takes no telemetry. */
  producerOptions(ref: QueueRef): QueueEventsProducerOptions {
    const queue = this.#settings.queues.get(ref)!
    const { telemetry: _, ...base } = this.#baseOptions({
      ...definedOnly({ connection: queue.connection }),
      ...connectionOnly(queue.queueEventsProducer),
    })
    return base
  }

  flowProducerOptions(): FlowProducerOptions {
    return this.#baseOptions(connectionOnly(this.#settings.flowProducer))
  }

  // The connection's flags come first, so a queue or a worker may set its own. What the instance decides comes last.
  #baseOptions<T extends ConnectionSettings>(own: T) {
    const { flags, prefix } = this.#settings
    const { connection, ...rest } = definedOnly(own)

    return {
      ...definedOnly(flags),
      ...rest,
      connection: this.#connectionOf(connection) as QueueOptions['connection'],
      ...definedOnly({ prefix, telemetry: this.#telemetry }),
    }
  }

  #connectionOf(given: ConnectionSettings['connection']): BullMQConnection {
    if (given === undefined) {
      return this.#connection
    }

    return isValidKey<BullMQConnection>(given) ? this.#lookup(given) : given
  }
}

/** Plans the one worker each queue may have. A class of another instance's queue is left to that instance. */
function planWorkers(
  settings: InstanceSettings,
  processors: readonly ClassSource[],
): ReadonlyMap<QueueRef, WorkerPlan> {
  const plans = new Map<QueueRef, WorkerPlan>()

  const add = (plan: WorkerPlan): void => {
    const other = plans.get(plan.queue)
    if (other !== undefined) {
      throw refused(
        `Cannot start a worker for queue "${plan.queue.name}": "${other.owner}" and "${plan.owner}" both process it`,
        'Keep one processor per queue, and move what the other one does into a service it injects',
        'Or give each processor a queue of its own',
      )
    }
    plans.set(plan.queue, plan)
  }

  for (const source of processors) {
    const { queue, options } = reflect.get<{
      queue: QueueRef
      options: QueueProcessorOptions | QueueProcessorConfigurer
    }>(source.type, kProcessor)!
    if (settings.queues.has(queue)) {
      add(planClass(source, queue, optionsOf(source.type, options, settings.config, '@QueueProcessor'), settings))
    }
  }

  for (const { queue, work, settings: own } of settings.registrations) {
    const owner = 'b.worker(...)'
    if (work.kind === 'functions') {
      assertEveryJobHandled(queue, owner, work.handlers, 'Add a function under its name')
    }
    add({
      queue,
      owner,
      settings: mergeWorkerSettings(settings, queue, own),
      notRetryable: [],
      work: work.kind === 'functions' ? declaredOnly(queue, work) : work,
    })
  }

  return plans
}

function planListeners(
  settings: InstanceSettings,
  listeners: readonly ClassSource[],
): ReadonlyMap<QueueRef, readonly QueueEventsPlan[]> {
  const plans = new Map<QueueRef, QueueEventsPlan[]>()

  for (const target of listeners) {
    const { queue, options } = reflect.get<{
      queue: QueueRef
      options: QueueEventsHandlerOptions | QueueEventsHandlerConfigurer
    }>(target.type, kQueueEvents)!
    if (settings.queues.has(queue)) {
      const plan = {
        queue,
        target,
        settings: optionsOf(target.type, options, settings.config, '@QueueEventsHandler').queueEvents ?? {},
        events: eventsOf(target.type, queue),
      }
      plans.set(queue, [...(plans.get(queue) ?? []), plan])
    }
  }

  return plans
}

function planClass(
  source: ClassSource,
  queue: QueueRef,
  options: QueueProcessorOptions,
  settings: InstanceSettings,
): WorkerPlan {
  const { type } = source
  const handlers = handlersOf(type, queue)
  assertEveryJobHandled(queue, type.name, handlers, 'Add a method with @JobHandler for it')

  return {
    queue,
    owner: type.name,
    settings: mergeWorkerSettings(settings, queue, options.worker ?? {}),
    notRetryable: options.notRetryable ?? [],
    work: {
      kind: 'class',
      target: source,
      handlers,
      errors: errorsOf(type),
      events: reflect.members(type, OnWorkerEvent),
    },
  }
}

function mergeWorkerSettings(settings: InstanceSettings, queue: QueueRef, own: WorkerSettings): WorkerSettings {
  const { defaultWorkerOptions, queues } = settings
  const shared = queues.get(queue)

  return {
    ...definedOnly(defaultWorkerOptions),
    // The queue's jobs are on its server, so its connection comes before the one every worker of the instance shares.
    ...definedOnly({ connection: shared?.connection }),
    ...connectionOnly(shared?.worker),
    ...definedOnly(own),
    // A worker schedules the next run of a job scheduler itself, with its own `repeatStrategy`: the queue's must
    // reach it, or the first run follows one schedule and the rest another.
    settings: {
      ...definedOnly(defaultWorkerOptions.settings),
      ...definedOnly(shared?.settings),
      ...definedOnly(own.settings),
    },
  }
}

// A handler object may hold functions of other queues, or of a job since removed. Only the contract says what runs.
function declaredOnly(queue: QueueRef, { kind, handlers }: FunctionWork): FunctionWork {
  return { kind, handlers: new Map([...handlers].filter(([job]) => Object.hasOwn(queue.jobs, job))) }
}

function handlersOf(type: Function, queue: QueueRef): ReadonlyMap<string, Method> {
  const handlers = new Map<string, Method>()

  for (const [method, ref] of reflect.members(type, JobHandler)) {
    if (queue.jobs[ref.name] !== ref) {
      throw refused(
        `Cannot process queue "${queue.name}" with "${type.name}": "${String(method)}" handles job "${ref.name}" of another contract, queue "${ref.queue}"`,
        `Give @JobHandler a job of the contract @QueueProcessor names`,
      )
    }

    const other = handlers.get(ref.name)
    if (other !== undefined) {
      throw refused(
        `Cannot process queue "${queue.name}" with "${type.name}": "${String(other)}" and "${String(method)}" both handle job "${ref.name}"`,
        'Keep one @JobHandler per job',
      )
    }
    handlers.set(ref.name, method)
  }

  return handlers
}

function eventsOf(type: Function, queue: QueueRef): ReadonlyMap<Method, string> {
  const events = new Map<Method, string>()

  for (const [method, event] of reflect.members(type, OnQueueEvent)) {
    if (typeof event === 'string') {
      events.set(method, event)
      continue
    }
    if (queue.events[event.name] !== event) {
      throw refused(
        `Cannot listen to queue "${queue.name}" with "${type.name}": "${String(method)}" listens to event "${event.name}" of another contract, queue "${event.queue}"`,
        'Give @OnQueueEvent an event of the contract @QueueEventsHandler names',
      )
    }
    events.set(method, event.name)
  }

  return events
}

function errorsOf(type: Function): ReadonlyMap<Function, Method> {
  const errors = new Map<Function, Method>()

  for (const [method, types] of reflect.members(type, OnJobError)) {
    for (const error of types) {
      const other = errors.get(error)
      if (other !== undefined) {
        throw refused(
          `Cannot handle the errors of "${type.name}": "${String(other)}" and "${String(method)}" both handle "${error.name}"`,
          'Keep one @OnJobError per error class',
        )
      }
      errors.set(error, method)
    }
  }

  return errors
}

// The options a class decorator gives: as they are, or written by a function of the configuration.
function optionsOf<T extends object>(
  type: Function,
  own: T | ((options: T, kit: Pick<FeatureConfigureKit<unknown>, 'config'>) => void),
  config: ConfigSnapshot<unknown>,
  decorator: '@QueueProcessor' | '@QueueEventsHandler',
): T {
  if (typeof own !== 'function') {
    return own
  }

  const options = {} as T
  try {
    own(options, { config })
  } catch (cause) {
    throw new ErrBullMQConfiguration(
      errMessage(`Cannot configure "${type.name}": its ${decorator} function threw`)
        .solutions('Read the cause, and check the configuration keys the function uses')
        .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
        .build(),
      { cause },
    )
  }

  return options
}

function assertEveryJobHandled(
  queue: QueueRef,
  owner: string,
  handlers: ReadonlyMap<string, unknown>,
  solution: string,
): void {
  const missing = Object.keys(queue.jobs).filter(job => !handlers.has(job))
  if (missing.length > 0) {
    throw refused(
      `Cannot process queue "${queue.name}" with "${owner}": no handler for ${missing.map(job => `"${job}"`).join(', ')}`,
      solution,
      'Or remove the job from the contract',
    )
  }
}

function refused(message: string, ...solutions: string[]): ErrBullMQConfiguration {
  return new ErrBullMQConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
      .build(),
  )
}
