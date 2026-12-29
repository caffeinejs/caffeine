import { Scopes } from '@caffeinejs/di'

import { type FeatureConfigureKit, kFeatureName } from '../feature.js'
import { FeatureBuilder } from '../feature_builder.js'
import type { LoggerConfig } from './config.js'
import { ConsoleLogger } from './console/console.js'
import { ErrLoggerAlreadyConfigured } from './errors.js'
import { Logger } from './logger.js'
import { noopLogger } from './noop.js'

/** What `.logger(...)` hands its callback to configure the application's logger. */
export class LoggerBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'logger'

  #logger: Logger | undefined
  #config: Partial<LoggerConfig> | undefined
  #disabled: boolean | undefined
  #level: string | undefined

  // Separate from `#logger`: caches the fallback so repeated reads of `.logger` agree on one instance, without
  // making `.use()` think a real logger was already provided — `#logger` stays `undefined` until `.use()`
  // itself sets it.
  #defaultLogger: Logger | undefined

  /** Reads every setting from a node of the configuration, such as `config.app.log`. A fluent method wins over it. */
  config(config: Partial<LoggerConfig>): this {
    this.#config = config
    return this
  }

  /**
   * Provides the logger to use.
   *
   * @throws {@link ErrLoggerAlreadyConfigured} When a logger was already provided.
   */
  use(logger: Logger): this {
    if (this.#logger !== undefined) {
      throw new ErrLoggerAlreadyConfigured()
    }

    this.#logger = logger

    return this
  }

  /** Disables the logger, or re-enables it when called with `false`. */
  disable(flag: boolean = true): this {
    this.#disabled = flag

    return this
  }

  /** What a fluent method set, else what the configuration node carries. */
  get #resolved(): { level: string | undefined; disabled: boolean } {
    return {
      level: this.#level ?? this.#config?.level,
      // The tree states `enabled`; the builder holds `disabled`. Neither set leaves the logger on.
      disabled: this.#disabled ?? (this.#config?.enabled === undefined ? false : !this.#config.enabled),
    }
  }

  /**
   * Sets the level of the logger in use, which decides the levels it accepts.
   *
   * @throws ErrInvalidLogLevel From `bootstrap()`, when the logger refuses the level.
   */
  level(level: string): this {
    this.#level = level

    return this
  }

  /** What was provided, a `ConsoleLogger` if nothing was, or one that writes nothing if disabled. */
  get logger(): Logger {
    return this.#resolved.disabled ? noopLogger : (this.#logger ?? (this.#defaultLogger ??= new ConsoleLogger()))
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const logger = this.logger
    const { level, disabled } = this.#resolved

    // Never while disabled: `noopLogger` is one shared instance, so a level written to it would follow every
    // other application in the process.
    if (level !== undefined && !disabled) {
      logger.level = level
    }

    kit.container.bind(Logger, t => t.toValue(logger).lifetime(Scopes.SINGLETON))
  }
}
