import { type AbstractCtor } from '@caffeinejs/di'

import { ConsoleLogger } from './console/console.js'
import type { Bindings, ChildOptions, Logger } from './logger.js'

/** A process-wide logger, for code that has no application to inject one from. */
export class Log {
  static #logger: Logger = new ConsoleLogger()

  /** Sets the process-wide logger every `.for(...)` child derives from. Call this once, before anything logs. */
  static use(logger: Logger): void {
    Log.#logger = logger
  }

  /**
   * A child of the process-wide logger, named `name`, or after the class given.
   *
   * @param bindings - Additional fields merged in; a `name` there overrides the derived one.
   */
  static for(name: string | AbstractCtor, bindings?: Bindings, options?: ChildOptions): Logger {
    const label = typeof name === 'string' ? name : name.name

    return Log.#logger.child({ name: label, ...bindings }, options)
  }

  private constructor() {
    /* Class is static-only */
  }
}
