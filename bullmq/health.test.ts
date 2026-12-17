import { createApplication } from '@caffeinejs/application'
import { HealthIndicator, HealthRegistry } from '@caffeinejs/application/health'
import { newNoopLogger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { FakeWorker, fakeBullMQ } from './bullmq.testkit.js'
import { job, queue } from './contract.js'
import { BullMQ } from './feature.js'
import { BullMQHealthIndicator } from './health.js'

const Emails = queue('emails', { welcome: job() })

function worker({ running = true, paused = false } = {}): FakeWorker {
  const fake = new FakeWorker('emails', async () => undefined, {})
  fake.paused = paused
  if (running) {
    void fake.run()
  }

  return fake
}

/** What the readiness probe makes of an instance with these workers. */
async function readiness(...workers: FakeWorker[]) {
  const indicator = new BullMQHealthIndicator({ startedWorkers: () => workers as never }, { label: 'bullmq' })
  const registry = new HealthRegistry(
    { get: () => [indicator] },
    { indicatorTimeout: 10 * Second, probeDeadline: 10 * Second, cacheTTL: 0 },
    newNoopLogger(),
  )
  const { outcomes } = await registry.evaluate('readiness')

  return outcomes.map(({ name, status, data }) => ({ name, status, data }))
}

describe('BullMQHealthIndicator', () => {
  it('is up while every worker runs and reaches its store', async () => {
    await expect(readiness(worker(), worker())).resolves.toEqual([
      { name: 'bullmq', status: 'up', data: { workers: 2 } },
    ])
  })

  it('is up where no worker was started, such as an API that only adds jobs', async () => {
    await expect(readiness()).resolves.toEqual([{ name: 'bullmq', status: 'up', data: { workers: 0 } }])
  })

  it('is up for a paused worker: somebody paused it', async () => {
    await expect(readiness(worker({ running: false, paused: true }))).resolves.toMatchObject([{ status: 'up' }])
  })

  it('is down and names the queue whose worker stopped', async () => {
    await expect(readiness(worker(), worker({ running: false }))).resolves.toEqual([
      { name: 'bullmq', status: 'down', data: { stopped: ['emails'] } },
    ])
  })

  it('is down when a worker cannot reach its store', async () => {
    const unreachable = worker()
    unreachable.backendAnswer = () => Promise.reject(new Error('connection refused'))

    await expect(readiness(worker(), unreachable)).resolves.toMatchObject([{ status: 'down' }])
  })

  it('joins the application only when asked, under the name of its instance', async () => {
    const { classes } = fakeBullMQ()
    const app = createApplication()
      .install(BullMQ(b => b.backend(classes).connection({ host: 'a' }).queue(Emails)))
      .install(BullMQ('reports', b => b.backend(classes).connection({ host: 'b' }).health()))
    await app.bootstrap()

    const indicators = app.container.getMany(HealthIndicator)

    expect(indicators.map(({ name }) => name)).toEqual(['bullmq:reports'])
    await app.close()
  })
})
