import type { ConfigSnapshot } from '@caffeinejs/application/config'
import { type Binding, type ContainerOps, type Ctor, reflect, Scopes } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'
import type { QueueEventsListener, WorkerListener } from 'bullmq'

import type { JobProcessor, WorkerSettings } from '../config.js'
import type { QueueRef } from '../contract.js'
import { JobHandler, OnJobError, OnQueueEvent, OnWorkerEvent, type QueueProcessorOptions } from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { kProcessor, kQueueEvents } from '../symbols.js'
import type { ClassTarget, Instance } from './instance.js'

type Method = string | symbol

export interface ClassWork {
  readonly kind: 'class'
  readonly target: ClassTarget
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
  readonly target: ClassTarget
  readonly events: ReadonlyMap<Method, keyof QueueEventsListener>
}

/** A worker declared with `b.worker(...)`. */
export interface WorkerRegistration {
  readonly queue: QueueRef
  readonly work: FunctionWork | FileWork
  readonly settings: WorkerSettings
}

interface LabelledClass<T> {
  readonly type: Function
  readonly binding: Binding
  readonly options: T & { readonly queue: QueueRef }
}

/** Plans the one worker each of `queues` may have. A class of another instance's queue is left to that instance. */
export function planWorkers(
  container: ContainerOps,
  queues: ReadonlySet<QueueRef>,
  registrations: readonly WorkerRegistration[],
  config: ConfigSnapshot<unknown>,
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

  for (const found of labelled<QueueProcessorOptions<any, unknown>>(container, kProcessor)) {
    if (queues.has(found.options.queue)) {
      add(planClass(container, found, config))
    }
  }

  for (const { queue, work, settings } of registrations) {
    const owner = 'b.worker(...)'
    if (work.kind === 'functions') {
      assertEveryJobHandled(queue, owner, work.handlers, 'Add a function under its name')
    }
    add({
      queue,
      owner,
      settings,
      notRetryable: [],
      work: work.kind === 'functions' ? declaredOnly(queue, work) : work,
    })
  }

  return plans
}

export function planQueueEvents(
  container: ContainerOps,
  queues: ReadonlySet<QueueRef>,
): ReadonlyMap<QueueRef, readonly QueueEventsPlan[]> {
  const plans = new Map<QueueRef, QueueEventsPlan[]>()

  for (const { type, binding, options } of labelled(container, kQueueEvents)) {
    const { queue } = options
    if (queues.has(queue)) {
      const plan = { queue, target: targetOf(container, type, binding), events: reflect.members(type, OnQueueEvent) }
      plans.set(queue, [...(plans.get(queue) ?? []), plan])
    }
  }

  return plans
}

/** Every class that names a queue, whichever instance the queue belongs to. */
export function queuesOfClasses(container: ContainerOps): ReadonlyArray<{ owner: string; queue: QueueRef }> {
  return [...labelled(container, kProcessor), ...labelled(container, kQueueEvents)].map(({ type, options }) => ({
    owner: type.name,
    queue: options.queue,
  }))
}

// The decorators label a class and store its options under one symbol, so a class with the label has the options.
function labelled<T = object>(container: ContainerOps, label: symbol): LabelledClass<T>[] {
  return container.getBindingsByLabel(label).map(({ key, binding }) => {
    const type = key as Function

    return { type, binding, options: reflect.get<LabelledClass<T>['options']>(type, label)! }
  })
}

function planClass(
  container: ContainerOps,
  { type, binding, options }: LabelledClass<QueueProcessorOptions<any, unknown>>,
  config: ConfigSnapshot<unknown>,
): WorkerPlan {
  const { queue } = options
  const handlers = handlersOf(type, queue)
  assertEveryJobHandled(queue, type.name, handlers, 'Add a method with @JobHandler for it')

  return {
    queue,
    owner: type.name,
    settings: settingsOf(type, options.worker, config),
    notRetryable: options.notRetryable ?? [],
    work: {
      kind: 'class',
      target: targetOf(container, type, binding),
      handlers,
      errors: errorsOf(type),
      events: reflect.members(type, OnWorkerEvent),
    },
  }
}

// A handler object may hold functions of other queues, or of a job since removed. Only the contract says what runs.
function declaredOnly(queue: QueueRef, { kind, handlers }: FunctionWork): FunctionWork {
  return { kind, handlers: new Map([...handlers].filter(([job]) => Object.hasOwn(queue.jobs, job))) }
}

function targetOf(container: ContainerOps, type: Function, binding: Binding): ClassTarget {
  if (binding.scopeID !== Scopes.SINGLETON && binding.scopeID !== Scopes.TRANSIENT) {
    throw refused(
      `Cannot use "${type.name}" with a BullMQ queue: it is neither a singleton nor transient, so nothing keeps its instance for as long as a job runs`,
      'Use @Lifetime(Scopes.TRANSIENT) for one instance per job',
      'Or use @Lifetime(Scopes.SINGLETON) for one instance in all',
    )
  }

  const provider = container.wrapBinding(binding) as ClassTarget['provider']
  const { preDestroy } = binding

  return binding.scopeID === Scopes.TRANSIENT && preDestroy !== undefined
    ? { provider, destroy: (instance: Instance) => preDestroy(instance) }
    : { provider }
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

function settingsOf(
  type: Function,
  worker: QueueProcessorOptions['worker'],
  config: ConfigSnapshot<unknown>,
): WorkerSettings {
  if (typeof worker !== 'function') {
    return worker ?? {}
  }

  const settings: WorkerSettings = {}
  try {
    worker(settings, { config })
  } catch (cause) {
    throw new ErrBullMQConfiguration(
      errMessage(`Cannot configure the worker of "${type.name}": its "worker" function threw`)
        .solutions('Read the cause, and check the configuration keys the function uses')
        .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
        .build(),
      { cause },
    )
  }

  return settings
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
