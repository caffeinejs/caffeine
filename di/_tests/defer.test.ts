import { describe, it, expect } from 'vitest'

import { CaffeineIoC } from '../container.js'
import {
  ErrNoResolutionForKey,
  ErrNoUniqueInjectionForKey,
  ErrScopeMismatch,
  ErrUnresolvableDependencies,
} from '../errors.js'
import { $i } from '../injection.js'
import { token, type TypedKey } from '../key.js'
import { Scopes } from '../scope.js'

describe('$i.defer() on its own', function () {
  class Owner {
    constructor(readonly dep: string) {}
  }

  // The proxy resolves on first use, so without a check at start-up the mistake would surface in a request.
  it('fails init() when nothing is bound to the deferred key', async function () {
    const kMissing = token<string>(Symbol('defer-missing'))
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Owner, t => t.toSelf([$i.defer(() => kMissing)]))

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrNoResolutionForKey)],
    })
  })

  it('fails init() when several bindings answer to the deferred key and none is primary', async function () {
    const kShared = token<string>(Symbol('defer-shared'))
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('defer-one'), t => t.toValue('1').names(kShared))
    di.bind(token<string>('defer-two'), t => t.toValue('2').names(kShared))
    di.bind(Owner, t => t.toSelf([$i.defer(() => kShared)]))

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrNoUniqueInjectionForKey)],
    })
  })
})

describe('$i.defer() with a callback that throws', function () {
  it('is reported by init() beside the other injections that cannot be resolved', async function () {
    const refusal = new Error('no such plugin')
    class Owner {
      constructor(
        readonly dep: string,
        readonly other: string,
      ) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Owner, t =>
      t.toSelf([
        $i.defer((): TypedKey<string> => {
          throw refusal
        }),
        token<string>(Symbol('defer-other-missing')),
      ]),
    )

    const error = await di.init().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrUnresolvableDependencies)
    expect((error as ErrUnresolvableDependencies).errors).toHaveLength(2)
    expect((error as ErrUnresolvableDependencies).errors[0]).toBe(refusal)
  })
})

describe('$i.defer() composition', function () {
  describe('$i.optional($i.defer())', function () {
    it('injects the instance when dep is registered', async function () {
      class Dep {
        tag() {
          return 'dep'
        }
      }

      class Owner {
        constructor(readonly dep: Dep | undefined) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(Dep, t => t.toSelf())
      di.bind(Owner, t => t.toSelf([$i.optional($i.defer(() => Dep))]))
      await di.init()

      const owner = di.get(Owner)
      expect(owner.dep).toBeInstanceOf(Dep)
      expect(owner.dep!.tag()).toEqual('dep')
    })

    describe('when the deferred key is not registered and marked as optional', function () {
      it('should inject undefined', async function () {
        class MissingDep {}

        class Owner {
          constructor(readonly dep: MissingDep | undefined) {}
        }

        const di = new CaffeineIoC({ decorators: false })
        di.bind(Owner, t => t.toSelf([$i.optional($i.defer(() => MissingDep))]))
        await di.init()

        const owner = di.get(Owner)
        expect(owner.dep).toBeUndefined()
      })
    })
  })

  describe('$i.allOf($i.defer())', function () {
    it('injects all bindings for the deferred key', async function () {
      const kPlugin = token<{ name(): string }>(Symbol('plugin'))

      class PluginA {
        name() {
          return 'a'
        }
      }

      class PluginB {
        name() {
          return 'b'
        }
      }

      class Host {
        constructor(readonly plugins: { name(): string }[]) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(PluginA, t => t.toSelf().names(kPlugin))
      di.bind(PluginB, t => t.toSelf().names(kPlugin))
      di.bind(Host, t => t.toSelf([$i.allOf($i.defer(() => kPlugin))]))
      await di.init()

      const host = di.get(Host)
      expect(host.plugins).toHaveLength(2)
      expect(host.plugins.map(p => p.name()).sort()).toEqual(['a', 'b'])
    })

    it('injects empty array when no bindings are registered for the deferred key', async function () {
      const kAbsent = token<Record<string, unknown>>(Symbol('absent'))

      class Host {
        constructor(readonly items: unknown[]) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(Host, t => t.toSelf([$i.allOf($i.defer(() => kAbsent))]))
      await di.init()

      const host = di.get(Host)
      expect(host.items).toEqual([])
    })

    it('strict mode: throws ErrScopeMismatch when SINGLETON depends on TRANSIENT via $i.allOf($i.defer())', async function () {
      class TransientDep {}

      class SingletonOwner {
        constructor(readonly deps: TransientDep[]) {}
      }

      const di = new CaffeineIoC({ checks: { scopes: 'no-mix' }, decorators: false })
      di.bind(TransientDep, t => t.toSelf().lifetime(Scopes.TRANSIENT))
      di.bind(SingletonOwner, t => t.toSelf([$i.allOf($i.defer(() => TransientDep))]).lifetime(Scopes.SINGLETON))

      await expect(di.init()).rejects.toThrow(ErrScopeMismatch)
    })
  })
})
