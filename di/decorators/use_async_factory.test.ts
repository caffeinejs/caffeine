import { describe, expect, it } from 'vitest'

import { CaffeineIoC } from '../container.js'
import { ErrInvalidDecorator } from '../errors.js'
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
  ])(
    'refuses an injection list that does not match the factory parameters, written %s @Injectable',
    async function (_, profile) {
      const kRejected = token<{ readonly rejected: true }>(Symbol(profile))
      const decorate = (): unknown => {
        if (profile === 'uaf-arity-above') {
          @UseAsyncFactory(async () => new Rejected(), [AppConfig])
          @Injectable(kRejected)
          @Profile(profile)
          class Rejected {
            readonly rejected = true as const
          }
          return Rejected
        }
        @Injectable(kRejected)
        @UseAsyncFactory(async () => new Rejected(), [AppConfig])
        @Profile(profile)
        class Rejected {
          readonly rejected = true as const
        }
        return Rejected
      }

      expect(decorate).toThrow(ErrInvalidDecorator)
      expect(decorate).toThrow(
        'Cannot use @UseAsyncFactory: its factory has 0 parameter(s) but 1 injection(s) were provided',
      )
      const di = new CaffeineIoC({ profiles: [profile] })
      await expect(di.init()).resolves.toBe(undefined)
      expect(di.has(kRejected)).toBe(false)
    },
  )
})
