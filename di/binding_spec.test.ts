import { describe, expect, it } from 'vitest'

import { CaffeineIoC } from './container.js'
import { ErrInvalidBinding } from './errors.js'
import { $i } from './injection.js'
import { Scopes } from './scope.js'

describe('toAsyncFactory with injections', function () {
  class Config {
    constructor(readonly url: string) {}
  }
  class Pool {
    constructor(readonly config: Config) {}
  }

  it('hands the factory its injections, resolved', async function () {
    const config = new Config('postgres://db')
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Config, t => t.toValue(config))
    di.bind(Pool, t => t.toAsyncFactory(async (c: Config) => new Pool(c), [Config]))

    await di.init()

    expect(di.get(Pool).config).toBe(config)
  })

  it('hands undefined for an optional injection nothing binds', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pool, t =>
      t.toAsyncFactory(async (c: Config | undefined) => new Pool(c ?? new Config('default')), [$i.optional(Config)]),
    )

    await di.init()

    expect(di.get(Pool).config.url).toBe('default')
  })

  // The injection list orders it after the async bindings it names, as a constructor's injections do.
  it('runs after an async binding it injects, even one registered after it', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pool, t => t.toAsyncFactory(async (c: Config) => new Pool(c), [Config]).lifetime(Scopes.SINGLETON))
    di.bind(Config, t => t.toAsyncFactory(async () => new Config('postgres://db')).lifetime(Scopes.SINGLETON))

    await di.init()

    expect(di.get(Pool).config.url).toBe('postgres://db')
  })

  // Its injections resolve before the factory runs: a dependency that throws fails this binding's initialization.
  it('reports a dependency that throws as the failure of the binding it was resolved for', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Config, t =>
      t.toFunction(() => {
        throw new Error('config down')
      }),
    )
    di.bind(Pool, t => t.toAsyncFactory(async (c: Config) => new Pool(c), [Config]))
    const failed: unknown[] = []
    di.hooks.on('onBindingInitializationFailed', ({ key, async }) => {
      failed.push({ key, async })
    })

    await expect(di.init()).rejects.toThrow('config down')
    expect(failed).toEqual([{ key: Pool, async: true }])
  })

  // A later target replaces the earlier one whole, its injections included.
  it('drops the injections of an earlier target when bound again without any', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pool, t =>
      t
        .toAsyncFactory(async (c: Config) => new Pool(c), [Config])
        .toAsyncFactory(async () => new Pool(new Config('postgres://db'))),
    )

    await di.init()

    expect(di.get(Pool).config.url).toBe('postgres://db')
  })

  it('refuses an injection list that does not match the factory parameters', function () {
    const di = new CaffeineIoC({ decorators: false })

    const bind = (): unknown => di.bind(Pool, t => t.toAsyncFactory(async () => new Pool(new Config('x')), [Config]))

    expect(bind).toThrow(ErrInvalidBinding)
    expect(bind).toThrow('Cannot bind "Pool": its async factory has 0 parameter(s) but 1 injection(s) were provided')
  })
})
