import { down, HealthIndicator, type HealthReport, up } from '@caffeinejs/application/health'

import type { BullMQRuntime, InstanceSettings } from './internal/index.js'

type Opened = Pick<BullMQRuntime, 'startedWorkers' | 'queues' | 'flowProducers' | 'queueEventsProducers'>

/**
 * Reports to the readiness probe whether the workers of one instance run, and whether its workers, queues, flow
 * producer and queue events producers reach their store. A paused worker is up. A queue, flow producer or queue events
 * producer nobody injected yet is not checked, so an instance that opened nothing is up. Queue events are never
 * checked: a blocking read holds their connection.
 */
export class BullMQHealthIndicator extends HealthIndicator {
  readonly #runtime: Opened
  readonly #settings: Pick<InstanceSettings, 'label'>
  readonly #flowProducer: boolean

  constructor(runtime: Opened, settings: Pick<InstanceSettings, 'label'>, { flowProducer }: { flowProducer: boolean }) {
    super()
    this.#runtime = runtime
    this.#settings = settings
    this.#flowProducer = flowProducer
  }

  get name(): string {
    return this.#settings.label
  }

  async check(): Promise<HealthReport> {
    const workers = this.#runtime.startedWorkers()
    const queues = this.#runtime.queues()
    const flowProducers = this.#flowProducer ? this.#runtime.flowProducers() : []
    const producers = this.#runtime.queueEventsProducers()

    const stopped = workers.filter(worker => !worker.isRunning() && !worker.isPaused()).map(({ name }) => name)
    if (stopped.length > 0) {
      return down(`the worker of ${stopped.join(', ')} stopped`, { stopped })
    }

    // Any read that reaches the store would do. This one is cheap, and every backend has it. One that fails is the
    // verdict: the health registry reports an indicator that rejects as down.
    await Promise.all(
      [...workers, ...queues, ...flowProducers, ...producers].map(opened =>
        opened.getBackend().hasQueueMetaField('paused'),
      ),
    )

    return up({
      workers: workers.length,
      queues: queues.length,
      flowProducers: flowProducers.length,
      queueEventsProducers: producers.length,
    })
  }
}
