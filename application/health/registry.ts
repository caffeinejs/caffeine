import type { Provider } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

import type { Logger } from '../logger/index.js'
import { type HealthGroup, type HealthIndicator, type HealthReport, type HealthStatus } from './indicator.js'
import { defaultHealthRegistryOptions } from './options.js'

/** One indicator's outcome for a single evaluation. */
export interface IndicatorOutcome {
  name: string
  status: HealthStatus
  critical: boolean
  detail?: string
  data?: Record<string, unknown>
  duration: Duration
}

/** The aggregate verdict for one probe group. */
export interface GroupOutcome {
  /** Whether the probe passes: no critical indicator reported `down`. */
  ok: boolean
  /** Whether something failed without failing the probe. */
  degraded: boolean
  outcomes: readonly IndicatorOutcome[]
}

export interface HealthRegistryOptions {
  indicatorTimeout: Duration
  probeDeadline: Duration
  cacheTTL: Duration
}

interface CacheEntry {
  at: number
  outcome: GroupOutcome
}

const EMPTY_OUTCOME: GroupOutcome = { ok: true, degraded: false, outcomes: [] }

/**
 * Runs the {@link HealthIndicator}s of one probe group under a bounded budget.
 *
 * Three properties the probe contract depends on, none of which come for free:
 *
 * - **It always answers.** An indicator that ignores its {@link AbortSignal} is raced against the deadline and
 *   reported `down`, rather than holding the response open until the kubelet's own timeout fires.
 * - **It coalesces.** Concurrent probes share one evaluation, so N in-flight requests are never N dependency calls.
 * - **It caches.** Within `cacheTTL` an evaluation is reused, which is what keeps
 *   `replicas × probeInterval` from turning into that many queries per second against a shared dependency.
 *
 * Caching and coalescing are skipped when the caller excludes indicators, since exclusions change the answer.
 *
 * The indicators are resolved on every evaluation, so each may have any lifetime. When they cannot be resolved,
 * `readiness` reports one critical `down` outcome named `indicators`, and the other groups pass: failing those would
 * restart the process. The outcome says nothing of the cause, which is logged as an error.
 */
export class HealthRegistry {
  readonly #cache = new Map<HealthGroup, CacheEntry>()
  readonly #inflight = new Map<HealthGroup, Promise<GroupOutcome>>()
  readonly #indicators: Provider<readonly HealthIndicator[] | undefined>
  readonly #options: HealthRegistryOptions
  readonly #logger: Logger

  /**
   * @param options - The budgets to evaluate with, {@link defaultHealthRegistryOptions} when `undefined`.
   */
  constructor(
    indicators: Provider<readonly HealthIndicator[] | undefined>,
    options: HealthRegistryOptions | undefined,
    logger: Logger,
  ) {
    this.#indicators = indicators
    this.#options = options ?? defaultHealthRegistryOptions()
    this.#logger = logger
  }

  /**
   * Evaluates a group, reusing a cached or in-flight evaluation when possible. `exclude` names indicators to skip
   * and bypasses both, because a filtered result must never be served to an unfiltered caller.
   */
  evaluate(group: HealthGroup, exclude?: ReadonlySet<string>): Promise<GroupOutcome> {
    if (exclude !== undefined && exclude.size > 0) {
      return this.#evaluate(group, exclude)
    }

    const cached = this.#cache.get(group)
    if (cached !== undefined && Date.now() - cached.at < this.#options.cacheTTL) {
      return Promise.resolve(cached.outcome)
    }

    const inflight = this.#inflight.get(group)
    if (inflight !== undefined) {
      return inflight
    }

    const evaluation = this.#evaluate(group)
      .then(outcome => {
        this.#cache.set(group, { at: Date.now(), outcome })
        return outcome
      })
      .finally(() => {
        this.#inflight.delete(group)
      })

    this.#inflight.set(group, evaluation)

    return evaluation
  }

  async #evaluate(group: HealthGroup, exclude?: ReadonlySet<string>): Promise<GroupOutcome> {
    // Started first: building the indicators spends the probe's budget too.
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new Error('deadline')), this.#options.probeDeadline)
    timer.unref?.()

    try {
      let indicators: HealthIndicator[]
      try {
        indicators = (this.#indicators.get() ?? []).filter(
          indicator => indicator.groups.includes(group) && !exclude?.has(indicator.name),
        )
      } catch (error) {
        this.#logger.error({ err: error, group }, 'Cannot resolve the health indicators')
        return group === 'readiness' ? unresolved() : EMPTY_OUTCOME
      }

      if (indicators.length === 0) {
        return EMPTY_OUTCOME
      }

      const outcomes = await Promise.all(indicators.map(indicator => this.#check(indicator, deadline.signal)))

      let ok = true
      let degraded = false

      for (const outcome of outcomes) {
        if (outcome.status === 'up') {
          continue
        }
        if (outcome.status === 'down' && outcome.critical) {
          ok = false
        } else {
          degraded = true
        }
      }

      return { ok, degraded, outcomes }
    } finally {
      clearTimeout(timer)
    }
  }

  async #check(indicator: HealthIndicator, deadline: AbortSignal): Promise<IndicatorOutcome> {
    const critical = indicator.critical
    const started = Date.now()
    const controller = new AbortController()
    const abort = (reason: unknown): void => controller.abort(reason)

    if (deadline.aborted) {
      abort(deadline.reason)
    } else {
      deadline.addEventListener('abort', () => abort(deadline.reason), { once: true })
    }

    const timer = setTimeout(() => abort(new Error('timeout')), this.#options.indicatorTimeout)
    timer.unref?.()

    // An indicator is not obliged to honour the signal, so the deadline is enforced by racing it rather than by
    // trusting it. `settled` is what keeps the loser of the race from rejecting later, unobserved.
    let settled = false
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        if (!settled) {
          reject(controller.signal.reason)
        }
      }
      if (controller.signal.aborted) {
        onAbort()
      } else {
        controller.signal.addEventListener('abort', onAbort, { once: true })
      }
    })

    try {
      const report: HealthReport = await Promise.race([Promise.resolve(indicator.check(controller.signal)), aborted])

      return {
        name: indicator.name,
        status: report.status,
        critical,
        detail: report.detail,
        data: report.data,
        duration: Date.now() - started,
      }
    } catch (error) {
      return {
        name: indicator.name,
        status: 'down',
        critical,
        detail: reasonOf(error),
        duration: Date.now() - started,
      }
    } finally {
      settled = true
      clearTimeout(timer)
      if (onAbort !== undefined) {
        controller.signal.removeEventListener('abort', onAbort)
      }
    }
  }
}

// Carries no detail: a verbose probe prints it to whoever can reach the route.
function unresolved(): GroupOutcome {
  return {
    ok: false,
    degraded: false,
    outcomes: [{ name: 'indicators', status: 'down', critical: true, duration: 0 }],
  }
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}
