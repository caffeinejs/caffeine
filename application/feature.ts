import type { ContainerBindingOps, ContainerOps } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { ConfigSnapshot, ConfigStore } from './config/index.js'
import { ErrCaffeine } from './error.js'
import type { Logger } from './logger/logger.js'

/**
 * What a feature is handed when the application configures it, and the second argument of the configure
 * callback an application writes: after configuration has resolved and before the container is initialized,
 * so binding is still open.
 */
export interface FeatureConfigureKit<C = unknown> {
  /** IoC container exposing binding operations. Lookup is not available until the container initializes. */
  container: ContainerBindingOps
  /**
   * The configuration the application is being configured with. A snapshot: a node handed from it to a builder keeps
   * these values, and a reload never reaches it.
   */
  config: ConfigSnapshot<C>
  /** The loaded configuration: the current snapshot, change notification, and what explains a value. */
  store: ConfigStore<C>
  /** The application name from `caffeine.name`; `''` when the configuration sets none. */
  name: string
}

/**
 * What a feature is handed when the application bootstraps or runs it, after the container is initialized.
 * Binding is closed; the container exposes lookup only.
 */
export interface BootstrapKit<C = unknown> {
  /**
   * IoC container exposing lookup operations. Binding is closed by this point.
   */
  container: ContainerOps

  /**
   * The configuration as it is when the application hands over the kit. A snapshot: a reload never reaches it.
   *
   * A feature sees `C` as `unknown` here and cannot usefully navigate it. The typed path is the `config` on
   * the kit the application's configure callback was handed.
   */
  config: ConfigSnapshot<C>

  /** The loaded configuration: the current snapshot, change notification, and what explains a value. */
  store: ConfigStore<C>

  /** The application's logger, as the logger feature configured it. */
  logger: Logger
}

/** What a feature is handed when the application stops it. */
export interface StopKit<C = unknown> extends BootstrapKit<C> {
  /**
   * What is left of the shutdown budget as the hook is called. `0` once it is spent. `Infinity` when the application
   * waits indefinitely: take the shorter of it and a limit of your own before starting a timer, which fires at once on
   * `Infinity`.
   */
  timeLeft: Duration
}

/**
 * The keys a feature's lifecycle hangs off. Symbols so the lifecycle stays off the builder's autocomplete:
 * `.install(Kafka(k => …))` sees the fluent surface and nothing else.
 */
export const kFeatureName = Symbol('caffeine.feature.name')
export const kFeatureConfigure = Symbol('caffeine.feature.configure')
export const kFeatureBootstrap = Symbol('caffeine.feature.bootstrap')
export const kFeatureRun = Symbol('caffeine.feature.run')
export const kFeatureStop = Symbol('caffeine.feature.stop')

/**
 * The unit the application orchestrator drives: configured then bootstrapped once, then run and stopped when the
 * application runs and closes, never seen by user code.
 * A feature's fluent builder implements this directly — the authoring methods and the lifecycle live on one
 * object, kept apart by the symbol keys.
 *
 * `C` is the application configuration type, which reaches a feature through {@link FeatureConfigureKit.config}
 * and {@link BootstrapKit.config}.
 */
export interface Feature<C = unknown> {
  /**
   * Stable identifier for this feature. It is the identity `.install` deduplicates on, so a feature accepting
   * an instance name folds it in (`kafka` vs `kafka:orders`) and one image cannot install the same instance
   * twice.
   */
  get [kFeatureName](): string

  /**
   * Runs after configuration resolves and before the container initializes. Bind runtime artifacts here.
   */
  [kFeatureConfigure](kit: FeatureConfigureKit<C>): void | Promise<void>

  /**
   * Runs after the container initializes. Look up bindings here.
   *
   * Features bootstrap concurrently, so nothing here may depend on another feature's bootstrap having run.
   */
  [kFeatureBootstrap]?(kit: BootstrapKit<C>): void | Promise<void>

  /**
   * Starts the work the feature takes in, such as consuming a queue. Runs during `Application.run()`, once every
   * component is ready and every feature has bootstrapped, before the platform starts serving.
   *
   * Features run one after another, in install order. An application only readied with `bootstrap()` runs none, so
   * a feature that takes in work stays idle there.
   *
   * One that rejects fails `run()` and closes what it had opened itself: its {@link kFeatureStop} is not called.
   */
  [kFeatureRun]?(kit: BootstrapKit<C>): void | Promise<void>

  /**
   * Stops taking in work and waits for what is in flight. Runs during `Application.close()`, at the same time as every
   * other feature and before any component is destroyed.
   *
   * The platform finishes what it took in first, since a request may wait for work a feature does: under HTTP, the
   * requests in flight, their `waitUntil` work and every `onClose` hook. When that spends the whole shutdown budget, the
   * hook runs then, with a {@link StopKit.timeLeft} of `0`.
   *
   * Called once, and only when the feature ran, also when `run()` fails after it ran. Past the shutdown budget it is
   * no longer waited for.
   */
  [kFeatureStop]?(kit: StopKit<C>): void | Promise<void>
}

/** Thrown when `.install` installs a feature whose {@link kFeatureName} is already installed. */
export class ErrFeatureAlreadyInstalled extends ErrCaffeine {
  constructor(feature: string) {
    super(
      errMessage(`Cannot install feature "${feature}": it is already installed`)
        .reference('@caffeinejs/application', ErrFeatureAlreadyInstalled)
        .build(),
      'ERR_FEATURE_ALREADY_INSTALLED',
    )
  }
}

/**
 * Thrown by a component that depends on a feature the application never installed — a server plugin reading
 * what only that feature's `.install(...)` binds, for one. The solutions name the missing install, so they
 * come from the throw site.
 */
export class ErrFeatureNotInstalled extends ErrCaffeine {
  constructor(feature: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot use feature "${feature}": it is not installed`)
        .solutions(...solutions)
        .reference('@caffeinejs/application', ErrFeatureNotInstalled)
        .build(),
      'ERR_FEATURE_NOT_INSTALLED',
    )
  }
}
