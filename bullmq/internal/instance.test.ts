import { CaffeineIoC, Lifetime, Scopes } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { job, queue } from '../contract.js'
import { JobHandler, QueueProcessor } from '../decorators/index.js'
import { RecordingLogger } from '../log.testkit.js'
import { withInstance } from './instance.js'
import { planWorkers } from './plan.js'

// A processor of a queue of its own, as the planner hands it over, so the container's real provider is what is tested.
async function processor(scope: typeof Scopes.SINGLETON, { destroy }: { destroy?: () => void | Promise<void> } = {}) {
  const Emails = queue('emails', { welcome: job() })
  const made: object[] = []
  const destroyed: object[] = []

  @QueueProcessor(Emails)
  @Lifetime(scope)
  class Processor {
    constructor() {
      made.push(this)
    }

    @JobHandler(Emails.jobs.welcome)
    welcome(): void {}

    onDestroy(): void | Promise<void> {
      destroyed.push(this)
      return destroy?.()
    }
  }
  void Processor

  const container = new CaffeineIoC()
  await container.init()
  const { work } = planWorkers(container, new Set([Emails]), [], {}).get(Emails)!
  if (work.kind !== 'class') {
    throw new Error(`planned as ${work.kind}`)
  }

  // A singleton already exists: only what the calls create counts.
  made.length = 0

  return { target: work.target, made, destroyed }
}

describe('withInstance', () => {
  it('gives each call a transient instance of its own and destroys it once, after the call', async () => {
    const { target, made, destroyed } = await processor(Scopes.TRANSIENT)
    const log = new RecordingLogger()

    const during: number[] = []
    const first = await withInstance(target, log, instance => {
      during.push(destroyed.length)
      return instance
    })
    const second = await withInstance(target, log, async instance => {
      during.push(destroyed.length)
      return instance
    })

    expect(first).not.toBe(second)
    expect(made).toEqual([first, second])
    expect(destroyed).toEqual([first, second])
    expect(during).toEqual([0, 1])
  })

  it('destroys a transient instance whose call threw, and keeps the error', async () => {
    const { target, destroyed } = await processor(Scopes.TRANSIENT)
    const failure = new Error('handler')

    await expect(withInstance(target, new RecordingLogger(), () => Promise.reject(failure))).rejects.toBe(failure)
    expect(destroyed).toHaveLength(1)
  })

  it('logs a failing destroy without changing a result or a thrown error', async () => {
    const cleanup = new Error('cleanup')
    const { target } = await processor(Scopes.TRANSIENT, { destroy: () => Promise.reject(cleanup) })
    const log = new RecordingLogger()
    const failure = new Error('handler')

    await expect(withInstance(target, log, () => 'result')).resolves.toBe('result')
    await expect(withInstance(target, log, () => Promise.reject(failure))).rejects.toBe(failure)

    const errors = log.at('error')
    expect(errors).toHaveLength(2)
    expect(errors[0]!.fields.err).toBe(cleanup)
    expect(errors[1]!.fields.err).toBe(cleanup)
  })

  it('leaves a singleton to the container', async () => {
    const { target, made, destroyed } = await processor(Scopes.SINGLETON)

    const first = await withInstance(target, new RecordingLogger(), instance => instance)
    const second = await withInstance(target, new RecordingLogger(), instance => instance)

    expect(first).toBe(second)
    expect(made).toEqual([])
    expect(destroyed).toEqual([])
  })
})
