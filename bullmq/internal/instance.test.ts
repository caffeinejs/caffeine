import { CaffeineIoC, Scopes } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { OnWorkerEvent } from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { JobScope } from '../job_scope.js'
import { RecordingLogger } from '../log.testkit.js'
import { kProcessor, kQueueEvents } from '../symbols.js'
import { type ClassSource, classSources, withInstance } from './instance.js'

class Consumer {
  constructor(readonly sources: readonly ClassSource[]) {}
}

// A container with the classes `bind` binds with `label`, and a singleton built with their sources.
async function consumerOf(bind: (container: CaffeineIoC) => void, label: symbol = kProcessor): Promise<Consumer> {
  const container = new CaffeineIoC()
  bind(container)
  container.bind(Consumer, t =>
    t.toFunction(() => new Consumer(classSources(container, label)), []).lifetime(Scopes.SINGLETON),
  )
  await container.init()

  return container.get(Consumer)
}

// A processor bound as the builder binds one, so the container's real provider is what is tested.
async function processor(scope: typeof Scopes.SINGLETON, { destroy }: { destroy?: () => void | Promise<void> } = {}) {
  const made: object[] = []
  const destroyed: object[] = []

  class Processor {
    constructor() {
      made.push(this)
    }

    welcome(): void {}

    onDestroy(): void | Promise<void> {
      destroyed.push(this)
      return destroy?.()
    }
  }

  const consumer = await consumerOf(container =>
    container.bind(Processor, t => t.toSelf().lifetime(scope).labels(kProcessor)),
  )

  // A singleton already exists: only what the calls create counts.
  made.length = 0

  return { target: consumer.sources[0]!, made, destroyed }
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

describe('classSources', () => {
  it('names every class that carries the label, in the order they were bound', async () => {
    class First {}
    class Second {}

    const consumer = await consumerOf(container => {
      container.bind(First, t => t.toSelf().lifetime(Scopes.SINGLETON).labels(kProcessor))
      container.bind(Second, t => t.toSelf().lifetime(Scopes.TRANSIENT).labels(kProcessor))
    })

    expect(consumer.sources.map(({ type }) => type)).toEqual([First, Second])
  })

  it('is empty when no class carries the label', async () => {
    const consumer = await consumerOf(() => undefined)

    expect(consumer.sources).toEqual([])
  })

  it.each([
    ['request-scoped class: a job has no HTTP request', Scopes.REQUEST],
    ['refreshable class: a refresh would destroy it under a running job', Scopes.REFRESH],
  ])('refuses a %s', async (_why, scope) => {
    class Processor {}

    await expect(
      consumerOf(container => container.bind(Processor, t => t.toSelf().lifetime(scope).labels(kProcessor))),
    ).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('takes a job-scoped processor and leaves its instance to the scope', async () => {
    class Processor {}

    // With a destroy hook: the scope runs it when the job ends, so the source must not offer it too.
    const consumer = await consumerOf(container =>
      container.bind(Processor, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .labels(kProcessor)
          .preDestroy(() => undefined),
      ),
    )

    expect(consumer.sources).toHaveLength(1)
    expect(consumer.sources[0]!.type).toBe(Processor)
    expect(consumer.sources[0]!.destroy).toBe(undefined)
  })

  it('refuses a job-scoped queue events class', async () => {
    class Handler {}

    await expect(
      consumerOf(
        container => container.bind(Handler, t => t.toSelf().lifetime(JobScope).labels(kQueueEvents)),
        kQueueEvents,
      ),
    ).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('refuses a job-scoped processor that listens to worker events', async () => {
    class Processor {
      @OnWorkerEvent('completed')
      completed(): void {}
    }

    await expect(
      consumerOf(container => container.bind(Processor, t => t.toSelf().lifetime(JobScope).labels(kProcessor))),
    ).rejects.toBeInstanceOf(ErrBullMQConfiguration)

    const consumer = await consumerOf(container =>
      container.bind(Processor, t => t.toSelf().lifetime(Scopes.SINGLETON).labels(kProcessor)),
    )
    expect(consumer.sources.map(({ type }) => type)).toEqual([Processor])
  })
})
