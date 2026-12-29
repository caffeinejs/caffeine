import type { ApplicationAvailability } from './availability.js'
import type { HealthGroup } from './indicator.js'
import type { GroupOutcome, HealthRegistry, IndicatorOutcome } from './registry.js'

/** One line of a probe's own state: boot, traffic or liveness. */
export interface ProbeCheck {
  name: string
  ok: boolean
  detail?: string
}

/** A probe's verdict, and the checks and indicator outcomes it was reached from. */
export interface ProbeResult {
  ok: boolean
  checks: readonly ProbeCheck[]
  outcomes: readonly IndicatorOutcome[]
}

export interface ProbeOptions {
  /** Names of indicators to skip. A call that excludes any runs an evaluation of its own, never a cached one. */
  exclude?: readonly string[]
}

/**
 * The application's liveness, readiness and startup verdicts. Readiness and startup fail until the application runs,
 * and no method rejects.
 */
export class ApplicationHealth {
  readonly #availability: ApplicationAvailability
  readonly #registry: HealthRegistry

  constructor(availability: ApplicationAvailability, registry: HealthRegistry) {
    this.#availability = availability
    this.#registry = registry
  }

  /** Fails after `markBroken()`, and when a critical indicator of the `liveness` group is down. */
  async liveness(options: ProbeOptions = {}): Promise<ProbeResult> {
    const outcome = this.#livenessChecks().every(check => check.ok)
      ? await this.#evaluate('liveness', options)
      : undefined

    // Read again once the indicators are done: a `markBroken()` that landed meanwhile fails this call too.
    return result(this.#livenessChecks(), outcome)
  }

  /**
   * Fails while the application boots, drains or refuses traffic, and when a critical indicator of the `readiness`
   * group is down.
   */
  async readiness(options: ProbeOptions = {}): Promise<ProbeResult> {
    const outcome = this.#readinessChecks().every(check => check.ok)
      ? await this.#evaluate('readiness', options)
      : undefined

    // Read again once the indicators are done: a drain that began meanwhile fails this call too, so no poll made
    // during the drain reports the application ready.
    return result(this.#readinessChecks(), outcome)
  }

  /** Fails until boot has completed, and when a critical indicator of the `startup` group is down. */
  async startup(options: ProbeOptions = {}): Promise<ProbeResult> {
    const availability = this.#availability
    const checks: ProbeCheck[] = [
      { name: 'started', ok: availability.started, detail: availability.started ? undefined : 'starting' },
    ]

    const outcome = availability.started ? await this.#evaluate('startup', options) : undefined

    return result(checks, outcome)
  }

  #livenessChecks(): ProbeCheck[] {
    const availability = this.#availability

    return [{ name: 'live', ok: availability.live === 'correct', detail: availability.livenessReason }]
  }

  #readinessChecks(): ProbeCheck[] {
    const availability = this.#availability

    return [
      { name: 'started', ok: availability.started, detail: availability.started ? undefined : 'starting' },
      { name: 'accepting', ok: availability.ready === 'accepting', detail: availability.readinessReason },
      { name: 'live', ok: availability.live === 'correct', detail: availability.livenessReason },
    ]
  }

  #evaluate(group: HealthGroup, options: ProbeOptions): Promise<GroupOutcome> {
    return this.#registry.evaluate(group, options.exclude === undefined ? undefined : new Set(options.exclude))
  }
}

function result(checks: readonly ProbeCheck[], outcome: GroupOutcome | undefined): ProbeResult {
  return {
    ok: checks.every(check => check.ok) && (outcome?.ok ?? true),
    checks,
    outcomes: outcome?.outcomes ?? [],
  }
}
