/** The verdict a single {@link HealthIndicator} returns for one evaluation. */
export type HealthStatus = 'up' | 'down' | 'degraded'

/** The probe an indicator contributes to. Keep a dependency out of `liveness`, or its outage restarts the process. */
export type HealthGroup = 'liveness' | 'readiness' | 'startup'

/** The groups an indicator joins when it declares none. */
export const DEFAULT_HEALTH_GROUPS: readonly HealthGroup[] = ['readiness']

/** One indicator's outcome. A verbose probe response prints `detail`; `data` reaches in-process callers only. */
export interface HealthReport {
  status: HealthStatus
  detail?: string
  data?: Record<string, unknown>
}

/**
 * A dependency check that contributes to a probe: extend it and bind the class. Pass the signal of
 * {@link HealthIndicator.check} on, so that a slow call ends with the probe.
 *
 * @example
 * ```ts
 * @Injectable([Database])
 * class DatabaseHealth extends HealthIndicator {
 *   constructor(private readonly db: Database) {
 *     super()
 *   }
 *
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
   * Whether a `down` verdict fails the probe. Defaults to `true`; return `false` for a dependency the process can serve
   * without, such as one every replica shares.
   */
  get critical(): boolean {
    return true
  }

  abstract check(signal: AbortSignal): Promise<HealthReport> | HealthReport
}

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
