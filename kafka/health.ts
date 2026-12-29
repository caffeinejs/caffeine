import { down, HealthIndicator, type HealthReport, up } from '@caffeinejs/application/health'
import type { Duration } from '@caffeinejs/std/duration'

import type { KafkaContainerStatus, KafkaListenerContainer } from './consumer/consumer.js'

export interface KafkaHealthOptions {
  /**
   * How long a consumer may stay disconnected from a broker before the instance reports `disconnected`, with readiness
   * on or off. Default 10 seconds.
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

/** Reports one Kafka instance to the readiness probe: up while its consumers run or rebalance, down otherwise. */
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
