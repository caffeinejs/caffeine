import { randomUUID } from 'node:crypto'

import { describe, it, beforeEach, expect, vi } from 'vitest'

import { CaffeineIoC } from '../container.js'
import { Injectable } from '../decorators/injectable.js'
import { Lazy } from '../decorators/lazy.js'
import { Lifetime } from '../decorators/lifetime.js'
import { Profile } from '../decorators/profile.js'
import { UseFactory } from '../decorators/use_factory.js'
import type { FactoryContext } from '../factory.js'
import { Scopes } from '../scope.js'

describe(`@${UseFactory.name}()`, function () {
  const spy = vi.fn()

  beforeEach(() => {
    spy.mockReset()
  })

  function logSetterProvider<T>(inner: () => T): (ctx: FactoryContext) => T {
    return (): T => {
      const instance = inner()
      spy()
      return instance
    }
  }

  @Injectable()
  @Lazy()
  @UseFactory(logSetterProvider(() => new Loggable()))
  class Loggable {
    static Log() {
      return 'the_log'
    }
  }

  @Injectable()
  @Lazy()
  @UseFactory(() => {
    spy()
    return new Dep('created')
  })
  class Dep {
    constructor(readonly status: string = 'created') {}
  }

  it('should use custom factory provided in the decorator', async function () {
    const di = new CaffeineIoC()
    await di.init()
    const loggable = di.get(Loggable)

    expect(Loggable.Log()).toEqual('the_log')
    expect(loggable).toBeInstanceOf(Loggable)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('should use a factory factory using the function provided in the decorator', async function () {
    const di = new CaffeineIoC()
    await di.init()
    const dep = di.get(Dep)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(dep).toBeInstanceOf(Dep)
  })

  class Repo<T = any> {
    readonly id: string = randomUUID()

    constructor(readonly model: T) {}

    name() {
      return (this.model as any).name
    }
  }

  function repoProvider<T>(): (ctx: FactoryContext) => Repo<T> {
    return (ctx: FactoryContext): Repo<T> => new Repo<T>(ctx.key as any)
  }

  @Injectable()
  @UseFactory(repoProvider())
  class User {}

  @Injectable()
  @UseFactory(repoProvider())
  @Lifetime(Scopes.TRANSIENT)
  class TrUser {}

  // @ts-expect-error factory is bound under the User class key
  @Injectable([User])
  class Svc {
    constructor(readonly repo: Repo<User>) {}
  }

  it('should provide another bean instance different from the decorated type', async function () {
    const di = new CaffeineIoC()
    await di.init()
    const repo = di.get(User) as Repo<User>
    const repo2 = di.get(User) as Repo

    expect(repo).toBeInstanceOf(Repo)
    expect(repo.name()).toEqual('User')
    expect(repo.id).toEqual(repo2.id)
  })

  it('should provide another bean respecting configurations set on key class', async function () {
    const di = new CaffeineIoC()
    await di.init()
    const repo = di.get(TrUser) as Repo<User>
    const repo2 = di.get(TrUser) as Repo

    expect(repo).toBeInstanceOf(Repo)
    expect(repo.name()).toEqual('TrUser')
    expect(repo.id).not.toEqual(repo2.id)
  })

  it('should inject provided component', async function () {
    const di = new CaffeineIoC()
    await di.init()
    const svc = di.get(Svc)

    expect(svc).toBeInstanceOf(Svc)
    expect(svc.repo).toBeInstanceOf(Repo)
    expect(svc.repo.name()).toEqual('User')
  })

  it('should hand the factory the key it builds for and nothing else', async function () {
    const handed: object[] = []

    @Injectable()
    @Profile('use-factory-context')
    @UseFactory(ctx => {
      handed.push(ctx)
      return new Keyed()
    })
    class Keyed {}
    const di = new CaffeineIoC({ profiles: ['use-factory-context'] })
    await di.init()

    expect(di.get(Keyed)).toBeInstanceOf(Keyed)
    expect(handed).toHaveLength(1)
    expect((handed[0] as { key: unknown }).key).toBe(Keyed)
    expect(Reflect.ownKeys(handed[0]!)).toEqual(['key'])
    expect('container' in handed[0]!).toBe(false)
    expect('binding' in handed[0]!).toBe(false)
  })
})
