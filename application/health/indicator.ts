/** The verdict a single {@link HealthIndicator} returns for one evaluation. */
export type HealthStatus = 'up' | 'down' | 'degraded'

/**
 * The probe an indicator contributes to. An indicator declaring no group belongs to `readiness` only —
 * dependencies must never reach liveness, or a dependency blip restarts the process.
 */
export type HealthGroup = 'liveness' | 'readiness' | 'startup'

/** The groups an indicator joins when it declares none. */
export const DEFAULT_HEALTH_GROUPS: readonly HealthGroup[] = ['readiness']

/**
 * One indicator's outcome.
 *
 * `detail` is what a verbose probe response prints. `data` reaches only in-process callers, through
 * `ProbeResult.outcomes`: what an operator reading the probe needs belongs in `detail`.
 */
export interface HealthReport {
  status: HealthStatus
  detail?: string
  data?: Record<string, unknown>
}

/**
 * A dependency check contributed to a probe. Extend it and bind the class as a container bean —
 * `@Injectable()` auto-extends the parent, or bind with `.extends(HealthIndicator)` / `@Extends()`. Every
 * application collects such beans into its `ApplicationHealth` — the one place they are discovered.
 *
 * Any lifetime works: the indicators of every group are resolved on each evaluation, so a constructor does no slow work.
 * A request-scoped one resolves only inside a request scope: an evaluation started outside one, such as by a Watt
 * check, fails readiness.
 *
 * `check` receives an {@link AbortSignal} that fires when the probe deadline elapses, so a slow dependency call
 * can be cancelled instead of outliving the response it was meant to produce.
 *
 * ```ts
 * @Injectable()
 * class DatabaseHealth extends HealthIndicator {
 *   get name(): string {
 *     return 'database'
 *   }
 *
 *   async check(signal: AbortSignal): Promise<HealthReport> {
 *     await this.db.query('SELECT 1', { signal })
 *     return up()
 *   }
 * }
 * ```
 */
export abstract class HealthIndicator {
  /** Identifies the indicator in a verbose probe body. Must be unique across the application. */
  abstract get name(): string

  /** The probes this indicator contributes to. Defaults to {@link DEFAULT_HEALTH_GROUPS}. */
  get groups(): readonly HealthGroup[] {
    return DEFAULT_HEALTH_GROUPS
  }

  /**
   * Whether a `down` verdict fails the probe. Defaults to `true`.
   *
   * Override it to `false` for a dependency the process can serve without: the indicator then reports `degraded`,
   * the probe stays 200, and the pod keeps taking traffic. Consider it for any dependency shared across every
   * replica — a critical indicator on a shared database removes the whole fleet from the Service at once, and no
   * pod then receives the traffic that would show it recovered.
   */
  get critical(): boolean {
    return true
  }

  abstract check(signal: AbortSignal): Promise<HealthReport> | HealthReport
}

/** A healthy report. */
export function up(data?: Record<string, unknown>): HealthReport {
  return data === undefined ? { status: 'up' } : { status: 'up', data }
}

/** A failing report. Fails the probe when the indicator is critical. */
export function down(detail?: string, data?: Record<string, unknown>): HealthReport {
  return { status: 'down', detail, data }
}

/** A failing report that never fails the probe. */
export function degraded(detail?: string, data?: Record<string, unknown>): HealthReport {
  return { status: 'degraded', detail, data }
}
