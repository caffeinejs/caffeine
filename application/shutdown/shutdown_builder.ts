import type { Duration } from '@caffeinejs/std/duration'

import { type FeatureConfigureKit, kFeatureName } from '../feature.js'
import { FeatureBuilder } from '../feature_builder.js'
import {
  type ShutdownConfig,
  finalizeShutdownOptions,
  kShutdownPolicy,
  mergeShutdownConfig,
} from './shutdown_options.js'
import type { ShutdownSignal, SignalDispatcher } from './signals.js'

/** What `.shutdown(...)` hands its callback to configure graceful shutdown. */
export class ShutdownBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'shutdown'

  #config: Partial<ShutdownConfig> | undefined
  #values: ShutdownConfig = {}
  #dispatcher: SignalDispatcher | undefined

  /**
   * Reads every setting from a node of the configuration, such as `config.app.shutdown`. A fluent method wins over it.
   */
  config(config: Partial<ShutdownConfig>): this {
    this.#config = config
    return this
  }

  /**
   * How long to keep serving once readiness fails, for the orchestrator to stop routing here. Defaults to 5 seconds
   * under Kubernetes, and to `0`, no wait, elsewhere.
   */
  drainDelay(delay: Duration): this {
    this.#values.drainDelay = delay
    return this
  }

  /**
   * The budget for the whole teardown: past it, open connections are cut and hooks still running are not waited for.
   * `0` waits indefinitely; defaults to what is left of the grace period, less a margin.
   */
  shutdownTimeout(timeout: Duration): this {
    this.#values.shutdownTimeout = timeout
    return this
  }

  /** The pod's `terminationGracePeriodSeconds`, which cannot be read from inside the pod. Defaults to 30 seconds. */
  terminationGracePeriod(period: Duration): this {
    this.#values.terminationGracePeriod = period
    return this
  }

  /**
   * The signals that trigger a graceful shutdown, or `false` for none. Defaults to `SIGTERM` and `SIGINT`, and to
   * `false` under a test runner.
   */
  signals(signals: readonly ShutdownSignal[] | false): this {
    this.#values.signals = signals === false ? false : [...signals]
    return this
  }

  /** Replaces the {@link SignalDispatcher} of the host runtime, such as to observe a shutdown in a test. */
  dispatcher(dispatcher: SignalDispatcher): this {
    this.#dispatcher = dispatcher
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    // Validated here, at `bootstrap()` while the logs are still being watched, rather than during the shutdown a
    // bad budget would ruin.
    const policy = finalizeShutdownOptions(mergeShutdownConfig(this.#inputs(), { dispatcher: this.#dispatcher }), {
      drainDelayInCode: this.#values.drainDelay !== undefined,
    })

    kit.container.bind(kShutdownPolicy, t => t.toValue(policy).internal())
  }

  /** What a fluent method set, else what the configuration node carries. */
  #inputs(): ShutdownConfig {
    return {
      drainDelay: this.#values.drainDelay ?? this.#config?.drainDelay,
      shutdownTimeout: this.#values.shutdownTimeout ?? this.#config?.shutdownTimeout,
      terminationGracePeriod: this.#values.terminationGracePeriod ?? this.#config?.terminationGracePeriod,
      signals: this.#values.signals ?? this.#config?.signals,
    }
  }
}
