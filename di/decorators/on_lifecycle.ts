import { ErrInvalidDecorator } from '../errors.js'
import { errMessage } from '../internal/util/errutil/index.js'
import { Configuration } from './configuration.js'
import { extendMemberInjectableAttributes } from './registrar/index.js'

/** The callbacks {@link OnLifecycle} configures for a bean produced by a `@Provides` or `@ProvidesAsync` method. */
export interface OnLifecycleOptions<T> {
  /** Called with the instance during `init()`, which awaits it. */
  bootstrap?: (instance: T) => void | unknown | Promise<void | unknown>
  /** Called with the instance before the container destroys it. */
  destroy?: (instance: T) => void | unknown | Promise<void | unknown>
}

/**
 * Sets the lifecycle callbacks of what a `@Provides` or `@ProvidesAsync` method makes. They receive the instance, never
 * its promise.
 *
 * @example
 * ```ts
 * @Configuration()
 * class AppConfig {
 *   @OnLifecycle({ bootstrap: c => c.open(), destroy: c => c.close() })
 *   @Provides(DbConnection)
 *   connection(): DbConnection {
 *     return new DbConnection()
 *   }
 * }
 * ```
 */
export function OnLifecycle<T>(
  options: OnLifecycleOptions<T>,
): (target: (...args: never[]) => T | PromiseLike<T>, context: ClassMethodDecoratorContext) => void {
  return function (_target: Function, context: DecoratorContext) {
    if (context.kind !== 'method') {
      throw new ErrInvalidDecorator(
        errMessage(`@OnLifecycle can only be used on a method inside a @${Configuration.name} class`)
          .reference('@caffeinejs/di', ErrInvalidDecorator)
          .build(),
      )
    }

    extendMemberInjectableAttributes(context.metadata, context.name, config => {
      if (options.bootstrap !== undefined) {
        config.bootstrap(options.bootstrap as (value: unknown) => void | Promise<void>)
      }
      if (options.destroy !== undefined) {
        config.preDestroy(options.destroy as (value: unknown) => void | Promise<void>)
      }
    })
  }
}
