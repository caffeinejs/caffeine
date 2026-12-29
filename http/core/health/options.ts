import { defaultHealthRegistryOptions } from '@caffeinejs/application/health'
import { isKubernetes } from '@caffeinejs/application/shutdown'
import type { Duration } from '@caffeinejs/std/duration'

import type { RouteOptions } from '../routing/options.js'

interface EnvLike {
  [key: string]: string | undefined
}

function hostEnv(): EnvLike {
  return (globalThis as { process?: { env?: EnvLike } }).process?.env ?? {}
}

/** The paths of the liveness, readiness and startup probes. */
export interface HealthPaths {
  live: string
  ready: string
  startup: string
}

/** The resolved health configuration. */
export interface HealthOptions {
  /** Whether the probe routes are mounted at all. */
  enabled: boolean
  paths: HealthPaths
  /** How long one indicator may take before it is aborted and reported `down`. */
  indicatorTimeout: Duration
  /** How long a whole probe may take, however many indicators there are. */
  probeDeadline: Duration
  /** How long an evaluation is reused. */
  cacheTTL: Duration
  /** Whether `?verbose` may expand the response body, which then names your dependencies. */
  verbose: boolean
  /** Whether `?exclude=<name>` may skip an indicator, which lets a caller make readiness lie. */
  exclude: boolean
  /** Route options of every probe, merged in order. */
  routeOptions: ReadonlyArray<Partial<RouteOptions>>
}

export const DEFAULT_HEALTH_PATHS: HealthPaths = {
  live: '/livez',
  ready: '/readyz',
  startup: '/startupz',
}

/**
 * What {@link mergeHealthConfig} gives a setting left out. Without an `enabledDefault`, `enabled` is on only inside a
 * Kubernetes pod.
 */
export function defaultHealthOptions(env: EnvLike = hostEnv()): HealthOptions {
  return {
    enabled: isKubernetes(env),
    paths: { ...DEFAULT_HEALTH_PATHS },
    ...defaultHealthRegistryOptions(),
    verbose: false,
    exclude: false,
    routeOptions: [],
  }
}

/**
 * The health settings a configuration node holds: `Health(...)` reads the budgets, and `healthProbes(...)` the rest.
 */
export interface HealthConfig {
  enabled?: boolean
  paths?: Partial<HealthPaths>
  indicatorTimeout?: Duration
  probeDeadline?: Duration
  cacheTtl?: Duration
  verbose?: boolean
  exclude?: boolean
}

/** Fills in the defaults of the settings `config` leaves out; `enabledDefault` is the default of `enabled`. */
export function mergeHealthConfig(config: HealthConfig, options: { enabledDefault?: boolean } = {}): HealthOptions {
  const defaults = defaultHealthOptions()

  return {
    enabled: config.enabled ?? options.enabledDefault ?? defaults.enabled,
    paths: { ...defaults.paths, ...config.paths },
    indicatorTimeout: config.indicatorTimeout ?? defaults.indicatorTimeout,
    probeDeadline: config.probeDeadline ?? defaults.probeDeadline,
    cacheTTL: config.cacheTtl ?? defaults.cacheTTL,
    verbose: config.verbose ?? defaults.verbose,
    exclude: config.exclude ?? defaults.exclude,
    routeOptions: defaults.routeOptions,
  }
}
