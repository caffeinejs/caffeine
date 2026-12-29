import { token } from '@caffeinejs/di'
import { type Duration, MAX_TIMER_DELAY, Second, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrShutdownConfiguration } from './errors.js'
import { type SignalDispatcher, type ShutdownSignal, detectSignalDispatcher } from './signals.js'

/** The environment variable the kubelet injects into every pod. Presence of it means "running under Kubernetes". */
export const KUBERNETES_ENV_VAR = 'KUBERNETES_SERVICE_HOST'

interface EnvLike {
  [key: string]: string | undefined
}

function hostEnv(): EnvLike {
  return (globalThis as { process?: { env?: EnvLike } }).process?.env ?? {}
}

/** Whether the process is running inside a Kubernetes pod. */
export function isKubernetes(env: EnvLike = hostEnv()): boolean {
  return (env[KUBERNETES_ENV_VAR] ?? '') !== ''
}

/** Whether a test runner is driving the process, where no signal handler is installed by default. */
export function isTestEnvironment(env: EnvLike = hostEnv()): boolean {
  return env.NODE_ENV === 'test' || env.VITEST !== undefined
}

/** The injection key of the resolved shutdown policy. */
export const kShutdownPolicy = token<ShutdownOptions>(Symbol('caffeine.shutdown.policy'))

/** The resolved shutdown policy. */
export interface ShutdownOptions {
  /** How long to keep serving once readiness fails. */
  drainDelay: Duration
  /** The budget for the whole teardown, once the drain delay is over. `0` waits indefinitely. */
  shutdownTimeout: Duration
  /** The pod's `terminationGracePeriodSeconds`, which the drain delay and the teardown budget must fit. */
  terminationGracePeriod: Duration
  /** The signals that trigger a graceful shutdown, or `false` to install none. */
  signals: readonly ShutdownSignal[] | false
  dispatcher: SignalDispatcher
}

/** The shutdown settings, as a node of the configuration gives them. The dispatcher is set on the builder only. */
export interface ShutdownConfig {
  drainDelay?: Duration
  shutdownTimeout?: Duration
  terminationGracePeriod?: Duration
  signals?: readonly ShutdownSignal[] | false
}

// The Kubernetes default, used whenever the pod does not publish its own value.
const DEFAULT_GRACE_PERIOD = 30 * Second

/** Margin left between the end of the drain budget and the orchestrator's `SIGKILL`. */
const GRACE_MARGIN = 2 * Second

/** What is left of the grace period once the drain delay and the `SIGKILL` margin are taken out. */
function remainingBudget(drainDelay: Duration, terminationGracePeriod: Duration): Duration {
  return Math.max(0, terminationGracePeriod - drainDelay - GRACE_MARGIN)
}

/** The policy of an application that configures none, in the environment given. */
export function defaultShutdownOptions(env: EnvLike = hostEnv()): ShutdownOptions {
  const drainDelay = isKubernetes(env) ? 5 * Second : 0

  return {
    drainDelay,
    shutdownTimeout: remainingBudget(drainDelay, DEFAULT_GRACE_PERIOD),
    terminationGracePeriod: DEFAULT_GRACE_PERIOD,
    signals: isTestEnvironment(env) ? false : ['SIGTERM', 'SIGINT'],
    dispatcher: detectSignalDispatcher(),
  }
}

/** The policy `config` describes, completed with the defaults. */
export function mergeShutdownConfig(
  config: ShutdownConfig,
  options: { dispatcher?: SignalDispatcher } = {},
): ShutdownOptions {
  const defaults = defaultShutdownOptions()
  // Resolved before the timeout, which is derived from both of them when nothing configured it.
  const drainDelay = config.drainDelay ?? defaults.drainDelay
  const terminationGracePeriod = config.terminationGracePeriod ?? defaults.terminationGracePeriod

  return {
    drainDelay,
    shutdownTimeout: config.shutdownTimeout ?? remainingBudget(drainDelay, terminationGracePeriod),
    terminationGracePeriod,
    signals: config.signals ?? defaults.signals,
    dispatcher: options.dispatcher ?? defaults.dispatcher,
  }
}

/** The outcome of validating a resolved policy: the corrected options plus anything worth saying aloud. */
export interface ShutdownValidation {
  options: ShutdownOptions
  warnings: readonly string[]
}

/**
 * Checks that the drain delay and the teardown budget fit the termination grace period, and lowers a budget that does
 * not, with a warning.
 *
 * @param origin - `drainDelayInCode` says that code set the drain delay, so that a `0` draws no warning.
 * @throws ErrShutdownConfiguration when the drain delay alone does not fit, or a duration is longer than a timer can
 *   wait.
 */
export function validateShutdownOptions(
  options: ShutdownOptions,
  env: EnvLike = hostEnv(),
  origin: { drainDelayInCode?: boolean } = {},
): ShutdownValidation {
  for (const [label, value, method] of [
    ['termination grace period', options.terminationGracePeriod, '.terminationGracePeriod(...)'],
    ['drain delay', options.drainDelay, '.drainDelay(...)'],
    ['shutdown timeout', options.shutdownTimeout, '.shutdownTimeout(...)'],
  ] as const) {
    if (value > MAX_TIMER_DELAY) {
      throw new ErrShutdownConfiguration(
        errMessage(
          `Cannot configure graceful shutdown: a ${label} of "${formatDuration(value)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
        )
          .solutions(`Lower the ${label} with ${method}, to at most ${formatDuration(MAX_TIMER_DELAY)}`)
          .reference('@caffeinejs/application', ErrShutdownConfiguration)
          .build(),
      )
    }
  }

  const warnings: string[] = []
  const budget = options.drainDelay + options.shutdownTimeout
  const remaining = remainingBudget(options.drainDelay, options.terminationGracePeriod)

  // Checked on the drain delay alone: a derived timeout is floored at 0, so a budget that fits says nothing
  // about a drain delay that has already eaten the whole grace period.
  if (remaining <= 0) {
    throw new ErrShutdownConfiguration(
      errMessage(
        `Cannot configure graceful shutdown: a drain delay of ${options.drainDelay}ms does not fit in a termination grace period of ${options.terminationGracePeriod}ms`,
      )
        .solutions(
          'Lower the drain delay with .drainDelay(...)',
          'Raise terminationGracePeriodSeconds on the pod spec and mirror it with .terminationGracePeriod(...)',
        )
        .reference('@caffeinejs/application', ErrShutdownConfiguration)
        .build(),
    )
  }

  if (budget + GRACE_MARGIN > options.terminationGracePeriod) {
    warnings.push(
      `Shutdown budget (${budget}ms) exceeds the termination grace period (${options.terminationGracePeriod}ms); ` +
        `the shutdown timeout was clamped to ${remaining}ms so in-flight work is not cut short by SIGKILL`,
    )

    options = { ...options, shutdownTimeout: remaining }
  }

  // A 0 written in code is a decision, and a fluent method is the last word. One from the configuration is how a
  // copied environment turns off the drain of an application a Service does route to.
  if (options.drainDelay === 0 && isKubernetes(env) && origin.drainDelayInCode !== true) {
    warnings.push(
      'Shutdown drain delay is 0 under Kubernetes, from the configuration: behind a Service, the application stops ' +
        'accepting before Kubernetes stops routing to it, so every rolling deploy drops requests. For an application ' +
        'nothing routes to, set .drainDelay(0) in code',
    )
  }

  return { options, warnings }
}

/**
 * Validates a policy, sends the warnings to its dispatcher, and returns the corrected policy.
 *
 * @throws ErrShutdownConfiguration when the drain delay alone does not fit, or a duration is longer than a timer can
 *   wait.
 */
export function finalizeShutdownOptions(
  options: ShutdownOptions,
  origin: { drainDelayInCode?: boolean } = {},
): ShutdownOptions {
  const validated = validateShutdownOptions(options, hostEnv(), origin)

  for (const warning of validated.warnings) {
    options.dispatcher.warn(warning)
  }

  return validated.options
}
