import { type Application, createApplication } from '@caffeinejs/application'
import { $i, ContextStorage, Injectable, Lifetime, type OnDestroy, Profile, type Provider } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import type { Job } from 'bullmq'
import { afterEach, describe, expect, it } from 'vitest'

import { type FakeWorker, fakeBullMQ } from '../../bullmq.testkit.js'
import { job, queue, type QueueRef } from '../../contract.js'
import { JobHandler, QueueProcessor } from '../../decorators/index.js'
import { BullMQ } from '../../feature.js'
import { IJob, JobScope } from '../../job_scope.js'

const refs: WeakRef<object>[] = []
const timers: NodeJS.Timeout[] = []

afterEach(() => {
  refs.length = 0
  for (const timer of timers.splice(0)) {
    clearInterval(timer)
  }
})

// Collects until every ref is gone, or the budget is. Each collection opens a turn of its own: `deref` keeps its target
// alive until the turn it is called in ends.
async function collected(list: readonly WeakRef<object>[]): Promise<boolean> {
  const deadline = performance.now() + 10 * Second
  do {
    await new Promise(resolve => setImmediate(resolve))
    globalThis.gc!()
    if (list.every(ref => ref.deref() === undefined)) {
      return true
    }
  } while (performance.now() < deadline)
  return false
}

async function start(profile: string, served: QueueRef): Promise<{ app: Application; workers: FakeWorker[] }> {
  const bull = fakeBullMQ()
  const app = createApplication({ logger: false, profiles: [profile] }).install(
    BullMQ(b => b.backend(bull.classes).connection({ host: 'redis' }).queue(served)),
  )
  await app.run()

  return { app, workers: bull.workers }
}

describe('the job scope memory', { timeout: 60_000 }, () => {
  it('lets a job and what it built go once the job is over, while a timer it started holds its frame', async () => {
    const Held = queue('held', { work: job() })

    @Injectable()
    @Lifetime(JobScope)
    @Profile('memory-held')
    class HeldUnit {}

    @QueueProcessor(Held, [HeldUnit, IJob()])
    @Lifetime(JobScope)
    @Profile('memory-held')
    class HeldProcessor {
      constructor(
        readonly unit: HeldUnit,
        readonly job: Job,
      ) {}

      @JobHandler(Held.jobs.work)
      work(): void {
        refs.push(new WeakRef(this), new WeakRef(this.unit), new WeakRef(this.job))
        // A timer keeps the frame it was started in, as a client's socket or keep-alive timer would.
        timers.push(setInterval(() => undefined, 60_000))
      }
    }
    void HeldProcessor

    const { app, workers } = await start('memory-held', Held)
    try {
      await workers[0]!.deliver({ id: '1', name: 'work' })

      expect(refs).toHaveLength(3)
      expect(await collected(refs)).toBe(true)
    } finally {
      await app.close()
    }
  })

  it("lets a singleton's provider go of what each job built", async () => {
    const Provided = queue('provided', { work: job() })

    @Injectable()
    @Lifetime(JobScope)
    @Profile('memory-provided')
    class ProvidedUnit {}

    @QueueProcessor(Provided, [$i.provide(ProvidedUnit)])
    @Profile('memory-provided')
    class ProvidedProcessor {
      constructor(readonly unit: Provider<ProvidedUnit>) {}

      @JobHandler(Provided.jobs.work)
      work(): void {
        refs.push(new WeakRef(this.unit.get()))
      }
    }
    void ProvidedProcessor

    const { app, workers } = await start('memory-provided', Provided)
    try {
      await workers[0]!.deliver({ id: '1', name: 'work' })

      expect(refs).toHaveLength(1)
      expect(await collected(refs)).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('lets what a job built go when its destroy hook fails, while a timer holds its frame', async () => {
    const Broken = queue('broken', { work: job() })

    @Injectable()
    @Lifetime(JobScope)
    @Profile('memory-broken')
    class BrokenUnit implements OnDestroy {
      static attempts = 0

      onDestroy(): void {
        BrokenUnit.attempts++
        throw new Error('cannot destroy')
      }
    }

    @QueueProcessor(Broken, [BrokenUnit])
    @Lifetime(JobScope)
    @Profile('memory-broken')
    class BrokenProcessor {
      constructor(readonly unit: BrokenUnit) {}

      @JobHandler(Broken.jobs.work)
      work(): void {
        refs.push(new WeakRef(this.unit))
        timers.push(setInterval(() => undefined, 60_000))
      }
    }
    void BrokenProcessor

    const { app, workers } = await start('memory-broken', Broken)
    try {
      await workers[0]!.deliver({ id: '1', name: 'work' })

      expect(refs).toHaveLength(1)
      expect(BrokenUnit.attempts).toBe(1)
      expect(await collected(refs)).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('keeps nothing of a thousand jobs', async () => {
    const Many = queue('many', { work: job() })

    @Injectable()
    @Lifetime(JobScope)
    @Profile('memory-many')
    class ManyUnit implements OnDestroy {
      static created = 0
      static destroyed = 0

      constructor() {
        ManyUnit.created++
      }

      onDestroy(): void {
        ManyUnit.destroyed++
      }
    }

    let frames!: ContextStorage

    @QueueProcessor(Many, [ManyUnit, IJob()])
    @Lifetime(JobScope)
    @Profile('memory-many')
    class ManyProcessor {
      constructor(
        readonly unit: ManyUnit,
        readonly job: Job,
      ) {}

      @JobHandler(Many.jobs.work)
      async work(): Promise<void> {
        // Everything a job has: what it built, the job, and the frame it ran in.
        refs.push(new WeakRef(this.unit), new WeakRef(this), new WeakRef(this.job), new WeakRef(frames.getStore()!))
        await Promise.resolve()
      }
    }
    void ManyProcessor

    const { app, workers } = await start('memory-many', Many)
    frames = app.container.get(ContextStorage)
    try {
      for (let round = 0; round < 20; round++) {
        await Promise.all(
          Array.from({ length: 50 }, (_, i) => workers[0]!.deliver({ id: `${round}-${i}`, name: 'work' })),
        )
      }

      expect(ManyUnit.created).toBe(1000)
      expect(ManyUnit.destroyed).toBe(1000)
      expect(refs).toHaveLength(4000)
      expect(await collected(refs)).toBe(true)
    } finally {
      await app.close()
    }
  })
})
