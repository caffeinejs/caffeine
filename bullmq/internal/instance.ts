import type { Logger } from '@caffeinejs/application/logger'
import type { Provider } from '@caffeinejs/di'

export type Instance = Record<string | symbol, (...args: any[]) => unknown>

export interface ClassTarget {
  readonly provider: Provider<Instance>
  /** Only for a transient class: the container destroys every other one itself. */
  readonly destroy?: (instance: Instance) => void | Promise<void>
}

/** Calls `call` with an instance of the target. A transient one is destroyed afterwards, whatever the call did. */
export async function withInstance<T>(
  target: ClassTarget,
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
