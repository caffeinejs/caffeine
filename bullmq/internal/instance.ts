import type { Logger } from '@caffeinejs/application/logger'
import {
  type Binding,
  type ContainerOps,
  defineInjection,
  type InjectionMiddleware,
  type InjectionResult,
  type Provider,
  registerStage,
  Scopes,
} from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { ErrBullMQConfiguration } from '../errors.js'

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

const kClassSources: unique symbol = Symbol('@caffeinejs/bullmq:stage.class-sources')

const classSourcesStage: InjectionMiddleware = ({ container }, _next, label) => {
  const sources = container.getBindingsByLabel(label as symbol).map(({ binding }) => sourceOf(container, binding))
  return () => sources
}

registerStage(kClassSources, classSourcesStage, { terminal: true })

/** Injects the classes that carry `label`, none of them built. */
export function $classSources(label: symbol): InjectionResult<readonly ClassSource[]> {
  // It names no key: the classes are not dependencies, so one may be transient or inject the queue it serves.
  return defineInjection({ stages: [{ name: kClassSources, args: label }] })
}

function sourceOf(container: ContainerOps, binding: Binding<Instance>): ClassSource {
  const type = binding.type!

  if (binding.scopeID !== Scopes.SINGLETON && binding.scopeID !== Scopes.TRANSIENT) {
    throw new ErrBullMQConfiguration(
      errMessage(
        `Cannot use "${type.name}" with a BullMQ queue: it is neither a singleton nor transient, so nothing keeps its instance for as long as a job runs`,
      )
        .solutions(
          'Use @Lifetime(Scopes.TRANSIENT) for one instance per job',
          'Or use @Lifetime(Scopes.SINGLETON) for one instance in all',
        )
        .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
        .build(),
    )
  }

  const provider = container.wrapBinding(binding)
  const { preDestroy } = binding

  return binding.scopeID === Scopes.TRANSIENT && preDestroy !== undefined
    ? { type, provider, destroy: (instance: Instance) => preDestroy(instance) }
    : { type, provider }
}
