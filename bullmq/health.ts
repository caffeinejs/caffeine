import { down, HealthIndicator, type HealthReport, up } from '@caffeinejs/application/health'

import type { BullMQRuntime } from './internal/index.js'

/**
 * Reports to the readiness probe whether the workers of one instance run and reach their store. A paused worker is
 * up, and so is an instance that started none.
 */
export class BullMQHealthIndicator extends HealthIndicator {
  readonly #runtime: Pick<BullMQRuntime, 'startedWorkers'>
  readonly #name: string

  constructor(runtime: Pick<BullMQRuntime, 'startedWorkers'>, name: string) {
    super()
    this.#runtime = runtime
    this.#name = name
  }

  get name(): string {
    return this.#name
  }

  async check(): Promise<HealthReport> {
    const workers = this.#runtime.startedWorkers()

    const stopped = workers.filter(worker => !worker.isRunning() && !worker.isPaused()).map(({ name }) => name)
    if (stopped.length > 0) {
      return down(`the worker of ${stopped.join(', ')} stopped`, { stopped })
    }

    // Any read that reaches the store would do. This one is cheap, and every backend has it. One that fails is the
    // verdict: the health registry reports an indicator that rejects as down.
    await Promise.all(workers.map(worker => worker.getBackend().hasQueueMetaField('paused')))

    return up({ workers: workers.length })
  }
}
