import '../index.nodejs.js'
import { describe, it, expect, vi } from 'vitest'

import { createAnnotation } from '../annotations.js'
import type { BindingSpec } from '../binding_spec.js'
import { CaffeineIoC } from '../container.js'
import { Injectable } from '../decorators/injectable.js'
import { ErrInvalidBinding } from '../errors.js'
import { $i, type Injection } from '../injection.js'
import type { OnBootstrap } from '../lifecycle.js'
import type { Provider } from '../provider.js'
import { Scopes } from '../scope.js'

describe('OnBootstrap', function () {
  it('should call onBootstrap() during init(), with the resolved instance as `this`', async function () {
    const spy = vi.fn()

    @Injectable()
    class Warmer implements OnBootstrap {
      onBootstrap() {
        spy(this)
      }
    }

    const di = new CaffeineIoC()
    await di.init()

    const instance = di.get(Warmer)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(instance)
  })

  it('should call the .bootstrap(fn) programmatic hook during init(), with the resolved instance', async function () {
    const spy = vi.fn()

    class Warmer {}

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmer, t => t.toSelf().bootstrap(spy))
    await di.init()

    const instance = di.get(Warmer)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(instance)
  })

  it('should force resolution of a lazy binding that registered a bootstrap hook', async function () {
    const spy = vi.fn()
    let constructed = false

    class LazyWarmer {
      constructor() {
        constructed = true
      }
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(LazyWarmer, t => t.toSelf().lazy().bootstrap(spy))
    await di.init()

    expect(constructed).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('should run hooks in dependency order: a dependency’s hook runs before its dependent’s', async function () {
    const order: string[] = []

    class Repo {}
    class Service {
      constructor(readonly repo: Repo) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Repo, t =>
      t.toSelf().bootstrap(() => {
        order.push('repo')
      }),
    )
    di.bind(Service, t =>
      t.toSelf([Repo]).bootstrap(() => {
        order.push('service')
      }),
    )
    await di.init()

    expect(order).toEqual(['repo', 'service'])
  })

  describe('a component receiving others any other way than by one key in its constructor', function () {
    abstract class Plugin {}
    const kPlugin = Symbol('bootstrap-plugin')
    const Marked = createAnnotation()

    @Marked()
    class PluginA extends Plugin {}

    @Marked()
    class PluginB extends Plugin {}

    class Host {
      plugin!: unknown

      constructor(readonly plugins: unknown) {}
    }

    // The order the hooks ran in, with the host registered first and only the plugins named in `hooked` having one.
    async function hooksOf(
      configure: (spec: BindingSpec<Host, typeof Host>) => BindingSpec<Host>,
      hooked: string[] = ['a', 'b'],
    ): Promise<string[]> {
      const order: string[] = []
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Host, t => configure(t).bootstrap(() => void order.push('host')))
      for (const [id, plugin] of [
        ['a', PluginA],
        ['b', PluginB],
      ] as const) {
        di.bind(plugin, t => {
          t.toSelf().extends(Plugin).labels(kPlugin)
          if (hooked.includes(id)) {
            t.bootstrap(() => void order.push(id))
          }
        })
      }
      await di.init()

      return order
    }

    const collections: [string, Injection][] = [
      ['a key', $i.allOf(Plugin)],
      ['a label', $i.labeled(kPlugin)],
      ['an annotation', $i.annotated(Marked)],
    ]

    // One hook at a time: with both, the order can come out right although only one member is waited for.
    it.each(collections)('should run after every member collected by %s', async function (_by, injection) {
      for (const id of ['a', 'b']) {
        expect(await hooksOf(t => t.toSelf([injection as never]), [id])).toEqual([id, 'host'])
      }
    })

    it.each(collections)('should run after every member a property collects by %s', async function (_by, injection) {
      for (const id of ['a', 'b']) {
        expect(
          await hooksOf(t => t.toSelf([$i.just(undefined)]).injectProperty('plugin', injection as never), [id]),
        ).toEqual([id, 'host'])
      }
    })

    it('should run after the one component a property receives', async function () {
      expect(await hooksOf(t => t.toSelf([$i.just(undefined)]).injectProperty('plugin', PluginA))).toEqual([
        'a',
        'b',
        'host',
      ])
    })

    it('should keep its place when it only receives a provider', async function () {
      expect(await hooksOf(t => t.toSelf([$i.provide($i.allOf(Plugin))]))).toEqual(['host', 'a', 'b'])
      expect(await hooksOf(t => t.toSelf([$i.just(undefined)]).injectProperty('plugin', $i.provide(PluginA)))).toEqual([
        'host',
        'a',
        'b',
      ])
    })

    it('should not wait for a member a map leaves out because it has no name', async function () {
      class Registry {
        constructor(readonly plugins: Map<string, Plugin>) {}
      }

      class Unnamed extends Plugin {
        constructor(readonly registry: Provider<Registry>) {
          super()
        }
      }

      const order: string[] = []
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Registry, t => t.toSelf([$i.mapped(Plugin)]).bootstrap(() => void order.push('registry')))
      di.bind(PluginA, t =>
        t
          .toSelf()
          .extends(Plugin)
          .names('a')
          .bootstrap(() => void order.push('a')),
      )
      di.bind(Unnamed, t =>
        t
          .toSelf([$i.provide(Registry)])
          .extends(Plugin)
          .bootstrap(() => void order.push('unnamed')),
      )
      await di.init()

      expect([...di.get(Registry).plugins.keys()]).toEqual(['a'])
      expect(order).toEqual(['a', 'registry', 'unnamed'])
    })
  })

  it('should not let a dependency on a non-hook binding affect hook ordering', async function () {
    const order: string[] = []

    class PlainDep {}
    class Service {
      constructor(readonly dep: PlainDep) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(PlainDep, t => t.toSelf())
    di.bind(Service, t =>
      t.toSelf([PlainDep]).bootstrap(() => {
        order.push('service')
      }),
    )
    await di.init()

    expect(order).toEqual(['service'])
  })

  it('should await each hook before starting the next', async function () {
    const order: string[] = []

    class First {}
    class Second {
      constructor(readonly first: First) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(First, t =>
      t.toSelf().bootstrap(async () => {
        order.push('first:start')
        await Promise.resolve()
        order.push('first:end')
      }),
    )
    di.bind(Second, t =>
      t.toSelf([First]).bootstrap(async () => {
        order.push('second:start')
        await Promise.resolve()
        order.push('second:end')
      }),
    )
    await di.init()

    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])
  })

  it('should throw ErrInvalidBinding when an OnBootstrap class is not singleton scoped', async function () {
    class Svc implements OnBootstrap {
      onBootstrap() {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Svc, t => t.toSelf().lifetime(Scopes.TRANSIENT))

    await expect(di.compile()).rejects.toThrow(ErrInvalidBinding)
  })

  it('should throw ErrInvalidBinding when .bootstrap(fn) is combined with REQUEST scope', async function () {
    class Svc {}

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Svc, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .bootstrap(() => {}),
    )

    await expect(di.compile()).rejects.toThrow(ErrInvalidBinding)
  })

  it('should throw ErrInvalidBinding when .bootstrap(fn) is combined with REFRESH scope', async function () {
    class Svc {}

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Svc, t =>
      t
        .toSelf()
        .lifetime(Scopes.REFRESH)
        .bootstrap(() => {}),
    )

    await expect(di.compile()).rejects.toThrow(ErrInvalidBinding)
  })

  it('should reject init() when a hook throws, leaving the container not ready, and stop remaining hooks', async function () {
    const before = vi.fn()
    const after = vi.fn()

    class A {}
    class B {}
    class C {}

    const di = new CaffeineIoC({ decorators: false })
    di.bind(A, t => t.toSelf().bootstrap(before))
    di.bind(B, t =>
      t.toSelf().bootstrap(() => {
        throw new Error('bootstrap boom')
      }),
    )
    di.bind(C, t => t.toSelf().bootstrap(after))

    await expect(di.init()).rejects.toThrow('bootstrap boom')
    expect(di.ready).toBe(false)
    expect(before).toHaveBeenCalledTimes(1)
    expect(after).not.toHaveBeenCalled()
  })

  it('should not re-run bootstrap hooks when init() is called a second time', async function () {
    const spy = vi.fn()

    class Warmer {}

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmer, t => t.toSelf().bootstrap(spy))
    await di.init()
    await di.init()

    expect(spy).toHaveBeenCalledTimes(1)
  })
})
