import { isKubernetes } from '@caffeinejs/application/shutdown'

import type { RouteOptions } from '../routing/options.js'
import { mergeHealthConfig, type HealthConfig, type HealthOptions, type HealthPaths } from './options.js'

/**
 * Fluently builds what `healthProbes()` mounts: whether, where, and how the probes answer.
 *
 * What a fluent method sets is final. To let the environment redirect a setting, declare a block of
 * {@link HealthConfig} in the application's schema and hand its node to {@link config}.
 * The budgets the probes answer under are not configured here — they are the health feature's,
 * `.install(Health(...))`.
 */
export class HealthProbesBuilder {
  #k8s = false
  #config: Partial<HealthConfig> | undefined
  readonly #values: HealthConfig = {}
  readonly #routeOptions: Partial<RouteOptions>[] = []

  /**
   * Reads the probe settings from a node of the configuration tree, e.g. `config.app.health` — the same node
   * `Health(h => h.config(...))` reads its budgets from. The node is read once, when the plugin is built. A
   * fluent method called alongside this one wins over what the node carries.
   */
  config(config: Partial<HealthConfig>): this {
    this.#config = config
    return this
  }

  /** Forces the probes on or off, overriding the Kubernetes auto-detection. */
  enabled(enabled: boolean = true): this {
    this.#values.enabled = enabled
    return this
  }

  /**
   * Opts into the Kubernetes auto-detection for the `enabled` default: on inside a pod
   * (`KUBERNETES_SERVICE_HOST` present), off elsewhere. Registering the plugin at all already enables the
   * probes by default — call this only to gate that default on the environment instead.
   */
  k8s(): this {
    this.#k8s = true
    return this
  }

  /** Overrides one or more probe paths. Defaults: `/livez`, `/readyz`, `/startupz`. */
  paths(paths: Partial<HealthPaths>): this {
    this.#values.paths = { ...this.#values.paths, ...paths }
    return this
  }

  /** Allows `?verbose` to expand the response body. Off by default: the body names your dependencies. */
  verbose(verbose: boolean = true): this {
    this.#values.verbose = verbose
    return this
  }

  /** Allows `?exclude=<name>` to skip an indicator. Off by default: it lets a caller make readiness lie. */
  exclude(exclude: boolean = true): this {
    this.#values.exclude = exclude
    return this
  }

  /**
   * Sets route options on every probe, such as `{ telemetry: false }`, which `o11y()` of `@caffeinejs/o11y/http` reads.
   * Calls merge as the inputs of a router's `config(...)` do.
   */
  routeOptions(options: Partial<RouteOptions>): this {
    this.#routeOptions.push(options)
    return this
  }

  /** Folds the fluent values and the configured block into {@link HealthOptions}. */
  resolve(): HealthOptions {
    // Registering the plugin at all is the opt-in; `.k8s()` is what gates that default on the environment
    // instead. An explicit `enabled` — fluent or configured — always wins over both.
    const enabledDefault = this.#k8s ? isKubernetes() : true

    return { ...mergeHealthConfig(this.#inputs(), { enabledDefault }), routeOptions: [...this.#routeOptions] }
  }

  /** What a fluent method set, else what the configuration node carries. The budget keys are the feature's. */
  #inputs(): HealthConfig {
    return {
      enabled: this.#values.enabled ?? this.#config?.enabled,
      paths: { ...this.#config?.paths, ...this.#values.paths },
      verbose: this.#values.verbose ?? this.#config?.verbose,
      exclude: this.#values.exclude ?? this.#config?.exclude,
    }
  }
}
