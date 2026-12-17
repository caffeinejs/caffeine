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
 * The callback an application writes to configure a feature, handed the builder and one context argument: the
 * configuration, the store it came from, and a container still open to binding.
 *
 * `config` is a snapshot: `b.port(config.app.server.port)` and `b.config(config.app.server)` both hand over the
 * values the application started with, and a reload reaches neither. A feature that has to act on a change
 * subscribes with `store.onChange(...)`.
 *
 * It runs before the container initializes, so `container.bind(...)` is legal here and `container.get(...)` does
 * not exist yet.
 *
 * ```ts
 * .install(Kafka((k, { config }) => k.brokers(config.app.kafka.brokers)))
 * ```
 */
export type FeatureConfigurer<B, C = unknown> = (builder: B, kit: FeatureConfigureKit<C>) => void

/**
 * Adds a configure callback to a builder the framework registered itself.
 *
 * `.install(...)` hands a feature its callback at construction, but the built-in features — the shutdown
 * policy, the logger — are registered before the application can name one, so `.shutdown(...)` and its siblings
 * reach the already-registered builder through this. Symbol-keyed so it stays off the fluent
 * surface. Callbacks run in the order they were added.
 */
export const kAddConfigurer = Symbol('caffeine.feature.addConfigurer')

/**
 * The shape every feature builder takes: a fluent authoring surface that is also the {@link Feature}.
 *
 * A subclass names itself with {@link kFeatureName}, holds whatever its fluent methods set in ordinary
 * fields, binds in {@link configure}, looks bindings up in {@link bootstrap}, and starts and stops the work it takes in
 * in {@link onRun} and {@link onStop}. The base owns one thing: running the application's configure callbacks against
 * the builder, with the resolved configuration, immediately before {@link configure}.
 *
 * A value set by a fluent method is **final**. Configuration reaches a feature because the callback wired it
 * — `s.port(config.app.server.port)` — and not through any path the builder opens on its own.
 *
 * `C` is the application configuration type, so the `config` and `store` on the callback's kit are typed
 * against the tree the application actually declared.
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

  /**
   * Binds what this feature produces. Runs after configuration has resolved and before the container
   * initializes, so binding is still open.
   */
  protected configure(_kit: FeatureConfigureKit<C>): void | Promise<void> {
    // Nothing to bind.
  }

  /**
   * Looks up bindings. Runs after the container initializes.
   */
  protected bootstrap(_kit: BootstrapKit<C>): void | Promise<void> {
    // Nothing to look up.
  }

  /**
   * Starts the work this feature takes in. Runs during `Application.run()`, after every feature has bootstrapped and
   * before the platform starts serving; an application only readied with `bootstrap()` never calls it. One that
   * rejects fails `run()` and closes what it had opened itself: {@link onStop} is not called.
   */
  protected onRun(_kit: BootstrapKit<C>): void | Promise<void> {
    // Nothing to start.
  }

  /**
   * Stops taking in work and waits for what is in flight, for at most the kit's `timeLeft`. Runs during
   * `Application.close()`, once the platform has finished what it took in or spent the shutdown budget, before any
   * component is destroyed, and only when {@link onRun} completed or the feature has none.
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
