import type { ContainerBindingOps, ContainerOps } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { ConfigSnapshot, ConfigStore } from './config/index.js'
import { ErrCaffeine } from './error.js'
import type { Logger } from './logger/logger.js'

/**
 * What a feature is handed when the application configures it, and the second argument of the configure callback an
 * application writes.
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

/** What a feature is handed when the application bootstraps or runs it. */
export interface BootstrapKit<C = unknown> {
  /** Looks bindings up. Binding is closed. */
  container: ContainerOps

  /** The configuration as it is when the application hands over the kit. A reload never reaches it. */
  config: ConfigSnapshot<C>

  /** The loaded configuration: the current snapshot, change notification, and what explains a value. */
  store: ConfigStore<C>

  /** The application's logger, as the logger feature configured it. */
  logger: Logger
}

/** What a feature is handed when the application stops it. */
export interface StopKit<C = unknown> extends BootstrapKit<C> {
  /**
   * What is left of the shutdown budget as the hook is called, `0` once it is spent. `Infinity` when the application
   * waits indefinitely: never give that to a timer, which would fire at once.
   */
  timeLeft: Duration
}

/** The key a {@link Feature} is named under. */
export const kFeatureName = Symbol('caffeine.feature.name')
export const kFeatureConfigure = Symbol('caffeine.feature.configure')
export const kFeatureBootstrap = Symbol('caffeine.feature.bootstrap')
export const kFeatureRun = Symbol('caffeine.feature.run')
export const kFeatureStop = Symbol('caffeine.feature.stop')

/** What `.install(...)` takes: a named unit the application configures, runs and stops. */
export interface Feature<C = unknown> {
  /**
   * The name `.install(...)` accepts once. A feature that takes an instance name folds it in, as `kafka:orders` does.
   */
  get [kFeatureName](): string

  /** Binds what the feature produces. Nothing can be looked up yet. */
  [kFeatureConfigure](kit: FeatureConfigureKit<C>): void | Promise<void>

  /** Looks bindings up. Features bootstrap concurrently, so it must not depend on another feature's bootstrap. */
  [kFeatureBootstrap]?(kit: BootstrapKit<C>): void | Promise<void>

  /**
   * Starts the work the feature takes in, such as consuming a queue. Before it rejects, it must close what it opened
   * itself: {@link kFeatureStop} is not called.
   */
  [kFeatureRun]?(kit: BootstrapKit<C>): void | Promise<void>

  /**
   * Stops taking in work and waits for what is in flight, for at most {@link StopKit.timeLeft}. Called once, and only
   * when the feature ran.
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

/** Thrown when a component needs a feature the application never installed. */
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
