import type { Logger } from '@caffeinejs/application/logger'
import { compileValidator, type SchemaIssue } from '@caffeinejs/application/schema'
import type { Ctor } from '@caffeinejs/di'
import { DelayedError, type Job, RateLimitError, UnrecoverableError, WaitingChildrenError, WaitingError } from 'bullmq'

import type { JobProcessor, JobWrapper } from '../config.js'
import type { QueueRef } from '../contract.js'
import { ErrBullMQInvalidJobData, ErrBullMQUnknownJob } from '../errors.js'
import { withInstance } from './instance.js'
import type { ClassWork, FunctionWork, WorkerPlan } from './plan.js'

export interface DispatcherOptions {
  readonly around: readonly JobWrapper[]
  readonly notRetryable: readonly Ctor<Error>[]
  readonly log: Logger
  /** Whether the worker is being stopped, so an aborted job goes back to its queue instead of failing. */
  readonly stopping: () => boolean
}

// What BullMQ reads as "the job moved", not as a failure. It also matches by name, for a second copy of itself.
const CONTROL_FLOW = [DelayedError, WaitingError, WaitingChildrenError, RateLimitError]

/** The one function BullMQ calls for every job of a queue. */
export function createDispatcher(
  plan: WorkerPlan & { readonly work: ClassWork | FunctionWork },
  { around, notRetryable, log, stopping }: DispatcherOptions,
): JobProcessor {
  const { queue, work } = plan
  const check = createCheck(queue)
  const permanent = [...notRetryable, ...plan.notRetryable]
  const requeues = (signal: AbortSignal | undefined): boolean => stopping() && signal?.aborted === true

  const run: JobProcessor = around.reduceRight<JobProcessor>(
    (next, wrap) => wrap(next),
    work.kind === 'functions'
      ? async (job, token, signal) => {
          const handler = handlerOf(work.handlers, queue, job)
          await check(job)

          return handler(job, token, signal)
        }
      : (job, token, signal) =>
          withInstance(work.target, log, async instance => {
            try {
              const method = handlerOf(work.handlers, queue, job)
              await check(job)

              return await instance[method]!(job, token, signal)
            } catch (error) {
              const method =
                isControlFlow(error) || requeues(signal) ? undefined : resolveByErrorChain(work.errors, error)
              if (method !== undefined) {
                await instance[method]!(job, error, token)
              }
              throw error
            }
          }),
  )

  // BullMQ hands over the signal only to a processor that declares three parameters.
  return async (job, token, signal) => {
    try {
      return await run(job, token, signal)
    } catch (error) {
      if (isControlFlow(error)) {
        throw error
      }
      if (requeues(signal)) {
        await job.moveToWait(token)
        throw new WaitingError()
      }
      if (error instanceof Error && permanent.some(type => error instanceof type)) {
        throw unrecoverable(error)
      }
      throw error
    }
  }
}

function handlerOf<T>(handlers: ReadonlyMap<string, T>, queue: QueueRef, job: Job): T {
  const handler = handlers.get(job.name)
  if (handler === undefined) {
    throw new ErrBullMQUnknownJob(queue.name, job.name)
  }

  return handler
}

// Checks a job's data against its schema, compiled once per worker, and keeps what the schema returned.
function createCheck(queue: QueueRef): (job: Job) => Promise<void> {
  const validators = new Map(
    Object.values(queue.jobs).flatMap(({ name, data }) =>
      data === undefined ? [] : [[name, compileValidator(data)['~standard']] as const],
    ),
  )

  return async job => {
    const validator = validators.get(job.name)
    if (validator === undefined) {
      return
    }

    const result = await validator.validate(job.data)
    if (result.issues !== undefined) {
      throw new ErrBullMQInvalidJobData(queue.name, job.name, result.issues.map(toSchemaIssue))
    }
    job.data = result.value
  }
}

type StandardIssue = {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

function toSchemaIssue({ message, path = [] }: StandardIssue): SchemaIssue {
  return { path: path.map(segment => String(typeof segment === 'object' ? segment.key : segment)).join('.'), message }
}

function isControlFlow(error: unknown): boolean {
  return error instanceof Error && CONTROL_FLOW.some(type => error instanceof type || error.name === type.name)
}

function resolveByErrorChain<T>(map: ReadonlyMap<Function, T>, error: unknown): T | undefined {
  let type: Function | null = error instanceof Error ? error.constructor : null
  while (type !== null && type !== Function.prototype) {
    const value = map.get(type)
    if (value !== undefined) {
      return value
    }
    type = Object.getPrototypeOf(type) as Function | null
  }

  return undefined
}

function unrecoverable(error: Error): UnrecoverableError {
  const fatal = new UnrecoverableError(error.message)
  fatal.stack = error.stack
  fatal.cause = error

  return fatal
}
