import { isKubernetes } from '@caffeinejs/application/shutdown'

import type { RouteOptions } from '../routing/options.js'
import { mergeHealthConfig, type HealthConfig, type HealthOptions, type HealthPaths } from './options.js'

/**
 * Sets up what `healthProbes()` mounts: whether, where and how the probes answer. A fluent method wins over the same
 * setting of {@link HealthProbesBuilder.config}.
 */
export class HealthProbesBuilder {
  #k8s = false
  #config: Partial<HealthConfig> | undefined
  readonly #values: HealthConfig = {}
  readonly #routeOptions: Partial<RouteOptions>[] = []

  /**
   * Reads the probe settings from a node of the configuration tree, e.g. `config.app.health`. `Health(...)` takes the
   * same node.
   */
  config(config: Partial<HealthConfig>): this {
    this.#config = config
    return this
  }

  /** Turns the probes on or off, whatever {@link HealthProbesBuilder.k8s} finds. */
  enabled(enabled: boolean = true): this {
    this.#values.enabled = enabled
    return this
  }

  /** Mounts the probes only inside a Kubernetes pod, unless `enabled` is set. */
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

  /** Sets route options on every probe, such as `{ telemetry: false }`. Calls merge. */
  routeOptions(options: Partial<RouteOptions>): this {
    this.#routeOptions.push(options)
    return this
  }

  /** The settings, with the defaults filled in. */
  resolve(): HealthOptions {
    // Registering the plugin at all is the opt-in; `.k8s()` is what gates that default on the environment
    // instead. An explicit `enabled` — fluent or configured — always wins over both.
    const enabledDefault = this.#k8s ? isKubernetes() : true

    return { ...mergeHealthConfig(this.#inputs(), { enabledDefault }), routeOptions: [...this.#routeOptions] }
  }

  /** The probe settings alone: what a fluent method set, else what the configuration node carries. */
  #inputs(): HealthConfig {
    return {
      enabled: this.#values.enabled ?? this.#config?.enabled,
      paths: { ...this.#config?.paths, ...this.#values.paths },
      verbose: this.#values.verbose ?? this.#config?.verbose,
      exclude: this.#values.exclude ?? this.#config?.exclude,
    }
  }
}
