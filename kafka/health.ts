import { down, HealthIndicator, type HealthReport, up } from '@caffeinejs/application/health'
import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaContainerStatus, KafkaListenerContainer } from './consumer/consumer.js'

/** Options of the builder's `health(...)`. */
export interface KafkaHealthOptions {
  /**
   * How long a consumer may stay disconnected from a broker before the instance reports `disconnected`. Default
   * 10 * Second. Applies to `status()` whether or not readiness is enabled.
   */
  disconnectGrace?: Duration
}

/** The states in which an instance is considered able to consume. */
const HEALTHY: ReadonlySet<KafkaContainerStatus> = new Set<KafkaContainerStatus>([
  'running',
  // A rebalance is a normal, brief part of group membership. Reporting it as unhealthy would take every replica
  // out of the routing table at the same moment a partition moves — the exact flap readiness exists to avoid.
  'rebalancing',
])

/**
 * Reports the listener container state of one Kafka instance that enabled `health()` to the readiness probe, so
 * "ready" means the instance's consumers are actually running — not just that it started, or that its port is open.
 * Named `kafka` for the default instance and `kafka:<name>` for a named one. Up while `running` or `rebalancing`;
 * down otherwise, `disconnected` included: a consumer that lost its broker for longer than the grace.
 *
 * On the readiness group only. A broker outage must never reach liveness: restarting the pod does not fix Kafka,
 * it just removes a consumer that would otherwise resume the moment the group recovers.
 */
export class KafkaHealthIndicator extends HealthIndicator {
  readonly #engine: Pick<KafkaListenerContainer, 'name' | 'status'>
  readonly #name: string

  constructor(engine: Pick<KafkaListenerContainer, 'name' | 'status'>, name: string) {
    super()
    this.#engine = engine
    this.#name = name
  }

  get name(): string {
    return this.#name
  }

  check(): HealthReport {
    const status = this.#engine.status()
    return HEALTHY.has(status) ? up({ status }) : down(`${this.#engine.name} is ${status}`, { status })
  }
}
