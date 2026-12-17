import { afterEach, describe, expect, it } from 'vitest'

import { CaffeineIoC } from '../container.js'
import { Configuration } from '../decorators/configuration.js'
import { Inject } from '../decorators/inject.js'
import { Injectable } from '../decorators/injectable.js'
import { Label } from '../decorators/label.js'
import { Order } from '../decorators/order.js'
import { Provides } from '../decorators/provides.js'
import { ErrCircularDependency, ErrMissingInjectionKey, ErrScopeMismatch } from '../errors.js'
import { $i, defineInjection } from '../injection.js'
import { bindResolver, BuiltInResolvers, hasResolver, unbindResolver } from '../injection_resolver.js'
import { token } from '../key.js'
import { mod } from '../module.js'
import type { Provider } from '../provider.js'
import { Scopes } from '../scope.js'

abstract class Job {
  constructor(readonly id: string) {}
}

const job = (id: string) => ({ id })

describe('$i.labeled()', function () {
  const kTestResolver = Symbol('labeled-resolver')
  const kJob = Symbol('labeled-job')

  class Runner {
    constructor(readonly jobs: Job[]) {}
  }

  afterEach(function () {
    if (hasResolver(kTestResolver)) {
      unbindResolver(kTestResolver)
    }
  })

  function container(): CaffeineIoC {
    return new CaffeineIoC({ decorators: false })
  }

  function bindJob(di: CaffeineIoC, id: string): void {
    di.bind(token<Job>(`labeled-${id}`), t => t.toValue(job(id)).labels(kJob))
  }

  describe('given members registered in every way', function () {
    const kAny = Symbol('labeled-any')

    @Label(kAny)
    @Injectable()
    class Decorated extends Job {
      constructor() {
        super('decorated')
      }
    }

    class Provided extends Job {}

    @Configuration()
    class Jobs {
      @Label(kAny)
      @Provides(Provided)
      provided(): Provided {
        return new Provided('provided')
      }
    }

    @Injectable([$i.labeled<Job>(kAny)])
    class DecoratedRunner {
      constructor(readonly jobs: Job[]) {}
    }

    it('injects all of them, in registration order', async function () {
      const di = new CaffeineIoC()
      di.addModules(
        mod('labeled-module', ops => {
          ops.bind(token<Job>('labeled-module-job'), t => t.toValue(job('module')).labels(kAny))
        }),
      )
      di.bind(token<Job>('labeled-hand-job'), t => t.toValue(job('hand')).labels(kAny))
      await di.init()

      expect(di.has(Decorated)).toBe(true)
      expect(di.has(Jobs)).toBe(true)
      expect(di.get(DecoratedRunner).jobs.map(j => j.id)).toEqual(['decorated', 'provided', 'hand', 'module'])
    })
  })

  describe('given members with an order', function () {
    const kOrdered = Symbol('labeled-ordered')

    class Last extends Job {}
    class First extends Job {}

    @Configuration()
    class OrderedJobs {
      @Order(2)
      @Label(kOrdered)
      @Provides(Last)
      last(): Last {
        return new Last('last')
      }

      @Order(1)
      @Label(kOrdered)
      @Provides(First)
      first(): First {
        return new First('first')
      }
    }

    it('sorts them, with the ones without an order at the end', async function () {
      const di = new CaffeineIoC()
      di.bind(token<Job>('labeled-unordered'), t => t.toValue(job('unordered')).labels(kOrdered))
      di.bind(token<Job>('labeled-zero'), t => t.toValue(job('zero')).labels(kOrdered).order(0))
      di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kOrdered)]))
      await di.init()

      expect(di.has(OrderedJobs)).toBe(true)
      expect(di.get(Runner).jobs.map(j => j.id)).toEqual(['zero', 'first', 'last', 'unordered'])
    })
  })

  it('injects an empty array when nothing carries the label', async function () {
    const di = container()
    di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]))
    await di.init()

    expect(di.get(Runner).jobs).toEqual([])
  })

  it('leaves the consumer out of what it receives', async function () {
    const di = container()
    bindJob(di, 'other')
    di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]).labels(kJob))
    await di.init()

    expect(di.get(Runner).jobs).toEqual([job('other')])
  })

  it('injects every member, whichever is primary', async function () {
    const di = container()
    bindJob(di, 'a')
    di.bind(token<Job>('labeled-primary'), t => t.toValue(job('primary')).labels(kJob).primary())
    di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]))
    await di.init()

    expect(di.get(Runner).jobs.map(j => j.id)).toEqual(['a', 'primary'])
  })

  it('leaves out a member its profile or condition drops', async function () {
    const di = container()
    bindJob(di, 'kept')
    di.bind(token<Job>('labeled-profiled'), t => t.toValue(job('profiled')).labels(kJob).profiles('other'))
    di.bind(token<Job>('labeled-dropped'), t =>
      t
        .toValue(job('dropped'))
        .labels(kJob)
        .conditional(c => c.present(token<Job>('labeled-nothing'))),
    )
    di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]))
    await di.init()

    expect(di.get(Runner).jobs).toEqual([job('kept')])
  })

  it('works as a property, inside an object, a provider and an optional', async function () {
    class Everywhere {
      @Inject($i.labeled<Job>(kJob))
      property!: Job[]

      constructor(
        readonly object: { jobs: Job[] },
        readonly provider: Provider<Job[]>,
        readonly optional: Job[] | undefined,
      ) {}
    }

    const di = container()
    bindJob(di, 'a')
    di.bind(Everywhere, t =>
      t
        .toSelf([
          $i.object({ jobs: $i.labeled<Job>(kJob) }),
          $i.provide($i.labeled<Job>(kJob)),
          $i.optional($i.labeled<Job>(kJob)),
        ])
        .injectProperty('property', $i.labeled<Job>(kJob)),
    )
    await di.init()

    const { property, object, provider, optional } = di.get(Everywhere)
    expect(property).toEqual([job('a')])
    expect(object.jobs).toEqual([job('a')])
    expect(provider.get()).toEqual([job('a')])
    expect(optional).toEqual([job('a')])
  })

  it('has an async member built before the consumer, whichever is registered first', async function () {
    const di = container()
    di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]))
    di.bind(token<Job>('labeled-async'), t => t.toAsyncFactory(async () => job('async')).labels(kJob))
    await di.init()

    expect(di.get(Runner).jobs).toEqual([job('async')])
  })

  it('has an async consumer wait for an async member registered after it', async function () {
    const kRunner = token<Runner>('labeled-async-runner')
    const di = container()
    di.bind(kRunner, t => t.toAsyncFactory(async (jobs: Job[]) => new Runner(jobs), [$i.labeled<Job>(kJob)]))
    di.bind(token<Job>('labeled-async'), t => t.toAsyncFactory(async () => job('async')).labels(kJob))
    await di.init()

    expect(di.get(kRunner).jobs).toEqual([job('async')])
  })

  it('resolves through resolver() and build()', async function () {
    const di = container()
    bindJob(di, 'a')
    await di.init()

    expect(di.resolver($i.labeled<Job>(kJob))()).toEqual([job('a')])
    expect(di.build(Runner, [$i.labeled<Job>(kJob)]).jobs).toEqual([job('a')])
  })

  it('leaves a registered component out of the collection of another instance built of it', async function () {
    class ObjectRunner {
      constructor(
        readonly jobs: Job[],
        readonly object: { jobs: Job[] },
      ) {}
    }
    const injections = [$i.labeled<Job>(kJob), $i.object({ jobs: $i.labeled<Job>(kJob) })] as const
    const di = container()
    bindJob(di, 'a')
    di.bind(ObjectRunner, t => t.toSelf([...injections]).labels(kJob))
    await di.init()

    const built = di.build(ObjectRunner, [...injections])
    expect(built.jobs).toEqual([job('a')])
    expect(built.object.jobs).toEqual([job('a')])
  })

  it('refuses a label that is not defined', function () {
    expect(() => $i.labeled(undefined as never)).toThrow(ErrMissingInjectionKey)
    expect(() => $i.labeled(null as never)).toThrow(ErrMissingInjectionKey)
  })

  describe('the checks of compile()', function () {
    class Short extends Job {
      constructor() {
        super('short')
      }
    }

    it('names the member a singleton would keep past its scope', async function () {
      const di = container()
      bindJob(di, 'a')
      di.bind(Short, t => t.toSelf().labels(kJob).lifetime(Scopes.TRANSIENT))
      di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]))

      const error = await di.init().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrScopeMismatch)
      expect((error as Error).message).toContain(`"${Short.name}"`)
    })

    it('finds the scope of a member inside an object', async function () {
      const di = container()
      di.bind(Short, t => t.toSelf().labels(kJob).lifetime(Scopes.TRANSIENT))
      class ObjectRunner {
        constructor(readonly object: { jobs: Job[] }) {}
      }
      di.bind(ObjectRunner, t => t.toSelf([$i.object({ jobs: $i.labeled<Job>(kJob) })]))

      await expect(di.init()).rejects.toThrow(ErrScopeMismatch)
    })

    it('lets a provider hold a member of a shorter scope, built on each get()', async function () {
      class ProviderRunner {
        constructor(readonly jobs: Provider<Job[]>) {}
      }
      const di = container()
      di.bind(Short, t => t.toSelf().labels(kJob).lifetime(Scopes.TRANSIENT))
      di.bind(ProviderRunner, t => t.toSelf([$i.provide($i.labeled<Job>(kJob))]))
      await di.init()

      const { jobs } = di.get(ProviderRunner)
      expect(jobs.get()[0]).toBeInstanceOf(Short)
      expect(jobs.get()[0]).not.toBe(jobs.get()[0])
    })

    class NeedsRunner extends Job {
      constructor(readonly runner: unknown) {
        super('needs-runner')
      }
    }

    it('reports a member that needs its consumer', async function () {
      const di = container()
      bindJob(di, 'a')
      di.bind(NeedsRunner, t => t.toSelf([Runner]).labels(kJob))
      di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]))

      await expect(di.compile()).rejects.toThrow(ErrCircularDependency)
    })

    it('lets a provider break that cycle', async function () {
      class ProviderRunner {
        constructor(readonly jobs: Provider<Job[]>) {}
      }
      const di = container()
      di.bind(NeedsRunner, t => t.toSelf([ProviderRunner]).labels(kJob))
      di.bind(ProviderRunner, t => t.toSelf([$i.provide($i.labeled<Job>(kJob))]))
      await di.init()

      expect(di.get(ProviderRunner).jobs.get()).toEqual([di.get(NeedsRunner)])
    })

    it('finds the scope of a member in the graph of its consumer', async function () {
      const di = container()
      class Unrelated {}
      di.bind(Short, t => t.toSelf().labels(kJob).lifetime(Scopes.SINGLETON))
      di.bind(Runner, t => t.toSelf([$i.labeled<Job>(kJob)]).lifetime(Scopes.TRANSIENT))
      di.bind(Unrelated, t => t.toSelf().lifetime(Scopes.TRANSIENT))
      await di.init()

      expect(di.hasScopeInGraph(Runner, Scopes.SINGLETON)).toBe(true)
      expect(di.hasScopeInGraph(Unrelated, Scopes.SINGLETON)).toBe(false)
    })
  })

  describe('a custom resolver over a label', function () {
    const custom = () => defineInjection<any>({ label: kJob, resolvers: [{ name: kTestResolver }] })

    it('hands on an array of the members it keeps, when it is not terminal', async function () {
      bindResolver(kTestResolver, (ctx, next) =>
        next({ ...ctx, bindings: ctx.bindings.filter(binding => binding.order === 1) }),
      )
      const di = container()
      bindJob(di, 'a')
      di.bind(token<Job>('labeled-kept'), t => t.toValue(job('kept')).labels(kJob).order(1))
      di.bind(Runner, t => t.toSelf([custom()]))
      await di.init()

      expect(di.get(Runner).jobs).toEqual([job('kept')])
    })

    it('receives every member but the consumer, when it is terminal', async function () {
      bindResolver(kTestResolver, ctx => () => ctx.bindings.map(binding => binding.labels.length), { terminal: true })
      const di = container()
      bindJob(di, 'a')
      di.bind(token<Job>('labeled-primary'), t => t.toValue(job('primary')).labels(kJob).primary())
      di.bind(Runner, t => t.toSelf([custom()]).labels(kJob))
      await di.init()

      expect(di.get(Runner).jobs).toEqual([1, 1])
    })

    it('still has a cycle through any member reported, whichever is primary', async function () {
      class NeedsRunner {
        constructor(readonly runner: Runner) {}
      }
      bindResolver(kTestResolver, (ctx, next) => next(ctx))
      const di = container()
      di.bind(token<Job>('labeled-primary'), t => t.toValue(job('primary')).labels(kJob).primary())
      di.bind(NeedsRunner, t => t.toSelf([Runner]).labels(kJob))
      di.bind(Runner, t => t.toSelf([custom()]))

      await expect(di.compile()).rejects.toThrow(ErrCircularDependency)
    })

    it('reads the key when a descriptor has both', async function () {
      const kKey = token<string>('labeled-key-wins')
      const di = container()
      bindJob(di, 'a')
      di.bind(kKey, t => t.toValue('by-key'))
      di.bind(Runner, t =>
        t.toSelf([defineInjection({ key: kKey, label: kJob, resolvers: [{ name: BuiltInResolvers.MANY }] })]),
      )
      await di.init()

      expect(di.get(Runner).jobs).toEqual(['by-key'])
    })
  })
})
