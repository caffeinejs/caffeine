import { channel, tracingChannel, type TracingChannel } from 'node:diagnostics_channel'

import type { Logger } from '../logger/logger.js'
import type { SchemaIssue } from '../schema/schema.js'
import type { ConfigStore } from './store.js'
import type { ConfigLayer, ConfigReloadOutcome, ConfigTrigger } from './types.js'

/**
 * The `node:diagnostics_channel` names a configuration store publishes on: `load` and `reload` are tracing channels,
 * `change` is a plain one. Read a message; never write to it.
 */
export const CONFIG_CHANNELS = {
  load: 'caffeinejs:config:load',
  reload: 'caffeinejs:config:reload',
  change: 'caffeinejs:config:change',
} as const

export interface ConfigLoadMessage {
  readonly store: ConfigStore<unknown>
  readonly source: string
  /** `start` for the first load. */
  readonly trigger: ConfigTrigger | 'start'
  readonly result?: readonly ConfigLayer[]
  readonly error?: unknown
}

export interface ConfigReloadMessage {
  readonly store: ConfigStore<unknown>
  readonly trigger: ConfigTrigger
  readonly sources: readonly string[]
  /** How the reload ended, once it has. */
  readonly result?: ConfigReloadOutcome
}

export interface ConfigChangeMessage {
  readonly store: ConfigStore<unknown>
  readonly revision: number
  readonly changed: readonly string[]
}

export const loadChannel = tracingChannel<ConfigLoadMessage>(CONFIG_CHANNELS.load)
export const reloadChannel = tracingChannel<ConfigReloadMessage>(CONFIG_CHANNELS.reload)
const changeChannel = channel(CONFIG_CHANNELS.change)

/** Runs `fn` inside a tracing channel, or bare when nobody listens. */
export function traced<C extends object, R>(
  tc: TracingChannel<C>,
  message: () => NoInfer<C>,
  fn: () => Promise<R>,
): Promise<R> {
  return tc.hasSubscribers ? tc.tracePromise(fn, message()) : fn()
}

export function publishChange(message: () => ConfigChangeMessage): void {
  if (changeChannel.hasSubscribers) {
    changeChannel.publish(message())
  }
}

/** How long the first load took, in milliseconds. */
export const kFirstLoadMs: unique symbol = Symbol('@caffeinejs/config:first-load-ms')

/** Rounds a duration for a log field, to two decimals. */
export function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100
}

/** Logs the report of the first load, which the store does not log itself. Call it once the logger is configured. */
export function logConfigLoaded(logger: Logger, store: ConfigStore<unknown>): void {
  const log = logger.child({ name: 'config' })
  const inspection = store.inspect()

  log.debug(
    {
      revision: inspection.revision,
      profiles: inspection.profiles,
      sources: inspection.sources.map(source => source.name),
      keys: inspection.sources.reduce((sum, source) => sum + source.keys, 0),
      ms: roundMs(store[kFirstLoadMs]),
    },
    'configuration loaded',
  )

  for (const source of inspection.sources) {
    if (source.lastError !== undefined) {
      log.warn(
        { source: source.name, err: source.lastError, consecutiveFailures: source.consecutiveFailures },
        'config source failed',
      )
    } else if (source.layers.length === 0) {
      log.debug({ source: source.name, reason: 'no layers' }, 'config source skipped')
    } else {
      log.debug(
        { source: source.name, layers: source.layers.length, keys: source.keys, ms: roundMs(source.lastLoadDuration) },
        'config source loaded',
      )
    }
  }
}

/** The events a running store logs, one method per event, with paths and never values. */
export class ConfigEvents {
  readonly #logger: () => Logger
  #parent: Logger | undefined
  #log: Logger | undefined

  constructor(logger: () => Logger) {
    this.#logger = logger
  }

  sourcePolling(source: string, intervalMs: number): void {
    this.#current().debug({ source, intervalMs }, 'config source polling')
  }

  sourceWatching(source: string): void {
    this.#current().debug({ source }, 'config source watching')
  }

  reloaded(fields: {
    revision: number
    trigger: ConfigTrigger
    sources: readonly string[]
    changed: readonly string[]
    ms: number
  }): void {
    this.#current().info(
      {
        revision: fields.revision,
        trigger: fields.trigger,
        sources: fields.sources,
        changed: fields.changed.slice(0, 20),
        changedCount: fields.changed.length,
        ms: roundMs(fields.ms),
      },
      'configuration reloaded',
    )
  }

  unchanged(fields: { trigger: ConfigTrigger; sources: readonly string[]; ms: number }): void {
    this.#current().debug(
      { trigger: fields.trigger, sources: fields.sources, ms: roundMs(fields.ms) },
      'configuration unchanged',
    )
  }

  rejected(fields: {
    trigger: ConfigTrigger
    sources: readonly string[]
    issues: readonly SchemaIssue[]
    revision: number
  }): void {
    this.#current().error(
      {
        trigger: fields.trigger,
        sources: fields.sources,
        issues: fields.issues.map(({ path, message }) => ({ path, message })),
        revision: fields.revision,
      },
      'configuration reload rejected',
    )
  }

  sourceFailed(fields: { source: string; err: unknown; consecutiveFailures: number; nextAttemptMs?: number }): void {
    this.#current().warn(fields, 'config source failed')
  }

  sourceRecovered(source: string, failures: number): void {
    this.#current().info({ source, failures }, 'config source recovered')
  }

  listenerFailed(err: unknown): void {
    this.#current().error({ err }, 'config change listener failed')
  }

  keyIgnored(source: string, layer: string, path: string): void {
    this.#current().warn({ source, layer, path }, 'config key ignored')
  }

  closed(): void {
    this.#current().debug('configuration closed')
  }

  #current(): Logger {
    const parent = this.#logger()
    if (parent !== this.#parent || this.#log === undefined) {
      this.#parent = parent
      this.#log = parent.child({ name: 'config' })
    }
    return this.#log
  }
}
