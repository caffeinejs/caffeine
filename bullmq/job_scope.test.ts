import { AsyncLocalStorage } from 'node:async_hooks'

import {
  $i,
  bindContextStorageFactory,
  CaffeineIoC,
  contextKey,
  ContextStorage,
  ErrNoContextStorage,
  ErrOutOfScope,
  ErrScopeMismatch,
  ExecutionContext,
  type Provider,
  Scopes,
  token,
} from '@caffeinejs/di'
import type { Job } from 'bullmq'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { deferred } from './bullmq.testkit.js'
import { IJob, JobScope, kJobScope } from './job_scope.js'
import { RecordingLogger } from './log.testkit.js'

const stub = (id = '1') => ({ id, name: 'work', data: {} }) as Job

class Unit {
  readonly tag = 'unit'
}

class Other {
  readonly tag = 'other'
}

async function setup(bind: (container: CaffeineIoC) => void = () => undefined): Promise<{
  container: CaffeineIoC
  log: RecordingLogger
  run: <T>(job: Job, work: () => Promise<T>) => Promise<T>
}> {
  const container = new CaffeineIoC({ decorators: false })
  const log = new RecordingLogger()
  bind(container)
  await container.init()

  return { container, log, run: (job, work) => container.get(kJobScope).run(job, log, work) }
}

describe('JobScope', () => {
  it('gives everything one job resolves the same instance, and the next job a new one', async () => {
    const { container, run } = await setup(c => c.bind(Unit, t => t.toSelf().lifetime(JobScope)))

    const first = await run(stub(), async () => [container.get(Unit), container.get(Unit)] as const)
    const second = await run(stub(), async () => container.get(Unit))

    expect(first[0]).toBeInstanceOf(Unit)
    expect(first[1]).toBe(first[0])
    expect(second).toBeInstanceOf(Unit)
    expect(second).not.toBe(first[0])
  })

  it('hands out the job being run', async () => {
    const { container, run } = await setup()
    const job = stub()

    const seen = await run(job, async () => container.get(IJob()))

    expect(seen).toBe(job)
  })

  it('refuses a job-scoped key outside a job', async () => {
    const { container } = await setup(c => c.bind(Unit, t => t.toSelf().lifetime(JobScope)))

    expect(() => container.get(Unit)).toThrow(ErrOutOfScope)
    expect(() => container.get(IJob())).toThrow(ErrOutOfScope)
  })

  it('refuses a job-scoped key to work its job left running', async () => {
    const { container, run } = await setup(c => c.bind(Unit, t => t.toSelf().lifetime(JobScope)))
    const gate = deferred()
    let later: Promise<Unit> | undefined

    await run(stub(), async () => {
      later = gate.promise.then(() => container.get(Unit))
    })
    gate.resolve()

    await expect(later).rejects.toBeInstanceOf(ErrOutOfScope)
  })

  it('destroys what the job built, last built first and one at a time, once the work has settled', async () => {
    const order: string[] = []
    const destroying = deferred()
    const held = deferred()
    const { container, run } = await setup(c => {
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(() => {
            order.push('first')
          }),
      )
      c.bind(Other, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(async () => {
            order.push('second starts')
            destroying.resolve()
            await held.promise
            order.push('second ends')
          }),
      )
    })
    let during: string[] | undefined

    const result = run(stub(), async () => {
      container.get(Unit)
      container.get(Other)
      during = [...order]
    })
    try {
      await destroying.promise
      // One full turn: a hook started beside the held one would have run by now.
      await new Promise(resolve => setImmediate(resolve))

      expect(during).toEqual([])
      expect(order).toEqual(['second starts'])
    } finally {
      held.resolve()
    }
    await result

    expect(order).toEqual(['second starts', 'second ends', 'first'])
  })

  it('destroys what the job built when the work throws, and keeps the error', async () => {
    const destroyed: object[] = []
    const { container, run } = await setup(c =>
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(unit => {
            destroyed.push(unit)
          }),
      ),
    )
    const error = new Error('work')

    await expect(
      run(stub(), async () => {
        container.get(Unit)
        throw error
      }),
    ).rejects.toBe(error)

    expect(destroyed).toHaveLength(1)
  })

  it('logs a failing destroy hook without changing the result', async () => {
    const err = new Error('cleanup')
    const ran: string[] = []
    const { container, log, run } = await setup(c => {
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(() => {
            ran.push('first')
          }),
      )
      c.bind(Other, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(() => {
            throw err
          }),
      )
    })

    const result = await run(stub(), async () => {
      container.get(Unit)
      container.get(Other)
      return 'result'
    })

    expect(result).toBe('result')
    expect(ran).toEqual(['first'])
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(err)
  })

  it('starts each job from an empty frame', async () => {
    const { container, run } = await setup()
    const storage = container.get(ContextStorage)
    const key = contextKey<string>('outer')

    const seen = await storage.run(ExecutionContext.ROOT.with(key, 'outer'), () =>
      run(stub(), async () => storage.getStore()?.get(key)),
    )

    expect(seen).toBe(undefined)
  })

  it('refuses a singleton that injects a job-scoped component', async () => {
    class Single {
      constructor(readonly unit: Unit) {}
    }

    await expect(
      setup(c => {
        c.bind(Unit, t => t.toSelf().lifetime(JobScope))
        c.bind(Single, t => t.toClass(Single, [Unit]).lifetime(Scopes.SINGLETON))
      }),
    ).rejects.toBeInstanceOf(ErrScopeMismatch)
  })

  it('lets a singleton take a job-scoped component through a provider', async () => {
    class Single {
      constructor(readonly unit: Provider<Unit>) {}
    }
    const { container, run } = await setup(c => {
      c.bind(Unit, t => t.toSelf().lifetime(JobScope))
      c.bind(Single, t => t.toClass(Single, [$i.provide(Unit)]).lifetime(Scopes.SINGLETON))
    })
    const single = container.get(Single)

    const first = await run(stub(), async () => [single.unit.get(), single.unit.get()] as const)
    const second = await run(stub(), async () => single.unit.get())

    expect(first[0]).toBeInstanceOf(Unit)
    expect(first[1]).toBe(first[0])
    expect(second).toBeInstanceOf(Unit)
    expect(second).not.toBe(first[0])
  })

  it('keeps the jobs of two containers on one storage apart', async () => {
    const storage = new AsyncLocalStorage<ExecutionContext>()
    const first = await setup(c => c.bindContextStorage(storage))
    const second = await setup(c => c.bindContextStorage(storage))
    const job = stub()

    await first.run(job, async () => {
      expect(first.container.get(IJob())).toBe(job)
      expect(() => second.container.get(IJob())).toThrow(ErrOutOfScope)
    })
  })

  describe('without a context storage', () => {
    beforeEach(() => {
      bindContextStorageFactory(() => undefined as never)
    })

    afterEach(() => {
      bindContextStorageFactory(() => new AsyncLocalStorage<ExecutionContext>())
    })

    it('runs the work with no scope when the container has no context storage', async () => {
      const { run } = await setup()

      await expect(run(stub(), async () => 'work')).resolves.toBe('work')
    })

    it('fails start-up for a job-scoped binding when the container has no context storage', async () => {
      await expect(setup(c => c.bind(Unit, t => t.toSelf().lifetime(JobScope)))).rejects.toBeInstanceOf(
        ErrNoContextStorage,
      )
    })

    it('fails start-up the same way for a job-scoped class that injects the job', async () => {
      class Audit {
        constructor(readonly job: IJob) {}
      }

      await expect(
        setup(c => c.bind(Audit, t => t.toClass(Audit, [IJob()]).lifetime(JobScope))),
      ).rejects.toBeInstanceOf(ErrNoContextStorage)
    })

    it('refuses the job outside a job when the container has no context storage', async () => {
      const { container } = await setup()

      expect(() => container.get(IJob())).toThrow(ErrOutOfScope)
    })
  })

  it("keeps two jobs that run at once apart, and one job's end leaves the other's instances", async () => {
    const destroyed: object[] = []
    const { container, run } = await setup(c =>
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(unit => {
            destroyed.push(unit)
          }),
      ),
    )
    const a = stub('a')
    const b = stub('b')
    const gates = () => ({ entered: deferred(), held: deferred() })
    const ga = gates()
    const gb = gates()
    const work = (gate: ReturnType<typeof gates>) => async () => {
      const first = container.get(Unit)
      gate.entered.resolve()
      await gate.held.promise

      return { job: container.get(IJob()), first, again: container.get(Unit) }
    }

    const ra = run(a, work(ga))
    const rb = run(b, work(gb))
    await Promise.all([ga.entered.promise, gb.entered.promise])
    gb.held.resolve()
    const outB = await rb

    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]).toBe(outB.first)

    ga.held.resolve()
    const outA = await ra

    expect(outA.job).toBe(a)
    expect(outB.job).toBe(b)
    expect(outA.again).toBe(outA.first)
    expect(outA.first).not.toBe(outB.first)
    expect(destroyed).toHaveLength(2)
    expect(destroyed[1]).toBe(outA.first)
  })

  it('runs a job started inside another job in a scope of its own', async () => {
    const destroyed: object[] = []
    const { container, run } = await setup(c =>
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(unit => {
            destroyed.push(unit)
          }),
      ),
    )
    const outer = stub('outer')
    const innerJob = stub('inner')

    const seen = await run(outer, async () => {
      const before = container.get(IJob())
      const unit = container.get(Unit)
      const inner = await run(innerJob, async () => ({ job: container.get(IJob()), unit: container.get(Unit) }))
      const afterInner = [...destroyed]

      return { before, unit, inner, afterInner, job: container.get(IJob()), again: container.get(Unit) }
    })

    expect(seen.before).toBe(outer)
    expect(seen.job).toBe(outer)
    expect(seen.inner.job).toBe(innerJob)
    expect(seen.inner.unit).not.toBe(seen.unit)
    expect(seen.again).toBe(seen.unit)
    expect(seen.afterInner).toHaveLength(1)
    expect(seen.afterInner[0]).toBe(seen.inner.unit)
  })

  it("leaves the caller's frame as it found it", async () => {
    const { container, run } = await setup()
    const storage = container.get(ContextStorage)
    const key = contextKey<string>('outer')
    const outerFrame = ExecutionContext.ROOT.with(key, 'outer')

    const inside = await storage.run(outerFrame, async () => {
      await run(stub(), async () => undefined)

      return storage.getStore()
    })
    await run(stub(), async () => undefined)

    expect(inside).toBe(outerFrame)
    expect(storage.getStore()).toBe(undefined)
  })

  it("hands the job's result back only once what it built is destroyed", async () => {
    const destroying = deferred()
    const gate = deferred()
    const { container, run } = await setup(c =>
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(async () => {
            destroying.resolve()
            await gate.promise
          }),
      ),
    )
    let settled = false

    const result = run(stub(), async () => {
      container.get(Unit)

      return 'done'
    }).finally(() => {
      settled = true
    })
    try {
      await destroying.promise
      // One full turn: without it, a result that did not wait for the hook would not have settled yet either.
      await new Promise(resolve => setImmediate(resolve))

      expect(settled).toBe(false)
    } finally {
      gate.resolve()
    }

    await expect(result).resolves.toBe('done')
  })

  it("keeps the work's error when a destroy hook fails too, and still runs the other hooks", async () => {
    const err = new Error('cleanup')
    const error = new Error('work')
    const ran: string[] = []
    const { container, log, run } = await setup(c => {
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(() => {
            ran.push('first')
          }),
      )
      c.bind(Other, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(() => {
            throw err
          }),
      )
    })

    await expect(
      run(stub(), async () => {
        container.get(Unit)
        container.get(Other)
        throw error
      }),
    ).rejects.toBe(error)

    expect(ran).toEqual(['first'])
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(err)
  })

  it('leaves what a running job built alone when its key is reset from outside the job', async () => {
    const destroyed: object[] = []
    const { container, run } = await setup(c =>
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(unit => {
            destroyed.push(unit)
          }),
      ),
    )
    const entered = deferred()
    const held = deferred()

    const running = run(stub(), async () => {
      const first = container.get(Unit)
      entered.resolve()
      await held.promise

      return { first, again: container.get(Unit) }
    })
    await entered.promise
    await container.resetInstance(Unit)
    const during = [...destroyed]
    held.resolve()
    const out = await running

    expect(during).toEqual([])
    expect(out.again).toBe(out.first)
    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]).toBe(out.first)
  })

  it('leaves what a job built to the job when its key is reset inside it', async () => {
    const destroyed: object[] = []
    const { container, run } = await setup(c =>
      c.bind(Unit, t =>
        t
          .toSelf()
          .lifetime(JobScope)
          .preDestroy(unit => {
            destroyed.push(unit)
          }),
      ),
    )

    const out = await run(stub(), async () => {
      const first = container.get(Unit)
      await container.resetInstance(Unit)

      return { first, again: container.get(Unit), during: [...destroyed] }
    })

    expect(out.during).toEqual([])
    expect(out.again).toBe(out.first)
    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]).toBe(out.first)
  })

  it('builds a key whose factory returns nothing once per job', async () => {
    const kMaybe = token<string | undefined>(Symbol('maybe'))
    let calls = 0
    let cleanups = 0
    const { container, run } = await setup(c =>
      c.bind(kMaybe, t =>
        t
          .toFunction(() => {
            calls++

            return undefined
          }, [])
          .lifetime(JobScope)
          .preDestroy(() => {
            cleanups++
          }),
      ),
    )

    await run(stub(), async () => {
      container.get(kMaybe)
      container.get(kMaybe)
    })

    expect(calls).toBe(1)
    expect(cleanups).toBe(1)
  })

  it('destroys one object once when two keys hold it, and each of two equal primitives', async () => {
    interface Tag {
      readonly tag: string
    }
    const objectA = token<Tag>(Symbol('objectA'))
    const objectB = token<Tag>(Symbol('objectB'))
    const numberA = token<number>(Symbol('numberA'))
    const numberB = token<number>(Symbol('numberB'))
    const shared: Tag = { tag: 'shared' }
    const names: string[] = []
    const { container, run } = await setup(c => {
      c.bind(objectA, t =>
        t
          .toValue(shared)
          .lifetime(JobScope)
          .preDestroy(() => {
            names.push('objectA')
          }),
      )
      c.bind(objectB, t =>
        t
          .toValue(shared)
          .lifetime(JobScope)
          .preDestroy(() => {
            names.push('objectB')
          }),
      )
      c.bind(numberA, t =>
        t
          .toValue(1)
          .lifetime(JobScope)
          .preDestroy(() => {
            names.push('numberA')
          }),
      )
      c.bind(numberB, t =>
        t
          .toValue(1)
          .lifetime(JobScope)
          .preDestroy(() => {
            names.push('numberB')
          }),
      )
    })

    await run(stub(), async () => {
      container.get(objectA)
      container.get(objectB)
      container.get(numberA)
      container.get(numberB)
    })

    expect(names).toEqual(['numberB', 'numberA', 'objectB'])
  })
})
