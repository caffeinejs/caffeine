import type { Logger } from '@caffeinejs/application/logger'
import { type Binding, type Container, type Provider, reflect, Scopes } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { OnWorkerEvent } from '../decorators/on_worker_event.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { JobScope } from '../job_scope.js'
import { kProcessor } from '../symbols.js'

export type Instance = Record<string | symbol, (...args: any[]) => unknown>

export interface ClassSource {
  readonly type: Function
  readonly provider: Provider<Instance>
  /** Only for a transient class: the container destroys every other one itself. */
  readonly destroy?: (instance: Instance) => void | Promise<void>
}

/** Calls `call` with an instance of the target. A transient one is destroyed afterwards, whatever the call did. */
export async function withInstance<T>(
  target: ClassSource,
  log: Logger,
  call: (instance: Instance) => T | Promise<T>,
): Promise<T> {
  const instance = target.provider.get()

  try {
    return await call(instance)
  } finally {
    try {
      await target.destroy?.(instance)
    } catch (err) {
      // The job is over: its outcome is the handler's, not the cleanup's.
      log.error({ err }, 'Cannot destroy a transient component')
    }
  }
}

type ClassLookup = Pick<Container, 'getBindingsByLabel' | 'wrapBinding'>

/** The classes that carry `label`, none of them built. */
export function classSources(container: ClassLookup, label: symbol): ClassSource[] {
  // Looked up, not injected: the classes are not dependencies, so one may be transient or inject the queue it serves.
  return container.getBindingsByLabel(label).map(({ binding }) => sourceOf(container, binding, label === kProcessor))
}

function sourceOf(container: ClassLookup, binding: Binding<Instance>, processor: boolean): ClassSource {
  const type = binding.type!
  const jobScoped = processor && binding.scopeID === JobScope

  if (binding.scopeID !== Scopes.SINGLETON && binding.scopeID !== Scopes.TRANSIENT && !jobScoped) {
    throw new ErrBullMQConfiguration(
      errMessage(
        `Cannot use "${type.name}" with a BullMQ queue: its lifetime is not one a ${processor ? 'processor' : 'queue events class'} can have, so nothing keeps its instance for as long as it runs`,
      )
        .solutions(
          `Use @Lifetime(Scopes.TRANSIENT) for one instance per ${processor ? 'job' : 'event'}`,
          'Or use @Lifetime(Scopes.SINGLETON) for one instance in all',
          ...(processor ? ['Or use @JobScoped() for one instance per job, shared by everything the job resolves'] : []),
        )
        .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
        .build(),
    )
  }

  if (jobScoped) {
    const [method] = reflect.members(type, OnWorkerEvent).keys()
    if (method !== undefined) {
      throw new ErrBullMQConfiguration(
        errMessage(
          `Cannot use "${type.name}" in the job scope: its @OnWorkerEvent method "${String(method)}" is not always called inside a job`,
        )
          .solutions(
            'Keep the processor a singleton and inject what is one per job with $i.provide(...)',
            'Or listen from a singleton that injects IWorker(queue)',
          )
          .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
          .build(),
      )
    }
  }

  const provider = container.wrapBinding(binding)
  const { preDestroy } = binding

  return binding.scopeID === Scopes.TRANSIENT && preDestroy !== undefined
    ? { type, provider, destroy: (instance: Instance) => preDestroy(instance) }
    : { type, provider }
}
