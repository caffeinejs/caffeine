import '../index.nodejs.js'
import { randomUUID } from 'node:crypto'

import { describe, it, expect, vi } from 'vitest'

import { CaffeineIoC } from '../container.js'
import { Conditional } from '../decorators/conditional.js'
import { Inject } from '../decorators/inject.js'
import { Injectable } from '../decorators/injectable.js'
import { UseAsyncFactory } from '../decorators/use_async_factory.js'
import {
  ErrDuplicateBinding,
  ErrInvalidBinding,
  ErrMultiplePrimary,
  ErrNoResolutionForKey,
  ErrScopeNotRegistered,
} from '../errors.js'
import { $i } from '../injection.js'
import { token } from '../key.js'
import { Provider } from '../provider.js'
import { Scopes, type Scope } from '../scope.js'
import { always } from './_conditional.js'

describe('Manual Binding', function () {
  describe('general bindings', function () {
    abstract class Abs {
      abstract msg(): string
    }

    class Impl extends Abs {
      msg(): string {
        return 'impl'
      }
    }

    class Late {
      readonly id: string = randomUUID()

      test() {
        return 'hi'
      }
    }

    class StrValue {
      constructor(readonly val: string) {}
    }

    const sy = token<string>(Symbol('test'))

    class FromFactory {
      constructor(readonly val: string) {}
    }

    it('should bind to class', async function () {
      const di = new CaffeineIoC()
      const before = di.has(Late)

      di.bind(Late, t => t.toClass(Late).lifetime(Scopes.SINGLETON))
      await di.init()

      const after = di.has(Late)
      const late = di.get(Late)

      expect(before).toBeFalsy()
      expect(after).toBeTruthy()
      expect(late).toBeDefined()
    })

    it('should bind to class by name', async function () {
      const di = new CaffeineIoC()

      di.bind(token<Late>('test'), t => t.toClass(Late))
      await di.init()

      const r = di.get(token<Late>('test'))

      expect(r).toBeInstanceOf(Late)
      expect(r.test()).toEqual('hi')
    })

    it('should bind abstract class to concrete implementation', async function () {
      const di = new CaffeineIoC()

      di.bind(Abs, t => t.toClass(Impl).lifetime(Scopes.SINGLETON))
      await di.init()

      const impl = di.get(Abs)

      expect(impl.msg()).toEqual('impl')
    })

    it('should bind value', async function () {
      const di = new CaffeineIoC()

      di.bind(token<string>('val'), t => t.toValue('test'))
      di.bind(StrValue, t => t.toSelf([token<string>('val')]))
      await di.init()

      const r = di.get(StrValue)
      const v = di.get(token<string>('val'))

      expect(r.val).toEqual('test')
      expect(v).toEqual('test')
    })

    it('should hand a bound function the value it injects', async function () {
      const di = new CaffeineIoC()

      di.bind(token<string>('val'), t => t.toValue('test'))
      di.bind(sy, t => t.toFunction((val: string) => `factory-${val}`, [token<string>('val')]))
      di.bind(FromFactory, t => t.toSelf([sy]))
      await di.init()

      const r = di.get(FromFactory)
      const v = di.get(sy)

      expect(r.val).toEqual('factory-test')
      expect(v).toEqual('factory-test')
    })

    describe('toClass() with injections', function () {
      class DepA {
        readonly val = 'a'
      }

      class DepB {
        readonly val = 'b'
      }

      class TwoParam {
        constructor(
          readonly a: DepA,
          readonly b: DepB,
        ) {}
      }

      class OneParam {
        constructor(readonly a: DepA) {}
      }

      it('should resolve when multiple injections are provided', async function () {
        const di = new CaffeineIoC()

        di.bind(DepA, t => t.toSelf())
        di.bind(DepB, t => t.toSelf())
        di.bind(TwoParam, t => t.toClass(TwoParam, [DepA, DepB]))
        await di.init()

        const svc = di.get(TwoParam)

        expect(svc.a).toBeInstanceOf(DepA)
        expect(svc.b).toBeInstanceOf(DepB)
      })

      it('should resolve when a single injection is provided without wrapping array', async function () {
        const di = new CaffeineIoC()

        di.bind(DepA, t => t.toSelf())
        di.bind(OneParam, t => t.toClass(OneParam, [DepA]))
        await di.init()

        const svc = di.get(OneParam)

        expect(svc.a).toBeInstanceOf(DepA)
      })

      it('should accept an InjectionDescriptor', async function () {
        const di = new CaffeineIoC()

        di.bind(DepA, t => t.toSelf())
        di.bind(OneParam, t => t.toClass(OneParam, [{ key: DepA } as never]))
        await di.init()

        const svc = di.get(OneParam)

        expect(svc.a).toBeInstanceOf(DepA)
      })
    })

    describe('toSelf() with injections', function () {
      class DepC {
        readonly val = 'c'
      }

      class DepD {
        readonly val = 'd'
      }

      class TwoParamSelf {
        constructor(
          readonly c: DepC,
          readonly d: DepD,
        ) {}
      }

      class OneParamSelf {
        constructor(readonly c: DepC) {}
      }

      it('should resolve when multiple injections are provided', async function () {
        const di = new CaffeineIoC()

        di.bind(DepC, t => t.toSelf())
        di.bind(DepD, t => t.toSelf())
        di.bind(TwoParamSelf, t => t.toSelf([DepC, DepD]))
        await di.init()

        const svc = di.get(TwoParamSelf)

        expect(svc.c).toBeInstanceOf(DepC)
        expect(svc.d).toBeInstanceOf(DepD)
      })

      it('should resolve when a single injection is provided without wrapping array', async function () {
        const di = new CaffeineIoC()

        di.bind(DepC, t => t.toSelf())
        di.bind(OneParamSelf, t => t.toSelf([DepC]))
        await di.init()

        const svc = di.get(OneParamSelf)

        expect(svc.c).toBeInstanceOf(DepC)
      })
    })

    describe('with options', function () {
      it('should bind dependency as transient when using .transient()', async function () {
        const di = new CaffeineIoC()

        di.bind(Late, t => t.toSelf().lifetime(Scopes.TRANSIENT))
        await di.init()

        const r1 = di.get(Late)
        const r2 = di.get(Late)

        expect(r1.id).not.toEqual(r2.id)
      })
    })

    describe('rebinding', function () {
      it('should apply the new factory after rebind', async function () {
        const di = new CaffeineIoC()

        di.bind(Late, t => t.toSelf())
        di.rebind(Late, t => t.toFactory(() => new Late()))
        await di.init()

        const dep = di.get(Late)

        expect(dep).toBeInstanceOf(Late)
      })

      it('should not be overwritten by a pending conditional binding on the same key', async function () {
        @Injectable()
        @Conditional(always)
        class Original {}

        class Replacement {}

        const di = new CaffeineIoC()
        di.rebind(Original, t => t.toClass(Replacement))
        await di.init()

        expect(di.get(Original)).toBeInstanceOf(Replacement)
      })

      it('should replace every binding that answers to an abstract key', async function () {
        // What TestContainer.override does: the replacement of a base wins over the subclasses bound to it, which
        // stay resolvable under their own keys.
        abstract class Store {
          abstract kind(): string
        }

        class SqlStore extends Store {
          kind(): string {
            return 'sql'
          }
        }

        const mock: Store = { kind: () => 'mock' }

        const di = new CaffeineIoC({ decorators: false })
        di.bind(SqlStore, t => t.toSelf().extends(Store))
        di.rebind(Store, t => t.toValue(mock))
        await di.init()

        expect(di.get(Store)).toBe(mock)
        expect(di.getMany(Store)).toEqual([mock])
        expect(di.get(SqlStore).kind()).toBe('sql')
      })

      describe('a key other bindings extend', function () {
        // The rebind takes the key from SqlStore, which stays registered under its own key.
        abstract class Store {}

        class SqlStore extends Store {}

        class MemoryStore extends Store {}

        it('should leave the replacement as the only binding answering to it', async function () {
          const di = new CaffeineIoC({ decorators: false })
          di.bind(SqlStore, t => t.toSelf().extends(Store))
          di.rebind(Store, t => t.toClass(MemoryStore))
          await di.init()

          expect(di.get(Store)).toBeInstanceOf(MemoryStore)
          expect(di.getBindings(Store)).toHaveLength(1)
          expect(di.get(SqlStore)).toBeInstanceOf(SqlStore)
        })

        it('should do the same with a replacement that carries a condition', async function () {
          const di = new CaffeineIoC({ decorators: false })
          di.bind(SqlStore, t => t.toSelf().extends(Store))
          di.rebind(Store, t => t.toClass(MemoryStore).conditional(always))
          await di.init()

          expect(di.get(Store)).toBeInstanceOf(MemoryStore)
          expect(di.getBindings(Store)).toHaveLength(1)
        })
      })
    })

    describe('binding a key twice', function () {
      // A key takes one binding: a second bind() is a mistake, not a replacement.
      it('should refuse the second binding', async function () {
        class Once {}

        const di = new CaffeineIoC({ decorators: false })
        di.bind(Once, t => t.toSelf())
        di.bind(Once, t => t.toSelf())

        await expect(di.init()).rejects.toThrow(ErrDuplicateBinding)
      })
    })

    describe('rebinding a key', function () {
      // The replacement is the key's only binding, so whatever only the replaced one declared must stop resolving to
      // it. A leftover bootstrap hook used to be called on a binding that no longer had one, and init() threw.
      it('should drop the names, labels, base and bootstrap hook of the replaced binding', async function () {
        abstract class Base {
          abstract kind(): string
        }

        class Twice extends Base {
          kind(): string {
            return 'twice'
          }
        }

        const label = Symbol('twice-label')
        const kOld = token<Twice>(Symbol('twice-old'))
        const kNew = token<Twice>(Symbol('twice-new'))
        const bootstrap = vi.fn()

        const di = new CaffeineIoC({ decorators: false })
        di.bind(Twice, t => t.toSelf().names(kOld).labels(label).extends(Base).bootstrap(bootstrap))
        di.rebind(Twice, t => t.toSelf().names(kNew))
        await di.init()

        expect(di.has(kOld)).toBe(false)
        expect(di.getBindingsByLabel(label)).toHaveLength(0)
        expect(di.has(Base)).toBe(false)
        expect(di.get(kNew)).toBeInstanceOf(Twice)
        expect(bootstrap).not.toHaveBeenCalled()
      })

      describe('as primary', function () {
        // A key's list keeps its primary first, and resolution reads only the first binding. So a key bound as primary
        // after the bindings extending it has to move ahead of them, or get() stays ambiguous.
        abstract class Repo {}

        class SqlRepo extends Repo {}

        class MemoryRepo extends Repo {}

        it('should put the key ahead of the bindings extending it', async function () {
          const di = new CaffeineIoC({ decorators: false })
          di.bind(SqlRepo, t => t.toSelf().extends(Repo))
          di.bind(Repo, t => t.toClass(MemoryRepo).primary())
          await di.init()

          expect(di.get(Repo)).toBeInstanceOf(MemoryRepo)
          expect(di.getMany(Repo).map(repo => repo.constructor)).toEqual([MemoryRepo, SqlRepo])
        })

        it('should not count a key that is primary already as a second primary', async function () {
          const di = new CaffeineIoC({ decorators: false })
          di.bind(SqlRepo, t => t.toSelf().extends(Repo))
          di.bind(Repo, t => t.toClass(MemoryRepo).primary())
          di.rebind(Repo, t => t.toClass(MemoryRepo).primary())
          await di.init()

          expect(di.get(Repo)).toBeInstanceOf(MemoryRepo)
        })

        it('should refuse it when a binding extending the key is primary already', async function () {
          const di = new CaffeineIoC({ decorators: false })
          di.bind(SqlRepo, t => t.toSelf().extends(Repo).primary())
          di.bind(Repo, t => t.toClass(MemoryRepo).primary())

          await expect(di.init()).rejects.toThrow(ErrMultiplePrimary)
        })
      })
    })

    describe('binding several functions to the same qualifier', function () {
      const kQry = token<() => string>(Symbol('queries'))

      const kQry1 = token<() => string>(Symbol('qry1'))
      const kQry2 = token<() => string>(Symbol('qry2'))
      const kQry3 = token<() => string>(Symbol('qry3'))
      const qry1 = () => 'one'
      const qry2 = () => 'two'
      const qry3 = () => 'three'
      const qry4 = () => 'four'

      it('should resolve all functions', async function () {
        const di = new CaffeineIoC()

        di.bind(kQry1, t => t.toValue(qry1).names(kQry))
        di.bind(kQry2, t => t.toValue(qry2).names(kQry))
        di.bind(kQry3, t => t.toValue(qry3).names(kQry))
        await di.init()

        const queries = di.getMany(kQry)

        expect(queries).toHaveLength(3)
        expect(queries).toContain(qry1)
        expect(queries).toContain(qry2)
        expect(queries).toContain(qry3)
        expect(queries).not.toContain(qry4)
      })
    })

    describe('binding to a custom factory', function () {
      class Dep {
        value!: string
      }

      it('should use the custom factory to build the instance', async function () {
        const di = new CaffeineIoC()

        di.bind(Dep, t =>
          t.toFactory(() => {
            const instance = new Dep()
            instance.value = 'test'
            return instance
          }),
        )
        await di.init()

        const dep = di.get(Dep)

        expect(dep).toBeInstanceOf(Dep)
        expect(dep.value).toEqual('test')
      })
    })

    describe('scoping', function () {
      class TransientDep {
        readonly id: string = randomUUID()
      }

      class CtxDep {
        readonly id: string = randomUUID()
      }

      class ContainerDep {
        readonly id: string = randomUUID()
      }

      class ReqDep {}

      class RefreshDep {}

      it('should bind component as transient scoped', async function () {
        const di = new CaffeineIoC()

        di.bind(TransientDep, t => t.toSelf().lifetime(Scopes.TRANSIENT))
        await di.init()

        const one = di.get(TransientDep)
        const two = di.get(TransientDep)

        expect(one).not.toEqual(two)
      })

      it('should bind component as request scoped', async function () {
        const di = new CaffeineIoC()
        di.bind(ReqDep, t => t.toSelf().lifetime(Scopes.REQUEST))

        await di.init()

        expect(di.getBindings(ReqDep)[0].scopeID).toEqual(Scopes.REQUEST)
      })

      it('should bind component as refresh scoped', async function () {
        const di = new CaffeineIoC()

        di.bind(RefreshDep, t => t.toSelf().lifetime(Scopes.REFRESH))

        await di.compile()
        expect(di.getBindings(RefreshDep)[0].scopeID).toEqual(Scopes.REFRESH)
      })
    })
  })

  describe('invalid bindings scenarios', function () {
    it('should only accept self binding with class types', function () {
      const di = new CaffeineIoC()
      expect(() =>
        di.bind(token<Record<string, unknown>>('test'), t =>
          t
            // @ts-expect-error toSelf() requires a class key
            .toSelf(),
        ),
      ).toThrow(ErrInvalidBinding)
    })

    it('should refuse a scope the container does not have when it initializes', async function () {
      const di = new CaffeineIoC()
      di.bind(token<string>('test'), t => t.toValue('value').lifetime(token<Scope>('nonexistent-scope')))

      const err = await di.init().catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ErrScopeNotRegistered)
      expect((err as Error).message).toContain('for "test": it is not registered')
      expect((err as Error).message).toContain('bindScope()')
    })

    describe('toClass() injection count mismatch', function () {
      class Dep {}

      class TwoParam {
        constructor(
          readonly a: Dep,
          readonly b: Dep,
        ) {}
      }

      it('should throw when fewer injections than constructor parameters are provided', function () {
        const di = new CaffeineIoC()
        expect(() =>
          di.bind(TwoParam, t =>
            t
              // @ts-expect-error one injection for a two-parameter constructor
              .toClass(TwoParam, [Dep]),
          ),
        ).toThrow(ErrInvalidBinding)
      })

      it('should throw when more injections than constructor parameters are provided', function () {
        const di = new CaffeineIoC()
        expect(() =>
          di.bind(TwoParam, t =>
            t
              // @ts-expect-error three injections for a two-parameter constructor
              .toClass(TwoParam, [Dep, Dep, Dep]),
          ),
        ).toThrow(ErrInvalidBinding)
      })
    })

    describe('toSelf() injection count mismatch', function () {
      class Dep {}

      class TwoParam {
        constructor(
          readonly a: Dep,
          readonly b: Dep,
        ) {}
      }

      it('should throw when the injection count does not match the constructor parameter count', function () {
        const di = new CaffeineIoC()
        expect(() =>
          di.bind(TwoParam, t =>
            t
              // @ts-expect-error one injection for a two-parameter constructor
              .toSelf([Dep]),
          ),
        ).toThrow(ErrInvalidBinding)
      })
    })
  })

  describe('labels()', function () {
    it('should add a single label to the binding', async function () {
      const kSvc = Symbol('svc')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).labels(kSvc))

      await di.compile()
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kSvc))).toHaveLength(1)
    })

    it('should accumulate labels across multiple labels() calls', async function () {
      const kA = Symbol('a')
      const kB = Symbol('b')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).labels(kA).labels(kB))

      await di.compile()
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kA))).toHaveLength(1)
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kB))).toHaveLength(1)
    })

    it('should not add duplicate entries when called twice with the same symbol', async function () {
      const kSvc = Symbol('svc')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).labels(kSvc).labels(kSvc))

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.labels.filter(l => l === kSvc)).toHaveLength(1)
    })

    it('should add multiple labels from an array', async function () {
      const kA = Symbol('a')
      const kB = Symbol('b')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).labels(kA, kB))

      await di.compile()
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kA))).toHaveLength(1)
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kB))).toHaveLength(1)
    })

    it('should merge labels from single and array calls', async function () {
      const kA = Symbol('a')
      const kB = Symbol('b')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).labels(kA).labels(kB))

      await di.compile()
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kA))).toHaveLength(1)
      expect(di.getBindingsBy(descriptor => descriptor.binding.labels.includes(kB))).toHaveLength(1)
    })

    it('should deduplicate symbols present in both existing labels and the new array', async function () {
      const kSvc = Symbol('svc')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).labels(kSvc).labels(kSvc))

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.labels.filter(l => l === kSvc)).toHaveLength(1)
    })
  })

  describe('names()', function () {
    it('should deduplicate names when the same name is added twice', async function () {
      const di = new CaffeineIoC({ decorators: false })

      di.bind(token<string>('svc'), t => t.toValue('ok').names('alpha', 'alpha'))

      await di.compile()
      expect(di.getBinding(token<Record<string, unknown>>('svc')).names).toEqual(['alpha'])
    })
  })

  describe('primary()', function () {
    it('should set the primary flag on the binding', async function () {
      const di = new CaffeineIoC({ decorators: false })

      class Svc {
        readonly kind = 'svc'
      }

      di.bind(Svc, t => t.toSelf().primary())

      await di.compile()
      expect(di.getBinding(Svc).primary).toBe(true)
    })
  })

  describe('tags()', function () {
    it('should set a single tag on the binding', async function () {
      const kRoute = Symbol('route')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).tags(kRoute, '/users'))

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.tags.get(kRoute)).toBe('/users')
    })

    it('should accumulate tags across multiple tags() calls', async function () {
      const kA = Symbol('a')
      const kB = Symbol('b')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).tags(kA, 1).tags(kB, 2))

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.tags.get(kA)).toBe(1)
      expect(binding.tags.get(kB)).toBe(2)
    })

    it('should overwrite an existing tag when called with the same key', async function () {
      const kSlot = Symbol('slot')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({}).tags(kSlot, 'first').tags(kSlot, 'second'))

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.tags.get(kSlot)).toBe('second')
    })

    it('should set multiple tags from a map', async function () {
      const kA = Symbol('a')
      const kB = Symbol('b')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t =>
        t.toValue({}).tags(
          new Map([
            [kA, 'alpha'],
            [kB, 'beta'],
          ]),
        ),
      )

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.tags.get(kA)).toBe('alpha')
      expect(binding.tags.get(kB)).toBe('beta')
    })

    it('should merge single tag with map tags', async function () {
      const kA = Symbol('a')
      const kB = Symbol('b')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t =>
        t
          .toValue({})
          .tags(kA, 'from-single')
          .tags(new Map([[kB, 'from-map']])),
      )

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.tags.get(kA)).toBe('from-single')
      expect(binding.tags.get(kB)).toBe('from-map')
    })

    it('should overwrite keys already present when maps overlap', async function () {
      const kSlot = Symbol('slot')
      const di = new CaffeineIoC()

      di.bind(token<Record<string, unknown>>('svc'), t =>
        t
          .toValue({})
          .tags(kSlot, 'first')
          .tags(new Map([[kSlot, 'second']])),
      )

      await di.compile()
      const binding = di.getBindings(token<Record<string, unknown>>('svc'))[0]

      expect(binding.tags.get(kSlot)).toBe('second')
    })
  })

  describe('postConstruct()', function () {
    it('should call the specified method after the instance is resolved', async function () {
      const spy = vi.fn()

      class SvcWithInit {
        init() {
          spy()
        }
      }

      const di = new CaffeineIoC()
      di.bind(SvcWithInit, t => t.toSelf().postConstruct(v => v.init()))
      await di.init()
      di.get(SvcWithInit)

      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('should not call the method on subsequent resolutions of a singleton', async function () {
      const spy = vi.fn()

      class SvcWithInit {
        init() {
          spy()
        }
      }

      const di = new CaffeineIoC()
      di.bind(SvcWithInit, t => t.toSelf().postConstruct(v => v.init()))
      await di.init()
      di.get(SvcWithInit)
      di.get(SvcWithInit)

      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  describe('lazy', function () {
    const lazySpy = vi.fn()
    const nonLazySpy = vi.fn()

    class Laziest {
      constructor() {
        lazySpy()
      }
    }

    class NonLazy {
      constructor() {
        nonLazySpy()
      }
    }

    it('should not init component on bootstrap when it is configured as lazy', async function () {
      const di = new CaffeineIoC()

      di.bind(Laziest, t => t.toSelf().lazy())
      di.bind(NonLazy, t => t.toSelf().lazy(false))
      await di.init()

      expect(lazySpy).not.toHaveBeenCalled()
      expect(nonLazySpy).toHaveBeenCalled()
    })
  })

  describe('async binding constraints', function () {
    it('should throw ErrInvalidBinding when async binding has an injectable property', async function () {
      const kDep = token<string>(Symbol('dep'))

      @UseAsyncFactory(async () => new AsyncWithInjectableProp())
      @Injectable()
      class AsyncWithInjectableProp {
        @Inject(kDep)
        dep!: string
      }

      void AsyncWithInjectableProp

      await expect(new CaffeineIoC().compile()).rejects.toThrow(ErrInvalidBinding)
    })
  })

  describe('$i.just()', function () {
    it('should inject a string constant', async function () {
      class StringParam {
        constructor(readonly val: string) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(StringParam, t => t.toSelf([$i.just('hello')]))
      await di.init()

      expect(di.get(StringParam).val).toEqual('hello')
    })

    it('should inject a numeric constant', async function () {
      class NumParam {
        constructor(readonly val: number) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(NumParam, t => t.toSelf([$i.just(42)]))
      await di.init()

      expect(di.get(NumParam).val).toEqual(42)
    })

    it('should inject an object by reference', async function () {
      const config = { host: 'localhost', port: 3000 }
      type Config = typeof config

      class ConfigConsumer {
        constructor(readonly config: Config) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(ConfigConsumer, t => t.toSelf([$i.just(config)]))
      await di.init()

      expect(di.get(ConfigConsumer).config).toBe(config)
    })

    it('should inject null', async function () {
      class NullParam {
        constructor(readonly val: unknown) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(NullParam, t => t.toSelf([$i.just(null)]))
      await di.init()

      expect(di.get(NullParam).val).toBeNull()
    })

    it('should inject undefined', async function () {
      class UndefinedParam {
        constructor(readonly val: unknown) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(UndefinedParam, t => t.toSelf([$i.just(undefined)]))
      await di.init()

      expect(di.get(UndefinedParam).val).toBeUndefined()
    })

    it('should inject multiple constants', async function () {
      class MultiParam {
        constructor(
          readonly host: string,
          readonly port: number,
        ) {}
      }

      const di = new CaffeineIoC({ decorators: false })
      di.bind(MultiParam, t => t.toSelf([$i.just('localhost'), $i.just(3000)]))
      await di.init()

      expect(di.get(MultiParam).host).toEqual('localhost')
      expect(di.get(MultiParam).port).toEqual(3000)
    })
  })

  describe('aliasOf()', function () {
    it('should resolve alias to value target', async function () {
      const di = new CaffeineIoC({ decorators: false })
      const key1 = token<string>(Symbol('key1'))
      const key2 = token<string>(Symbol('key2'))

      di.bind(key2, t => t.toValue('hello'))
      di.bind(key1, t => t.aliasOf(key2))
      await di.init()

      expect(di.get(key1)).toEqual('hello')
      expect(di.get(key1)).toEqual(di.get(key2))
    })

    it('should resolve alias to class target', async function () {
      class Svc {
        readonly kind = 'svc'
      }

      const key = token<Svc>(Symbol('alias'))
      const di = new CaffeineIoC({ decorators: false })

      di.bind(Svc, t => t.toSelf())
      di.bind(key, t => t.aliasOf(Svc))
      await di.init()

      expect(di.get(key)).toBeInstanceOf(Svc)
    })

    it('should share the same singleton instance via both keys', async function () {
      class Svc {
        readonly id = Math.random()
      }

      const alias = token<Svc>(Symbol('alias'))
      const di = new CaffeineIoC({ decorators: false })

      di.bind(Svc, t => t.toSelf().lifetime(Scopes.SINGLETON))
      di.bind(alias, t => t.aliasOf(Svc))
      await di.init()

      expect(di.get(alias)).toBe(di.get(Svc))
    })

    it('should resolve when alias is registered before the target', async function () {
      class Svc {
        readonly kind = 'svc'
      }

      const alias = token<Svc>(Symbol('alias'))
      const di = new CaffeineIoC({ decorators: false })

      di.bind(alias, t => t.aliasOf(Svc))
      di.bind(Svc, t => t.toSelf().lifetime(Scopes.SINGLETON))
      await di.init()

      expect(di.get(alias)).toBe(di.get(Svc))
    })

    it('should support additional names on the alias', async function () {
      const key2 = token<number>(Symbol('key2'))
      const di = new CaffeineIoC({ decorators: false })

      di.bind(key2, t => t.toValue(42))
      di.bind(token<number>(Symbol('key1')), t => t.aliasOf(key2).names('named-alias'))
      await di.init()

      expect(di.get(token<number>('named-alias'))).toEqual(42)
    })

    it('should throw ErrNoResolutionForKey when target is not registered', async function () {
      class Unregistered {
        readonly kind = 'unregistered'
      }

      const alias = token<Unregistered>(Symbol('alias'))
      const di = new CaffeineIoC({ decorators: false })

      di.bind(alias, t => t.aliasOf(Unregistered))

      await expect(di.init()).rejects.toThrow(ErrNoResolutionForKey)
    })
  })
})

describe('wrap()', function () {
  it('should return a Provider that resolves the binding on each get()', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<{ name: string }>('svc'), t => t.toValue({ name: 'service' }))
    await di.init()

    const provider: Provider<{ name: string }> = di.wrap(token<{ name: string }>('svc'))

    expect(provider.get()).toEqual({ name: 'service' })
    expect(provider.get()).toBe(provider.get())
  })

  it('should throw ErrNoResolutionForKey when key is not registered', function () {
    const di = new CaffeineIoC({ decorators: false })

    expect(() => di.wrap(token<Record<string, unknown>>('nonexistent'))).toThrow(ErrNoResolutionForKey)
  })
})

describe('wrapMany()', function () {
  it('should return a Provider<T[]> resolving all bindings for a shared name key', async function () {
    const kSvc = token<string>(Symbol('wrap-many-svc'))

    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('alpha'), t => t.toValue('alpha').names(kSvc))
    di.bind(token<string>('bravo'), t => t.toValue('bravo').names(kSvc))
    await di.init()

    const provider: Provider<string[]> = di.wrapMany(kSvc)
    const results = provider.get()

    expect(results).toHaveLength(2)
    expect(results).toContain('alpha')
    expect(results).toContain('bravo')
  })

  it('should throw ErrNoResolutionForKey when no bindings exist for the key', function () {
    const di = new CaffeineIoC({ decorators: false })
    const kMissing = token<Record<string, unknown>>(Symbol('wrap-many-missing'))

    expect(() => di.wrapMany(kMissing)).toThrow(ErrNoResolutionForKey)
  })

  it('should return a Provider<T[]> with one element for a single binding (fast path)', async function () {
    const kSingle = token<string>(Symbol('wrap-many-single'))

    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('solo'), t => t.toValue('only-one').names(kSingle))
    await di.init()

    const provider: Provider<string[]> = di.wrapMany(kSingle)

    expect(provider.get()).toEqual(['only-one'])
    expect(provider.get()).toHaveLength(1)
  })
})

describe('wrapBinding()', function () {
  it('should return a Provider that resolves the binding on each get()', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<Record<string, unknown>>('svc'), t => t.toValue({ name: 'service' }))
    await di.init()

    const binding = di.getBinding(token<{ name: string }>('svc'))
    const provider: Provider<{ name: string }> = di.wrapBinding(binding)

    expect(provider.get()).toEqual({ name: 'service' })
    expect(provider.get()).toBe(provider.get())
  })

  it('should return a new instance on each get() for a transient binding', async function () {
    class Dep {}

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Dep, t => t.toSelf().lifetime(Scopes.TRANSIENT))
    await di.init()

    const binding = di.getBinding(Dep)
    const provider: Provider<Dep> = di.wrapBinding(binding)

    expect(provider.get()).toBeInstanceOf(Dep)
    expect(provider.get()).not.toBe(provider.get())
  })
})

describe('wrapBindings()', function () {
  it('should return a Provider<T[]> wrapping a single binding (fast path)', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('solo'), t => t.toValue('only-one'))
    await di.init()

    const bindings = di.getBindings(token<string>('solo'))
    const provider: Provider<string[]> = di.wrapBindings(bindings)

    expect(provider.get()).toEqual(['only-one'])
  })

  it('should return a Provider<T[]> resolving all bindings (loop path)', async function () {
    const kShared = token<string>(Symbol('wrap-bindings-shared'))

    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('alpha'), t => t.toValue('alpha').names(kShared))
    di.bind(token<string>('bravo'), t => t.toValue('bravo').names(kShared))
    await di.init()

    const bindings = di.getBindings<string>(kShared)
    const provider: Provider<string[]> = di.wrapBindings(bindings)
    const results = provider.get()

    expect(results).toHaveLength(2)
    expect(results).toContain('alpha')
    expect(results).toContain('bravo')
  })
})

describe('BindingSpec argument errors', function () {
  it('throws ErrInvalidBinding, not a string, for an invalid argument', function () {
    class Svc {}
    const di = new CaffeineIoC({ decorators: false })

    expect(() => di.bind(Svc, t => t.toValue(undefined as never))).toThrow(ErrInvalidBinding)
    expect(() => di.bind(Svc, t => t.toClass('x' as never))).toThrow(ErrInvalidBinding)
    expect(() => di.bind(Svc, t => t.toFactory('x' as never))).toThrow(ErrInvalidBinding)
    expect(() => di.bind(Svc, t => t.toAsyncFactory('x' as never))).toThrow(ErrInvalidBinding)
    expect(() => di.bind(Svc, t => t.toFunction('x' as never))).toThrow(ErrInvalidBinding)
  })
})
