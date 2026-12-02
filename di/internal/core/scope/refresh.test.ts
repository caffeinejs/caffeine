import { randomUUID } from 'node:crypto'

import { describe, it, expect, vi } from 'vitest'

import { CaffeineIoC } from '../../../container.js'
import { Injectable } from '../../../decorators/injectable.js'
import { Lifetime } from '../../../decorators/lifetime.js'
import { token } from '../../../key.js'
import { kSelfRefresh, SelfRefreshable } from '../../../refresher.js'
import { Scopes } from '../../../scope.js'

describe('Refresh Scope', function () {
  @Injectable()
  @Lifetime(Scopes.REFRESH)
  class Dep {
    readonly id: string = randomUUID()

    fn(): string {
      return 'test'
    }
  }

  @Injectable([Dep])
  @Lifetime(Scopes.REFRESH)
  class Root {
    readonly id: string = randomUUID()

    constructor(readonly dep: Dep) {}

    msg(): string {
      return this.dep.fn() + ' dev'
    }
  }

  @Injectable()
  class Out {
    readonly id: string = randomUUID()

    hi(): string {
      return 'tchau'
    }
  }

  describe('preDestroy on refresh', function () {
    it('should call the actual preDestroy method name, not the literal string "preDestroy"', async function () {
      const spy = vi.fn()

      @Injectable()
      @Lifetime(Scopes.REFRESH)
      class WithCustomDestroy {
        onDestroy() {
          spy()
        }
      }

      const di = new CaffeineIoC()
      await di.init()

      di.get(WithCustomDestroy)

      const scope = di.refresher
      await scope.refresh()

      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  describe('when a refresh-scoped instance implements SelfRefreshable', function () {
    const selfRefreshSpy = vi.fn()

    class WithSelfRefresh implements SelfRefreshable {
      readonly id: string

      constructor() {
        this.id = randomUUID()
      }

      [kSelfRefresh](): void {
        selfRefreshSpy()
      }
    }

    it('calls [kSelfRefresh] instead of recreating the instance', async function () {
      const di = new CaffeineIoC({ decorators: false })
      di.bind(WithSelfRefresh, t => t.toSelf().lifetime(Scopes.REFRESH))
      await di.init()

      const before = di.get(WithSelfRefresh)
      await di.refresher.refresh()
      const after = di.get(WithSelfRefresh)

      expect(selfRefreshSpy).toHaveBeenCalledTimes(1)
      expect(before).toBe(after)
      expect(before.id).toBe(after.id)
    })

    it('still resets instances that do not implement SelfRefreshable', async function () {
      const di = new CaffeineIoC()
      await di.init()

      const root = di.get(Root)
      await di.refresher.refresh()
      const rootAfter = di.get(Root)

      expect(root).not.toBe(rootAfter)
      expect(root.id).not.toBe(rootAfter.id)
    })
  })

  describe('when refreshing by label', function () {
    it('only resets bindings tagged with the given label', async function () {
      const kLabel = Symbol('refresh-label-a')

      class LabeledA {
        readonly id = Math.random()
      }

      class LabeledB {
        readonly id = Math.random()
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(LabeledA, t => t.toSelf().lifetime(Scopes.REFRESH).labels(kLabel))
      di.bind(LabeledB, t => t.toSelf().lifetime(Scopes.REFRESH))
      await di.init()

      const a1 = di.get(LabeledA)
      const b1 = di.get(LabeledB)

      await di.refresher.refresh(kLabel)

      expect(di.get(LabeledA).id).not.toBe(a1.id)
      expect(di.get(LabeledB).id).toBe(b1.id)
    })

    it('leaves all bindings untouched when label matches nothing', async function () {
      const kLabel = Symbol('refresh-label-unused')

      class StableA {
        readonly id = Math.random()
      }

      class StableB {
        readonly id = Math.random()
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(StableA, t => t.toSelf().lifetime(Scopes.REFRESH))
      di.bind(StableB, t => t.toSelf().lifetime(Scopes.REFRESH))
      await di.init()

      const a1 = di.get(StableA)
      const b1 = di.get(StableB)

      await di.refresher.refresh(kLabel)

      expect(di.get(StableA).id).toBe(a1.id)
      expect(di.get(StableB).id).toBe(b1.id)
    })
  })

  describe('when refreshing one binding', function () {
    it('resets that binding alone, leaving another refresh-scoped one as it was', async function () {
      class Target {
        readonly id = Math.random()
      }

      class Sibling {
        readonly id = Math.random()
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(Target, t => t.toSelf().lifetime(Scopes.REFRESH))
      di.bind(Sibling, t => t.toSelf().lifetime(Scopes.REFRESH))
      await di.init()

      const target = di.get(Target)
      const sibling = di.get(Sibling)

      await di.refresher.refresh(di.getBinding(Target)!)

      expect(di.get(Target).id).not.toBe(target.id)
      expect(di.get(Sibling).id).toBe(sibling.id)
    })

    it('refreshes a self-refreshable instance in place', async function () {
      const refreshed = vi.fn()

      class InPlace implements SelfRefreshable {
        [kSelfRefresh](): void {
          refreshed()
        }
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(InPlace, t => t.toSelf().lifetime(Scopes.REFRESH))
      await di.init()

      const before = di.get(InPlace)
      await di.refresher.refresh(di.getBinding(InPlace)!)

      expect(refreshed).toHaveBeenCalledTimes(1)
      expect(di.get(InPlace)).toBe(before)
    })

    it('refuses a binding that is not refresh-scoped, which a refresh would never reach', async function () {
      class Single {
        readonly id = Math.random()
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(Single, t => t.toSelf())
      await di.init()

      await expect(di.refresher.refresh(di.getBinding(Single)!)).rejects.toMatchObject({
        code: 'ERR_NOT_REFRESHABLE',
        message: expect.stringContaining('Cannot refresh "Single": it is not refresh-scoped'),
      })
    })
  })

  describe('when request a scope refresh', function () {
    it('should reset refresh scoped components', async function () {
      const di = new CaffeineIoC()
      await di.init()
      const scope = di.refresher

      const root = di.get(Root)
      const out = di.get(Out)

      expect(scope).toBeDefined()
      expect(root).toEqual(di.get(Root))
      expect(root.id).toEqual(di.get(Root).id)
      expect(root.msg()).toEqual('test dev')
      expect(out).toEqual(di.get(Out))
      expect(out.id).toEqual(di.get(Out).id)
      expect(out.hi()).toEqual('tchau')

      await scope?.refresh()

      const rootAfter = di.get(Root)
      const outAfter = di.get(Out)

      expect(root).not.toEqual(rootAfter)
      expect(root.id).not.toEqual(rootAfter.id)
      expect(root.msg()).toEqual('test dev')
      expect(out).toEqual(outAfter)
      expect(out.id).toEqual(outAfter.id)
      expect(out.hi()).toEqual('tchau')
    })
  })

  // Torn down after what depends on it and rebuilt before it, as in a bulk reset: a client never holds a closed pool.
  describe('when refreshing async bindings', function () {
    class Pool {
      open = true
    }
    class Client {
      constructor(readonly pool: Pool) {}
    }

    function bindPool(di: CaffeineIoC): void {
      di.bind(Pool, t =>
        t
          .toAsyncFactory(async () => new Pool())
          .lifetime(Scopes.REFRESH)
          .preDestroy(pool => {
            pool.open = false
          }),
      )
    }

    it('tears a client down before its pool, and rebuilds it on the new pool', async function () {
      const poolOpenAtClientTeardown: boolean[] = []
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Client, t =>
        t
          .toAsyncFactory(async (pool: Pool) => new Client(pool), [Pool])
          .lifetime(Scopes.REFRESH)
          .preDestroy(client => void poolOpenAtClientTeardown.push(client.pool.open)),
      )
      bindPool(di)
      await di.init()
      const before = di.get(Pool)

      await di.refresher.refresh()

      expect(poolOpenAtClientTeardown).toEqual([true])
      expect(di.get(Pool)).not.toBe(before)
      expect(di.get(Client).pool).toBe(di.get(Pool))
      expect(di.get(Client).pool.open).toBe(true)
    })

    it('refreshes a self-refreshable pool after tearing its client down, and before rebuilding it', async function () {
      const log: string[] = []
      class RefreshablePool implements SelfRefreshable {
        [kSelfRefresh](): void {
          log.push('pool refreshed')
        }
      }
      class PoolClient {
        constructor(readonly pool: RefreshablePool) {}
      }
      const di = new CaffeineIoC({ decorators: false })
      di.bind(PoolClient, t =>
        t
          .toAsyncFactory(
            async (pool: RefreshablePool) => {
              log.push('client built')
              return new PoolClient(pool)
            },
            [RefreshablePool],
          )
          .lifetime(Scopes.REFRESH)
          .preDestroy(() => void log.push('client destroyed')),
      )
      di.bind(RefreshablePool, t => t.toAsyncFactory(async () => new RefreshablePool()).lifetime(Scopes.REFRESH))
      await di.init()
      log.length = 0

      await di.refresher.refresh()

      expect(log).toEqual(['client destroyed', 'pool refreshed', 'client built'])
    })

    // One failing rebuild neither leaves the others undone nor blocks the refreshes queued after it.
    it('refreshes every binding before rethrowing the first failure, and runs the next refresh', async function () {
      const builds = new Map<string, number>()
      // Fails its first rebuild with `failure`, and builds on every other call.
      function bindFlaky(di: CaffeineIoC, cls: new () => object, failure: Error): void {
        di.bind(cls, t =>
          t
            .toAsyncFactory(async () => {
              const n = (builds.get(cls.name) ?? 0) + 1
              builds.set(cls.name, n)
              if (n === 2) {
                throw failure
              }
              return new cls()
            })
            .lifetime(Scopes.REFRESH),
        )
      }
      class Early {}
      class Late {}
      const first = new Error('cannot reconnect early')
      const di = new CaffeineIoC({ decorators: false })
      bindFlaky(di, Early, first)
      bindPool(di)
      bindFlaky(di, Late, new Error('cannot reconnect late'))
      await di.init()
      const pool = di.get(Pool)

      await expect(di.refresher.refresh()).rejects.toBe(first)
      const rebuilt = di.get(Pool)
      await di.refresher.refresh()

      expect(rebuilt).not.toBe(pool)
      expect(di.get(Pool)).not.toBe(rebuilt)
      expect(Object.fromEntries(builds)).toEqual({ Early: 3, Late: 3 })
    })

    // Reading a self-refresh hook is the binding's own failure: the other bindings still refresh.
    it('refreshes the other bindings when reading one self-refresh hook throws', async function () {
      const failure = new Error('cannot read the hook')
      class Trap {
        get [kSelfRefresh](): () => void {
          throw failure
        }
      }
      class Other {}
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Trap, t => t.toSelf().lifetime(Scopes.REFRESH))
      di.bind(Other, t => t.toSelf().lifetime(Scopes.REFRESH))
      await di.init()
      const other = di.get(Other)

      await expect(di.refresher.refresh()).rejects.toBe(failure)

      expect(di.get(Other)).not.toBe(other)
    })

    // A second refresh waits for the first: an earlier rebuild never lands after a later one destroyed its pool.
    it('runs overlapping refreshes one after the other', async function () {
      const paused: Array<Promise<void>> = []
      let clients = 0
      const started = Promise.withResolvers<void>()
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Client, t =>
        t
          .toAsyncFactory(
            async (pool: Pool) => {
              const pause = paused.shift()
              if (pause !== undefined) {
                started.resolve()
                await pause
              }
              clients++
              return new Client(pool)
            },
            [Pool],
          )
          .lifetime(Scopes.REFRESH),
      )
      bindPool(di)
      await di.init()
      const held = Promise.withResolvers<void>()
      paused.push(held.promise)

      const first = di.refresher.refresh()
      await started.promise
      const second = di.refresher.refresh()
      // A queued refresh does nothing to wait on: this turn gives one that is not queued the time to finish.
      await new Promise(resolve => setImmediate(resolve))
      held.resolve()
      await Promise.all([first, second])

      expect(di.get(Client).pool).toBe(di.get(Pool))
      expect(di.get(Client).pool.open).toBe(true)
      expect(clients).toBe(3)
    })

    // A refresh and a bulk reset share one queue: neither lands a rebuild on what the other destroyed.
    it('runs a refresh after a bulk reset already under way', async function () {
      const paused: Array<Promise<void>> = []
      const started = Promise.withResolvers<void>()
      let clients = 0
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Client, t =>
        t
          .toAsyncFactory(
            async (pool: Pool) => {
              const pause = paused.shift()
              if (pause !== undefined) {
                started.resolve()
                await pause
              }
              clients++
              return new Client(pool)
            },
            [Pool],
          )
          .lifetime(Scopes.REFRESH),
      )
      bindPool(di)
      await di.init()
      const held = Promise.withResolvers<void>()
      paused.push(held.promise)

      const reset = di.resetInstances()
      await started.promise
      const refresh = di.refresher.refresh()
      // A queued refresh does nothing to wait on: this turn gives one that is not queued the time to finish.
      await new Promise(resolve => setImmediate(resolve))
      held.resolve()
      await Promise.all([reset, refresh])

      expect(di.get(Client).pool).toBe(di.get(Pool))
      expect(di.get(Client).pool.open).toBe(true)
      expect(clients).toBe(3)
    })
  })
})
