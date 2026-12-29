import {
  kFeatureBootstrap,
  kFeatureConfigure,
  kFeatureName,
  kFeatureRun,
  kFeatureStop,
  type BootstrapKit,
  type Feature,
  type FeatureConfigureKit,
  type StopKit,
} from './feature.js'

/**
 * The callback that configures a feature, handed its builder and the configuration. `config` keeps the values the
 * application started with: subscribe with `store.onChange(...)` to act on a reload.
 *
 * @example
 * ```ts
 * .install(Kafka((k, { config }) => k.brokers(config.app.kafka.brokers)))
 * ```
 */
export type FeatureConfigurer<B, C = unknown> = (builder: B, kit: FeatureConfigureKit<C>) => void

/** Adds a configure callback to a builder already registered, as the application's own `shutdown` and `logger` are. */
export const kAddConfigurer = Symbol('caffeine.feature.addConfigurer')

/**
 * The base of a feature's fluent builder: keep what the fluent methods set in fields, and bind it in {@link configure}.
 * A value a fluent method set must win over one the configuration gives.
 */
export abstract class FeatureBuilder<C = unknown> implements Feature<C> {
  abstract get [kFeatureName](): string

  readonly #configurers: FeatureConfigurer<never, C>[] = []

  constructor(configure?: FeatureConfigurer<never, C>) {
    if (configure !== undefined) {
      this.#configurers.push(configure)
    }
  }

  [kAddConfigurer](configure: FeatureConfigurer<never, C>): void {
    this.#configurers.push(configure)
  }

  /** Binds what this feature produces. Nothing can be looked up yet. */
  protected configure(_kit: FeatureConfigureKit<C>): void | Promise<void> {
    // Nothing to bind.
  }

  /** Looks bindings up. Features bootstrap concurrently, so it must not depend on another feature's bootstrap. */
  protected bootstrap(_kit: BootstrapKit<C>): void | Promise<void> {
    // Nothing to look up.
  }

  /**
   * Starts the work this feature takes in. Before it rejects, it must close what it opened itself: {@link onStop} is
   * not called.
   */
  protected onRun(_kit: BootstrapKit<C>): void | Promise<void> {
    // Nothing to start.
  }

  /**
   * Stops taking in work and waits for what is in flight, for at most the kit's `timeLeft`. Called only when the
   * feature ran.
   */
  protected onStop(_kit: StopKit<C>): void | Promise<void> {
    // Nothing to stop.
  }

  [kFeatureConfigure](kit: FeatureConfigureKit<C>): void | Promise<void> {
    // Synchronous, and ahead of `configure`: the application calls every feature's hook in order before
    // awaiting any of them, so each builder is fully authored before the first one does asynchronous work.
    for (const configure of this.#configurers) {
      configure(this as never, kit)
    }

    return this.configure(kit)
  }

  [kFeatureBootstrap](kit: BootstrapKit<C>): void | Promise<void> {
    return this.bootstrap(kit)
  }

  [kFeatureRun](kit: BootstrapKit<C>): void | Promise<void> {
    return this.onRun(kit)
  }

  [kFeatureStop](kit: StopKit<C>): void | Promise<void> {
    return this.onStop(kit)
  }
}
