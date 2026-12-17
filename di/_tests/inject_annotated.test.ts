import { describe, expect, it } from 'vitest'

import { createAnnotation } from '../annotations.js'
import { CaffeineIoC } from '../container.js'
import { Configuration } from '../decorators/configuration.js'
import { Injectable } from '../decorators/injectable.js'
import { Order } from '../decorators/order.js'
import { ProvidesAsync } from '../decorators/provides_async.js'
import { ErrMissingInjectionKey, ErrScopeMismatch } from '../errors.js'
import { $i } from '../injection.js'
import { token } from '../key.js'
import { Scopes } from '../scope.js'

describe('$i.annotated()', function () {
  class Scheduler {
    constructor(readonly components: object[]) {}
  }

  function container(): CaffeineIoC {
    return new CaffeineIoC({ decorators: false })
  }

  const names = (components: object[]) => components.map(component => component.constructor.name)

  it('injects the components annotated on the class or on a member', async function () {
    const Cron = createAnnotation<string>()

    @Cron('daily')
    class OnClass {}

    class OnMethod {
      @Cron('hourly')
      run(): void {}
    }

    class Plain {}

    const di = container()
    for (const component of [OnClass, OnMethod, Plain]) {
      di.bind(component, t => t.toSelf())
    }
    di.bind(Scheduler, t => t.toSelf([$i.annotated<object>(Cron)]))
    await di.init()

    expect(names(di.get(Scheduler).components)).toEqual(['OnClass', 'OnMethod'])
  })

  it('sorts them by order and leaves the consumer out', async function () {
    const Cron = createAnnotation<string>()

    @Order(2)
    @Cron('a')
    @Injectable()
    class Second {}

    @Order(1)
    @Cron('b')
    @Injectable()
    class First {}

    @Cron('c')
    @Injectable([$i.annotated<object>(Cron)])
    class AnnotatedScheduler {
      constructor(readonly components: object[]) {}
    }

    const di = new CaffeineIoC()
    await di.init()

    expect(names(di.get(AnnotatedScheduler).components)).toEqual(['First', 'Second'])
  })

  it('follows the inherit rule of the annotation', async function () {
    const Inherited = createAnnotation<string>()
    const Own = createAnnotation<string>({ inherit: 'own' })

    @Inherited('base')
    @Own('base')
    class Base {}

    class Child extends Base {}

    const di = container()
    di.bind(Child, t => t.toSelf())
    di.bind(Scheduler, t => t.toSelf([$i.annotated<object>(Inherited)]))
    class OwnScheduler {
      constructor(readonly components: object[]) {}
    }
    di.bind(OwnScheduler, t => t.toSelf([$i.annotated<object>(Own)]))
    await di.init()

    expect(names(di.get(Scheduler).components)).toEqual(['Child'])
    expect(di.get(OwnScheduler).components).toEqual([])
  })

  it('injects what an async method provides under the annotated class', async function () {
    const Cron = createAnnotation<string>()

    @Cron('daily')
    class Remote {}

    @Configuration()
    class Remotes {
      @ProvidesAsync(Remote)
      async remote(): Promise<Remote> {
        return new Remote()
      }
    }

    const di = new CaffeineIoC()
    di.bind(Scheduler, t => t.toSelf([$i.annotated<object>(Cron)]))
    await di.init()

    expect(di.has(Remotes)).toBe(true)
    expect(di.get(Scheduler).components).toEqual([di.get(Remote)])
    expect(di.get(Scheduler).components[0]).toBeInstanceOf(Remote)
  })

  it('does not match a value, although its class is annotated', async function () {
    const Cron = createAnnotation<string>()

    @Cron('daily')
    class Annotated {
      readonly id = 'annotated'
    }

    const di = container()
    di.bind(token<Annotated>('annotated-value'), t => t.toValue(new Annotated()))
    di.bind(Scheduler, t => t.toSelf([$i.annotated<object>(Cron)]))
    await di.init()

    expect(di.get(Scheduler).components).toEqual([])
  })

  it('has the scope of a component checked', async function () {
    const Cron = createAnnotation<string>()

    @Cron('daily')
    class Short {}

    const di = container()
    di.bind(Short, t => t.toSelf().lifetime(Scopes.TRANSIENT))
    di.bind(Scheduler, t => t.toSelf([$i.annotated<object>(Cron)]))

    await expect(di.init()).rejects.toThrow(ErrScopeMismatch)
  })

  it('works inside an object and a provider', async function () {
    const Cron = createAnnotation<string>()

    @Cron('daily')
    class Annotated {}

    class Both {
      constructor(
        readonly object: { components: object[] },
        readonly provider: { get(): object[] },
      ) {}
    }

    const di = container()
    di.bind(Annotated, t => t.toSelf())
    di.bind(Both, t =>
      t.toSelf([$i.object({ components: $i.annotated<object>(Cron) }), $i.provide($i.annotated<object>(Cron))]),
    )
    await di.init()

    const { object, provider } = di.get(Both)
    expect(object.components).toEqual([di.get(Annotated)])
    expect(provider.get()).toEqual([di.get(Annotated)])
  })

  it('refuses an annotation that is not defined', function () {
    expect(() => $i.annotated(undefined as never)).toThrow(ErrMissingInjectionKey)
    expect(() => $i.annotated(null as never)).toThrow(ErrMissingInjectionKey)
  })
})
