import { describe, expect, it } from 'vitest'

import { CaffeineIoC } from '../container.js'
import { ErrInvalidDecorator } from '../errors.js'
import { $i } from '../injection.js'
import { token } from '../key.js'
import { Injectable } from './injectable.js'
import { Profile } from './profile.js'
import { UseAsyncFactory } from './use_async_factory.js'

class AppConfig {
  constructor(readonly url: string) {}
}

// The constructor's own injection, bound nowhere: a binding that kept it would fail to resolve.
const kConstructorConfig = token<AppConfig>(Symbol('constructor-config'))

describe('@UseAsyncFactory() with injections', function () {
  it('hands the factory its injections, resolved, in place of the constructor injections', async function () {
    @UseAsyncFactory(async (config: AppConfig) => new Pool(config), [AppConfig])
    @Injectable([kConstructorConfig])
    @Profile('uaf-injections-below')
    class Pool {
      constructor(readonly config?: AppConfig) {}
    }
    const config = new AppConfig('postgres://db')
    const di = new CaffeineIoC({ profiles: ['uaf-injections-below'] })
    di.bind(AppConfig, t => t.toValue(config))

    await di.init()

    expect(di.get(Pool).config).toBe(config)
  })

  // Class decorators apply bottom-up: an `@Injectable()` written above it runs after it.
  it('keeps its injections whichever side of @Injectable it is written on', async function () {
    @Injectable([kConstructorConfig])
    @UseAsyncFactory(async (config: AppConfig) => new Pool(config), [AppConfig])
    @Profile('uaf-injections-above')
    class Pool {
      constructor(readonly config?: AppConfig) {}
    }
    const config = new AppConfig('postgres://db')
    const di = new CaffeineIoC({ profiles: ['uaf-injections-above'] })
    di.bind(AppConfig, t => t.toValue(config))

    await di.init()

    expect(di.get(Pool).config).toBe(config)
  })

  // Decorated classes are registered before manual bindings, so the dependency here comes after it.
  it('resolves after an async binding it injects, even one registered after it', async function () {
    @UseAsyncFactory(async (config: AppConfig) => new Pool(config), [AppConfig])
    @Injectable()
    @Profile('uaf-injections-order')
    class Pool {
      constructor(readonly config?: AppConfig) {}
    }
    const di = new CaffeineIoC({ profiles: ['uaf-injections-order'] })
    di.bind(AppConfig, t => t.toAsyncFactory(async () => new AppConfig('postgres://db')))

    await di.init()

    expect(di.get(Pool).config?.url).toBe('postgres://db')
  })

  // Refused before any decorator of the class applies, so nothing of it is registered.
  it.each([
    ['above', 'uaf-arity-above'],
    ['below', 'uaf-arity-below'],
  ])('refuses fewer injections than the factory has parameters, written %s @Injectable', async function (_, profile) {
    const kRejected = token<{ readonly rejected: true }>(Symbol(profile))
    // A JavaScript caller can pass a short list: the types would refuse it.
    const short = async (_config: AppConfig, _other: AppConfig): Promise<object> => ({})
    const decorate = (): unknown => {
      if (profile === 'uaf-arity-above') {
        @UseAsyncFactory(short as never, [AppConfig])
        @Injectable(kRejected)
        @Profile(profile)
        class Rejected {
          readonly rejected = true as const
        }
        return Rejected
      }
      @Injectable(kRejected)
      @UseAsyncFactory(short as never, [AppConfig])
      @Profile(profile)
      class Rejected {
        readonly rejected = true as const
      }
      return Rejected
    }

    expect(decorate).toThrow(ErrInvalidDecorator)
    expect(decorate).toThrow(
      'Cannot use @UseAsyncFactory: its factory has 2 parameter(s) but only 1 injection(s) were provided',
    )
    const di = new CaffeineIoC({ profiles: [profile] })
    await expect(di.init()).resolves.toBe(undefined)
    expect(di.has(kRejected)).toBe(false)
  })

  // A defaulted parameter does not count in the function's length: its injection is still handed over.
  it('hands a defaulted parameter its optional injection', async function () {
    @UseAsyncFactory(
      async (config: AppConfig | undefined = new AppConfig('default')) => new Pool(config),
      [$i.optional(AppConfig)],
    )
    @Injectable()
    @Profile('uaf-injections-default')
    class Pool {
      constructor(readonly config?: AppConfig) {}
    }
    const di = new CaffeineIoC({ profiles: ['uaf-injections-default'] })
    di.bind(AppConfig, t => t.toValue(new AppConfig('bound')))

    await di.init()

    expect(di.get(Pool).config?.url).toBe('bound')
  })
})

describe('@UseAsyncFactory() without injections', function () {
  it('hands the factory the key it builds for and nothing else', async function () {
    const handed: object[] = []

    @UseAsyncFactory(async ctx => {
      handed.push(ctx)
      return new Pool()
    })
    @Injectable()
    @Profile('uaf-context')
    class Pool {}
    const di = new CaffeineIoC({ profiles: ['uaf-context'] })

    await di.init()

    expect(di.get(Pool)).toBeInstanceOf(Pool)
    expect(handed).toHaveLength(1)
    expect((handed[0] as { key: unknown }).key).toBe(Pool)
    expect(Reflect.ownKeys(handed[0]!)).toEqual(['key'])
    expect('container' in handed[0]!).toBe(false)
    expect('binding' in handed[0]!).toBe(false)
  })
})
