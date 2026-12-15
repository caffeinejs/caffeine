import { describe, expect, it } from 'vitest'

import { CaffeineIoC } from './container.js'
import { ErrInvalidBinding } from './errors.js'
import { $i } from './injection.js'
import { token } from './key.js'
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

  // A JavaScript caller can pass a short list: the types would refuse it.
  it('refuses fewer injections than the factory has parameters', function () {
    const di = new CaffeineIoC({ decorators: false })
    const factory = async (c: Config, _other: Config): Promise<Pool> => new Pool(c)

    const bind = (): unknown => di.bind(Pool, t => t.toAsyncFactory(factory as never, [Config]))

    expect(bind).toThrow(ErrInvalidBinding)
    expect(bind).toThrow(
      'Cannot bind "Pool": its async factory has 2 parameter(s) but only 1 injection(s) were provided',
    )
  })

  // A defaulted parameter does not count in the function's length: its injection is still handed over.
  it('hands a defaulted parameter its optional injection', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Config, t => t.toValue(new Config('bound')))
    di.bind(Pool, t =>
      t.toAsyncFactory(async (c: Config | undefined = new Config('default')) => new Pool(c), [$i.optional(Config)]),
    )

    await di.init()

    expect(di.get(Pool).config.url).toBe('bound')
  })
})

describe('toFunction with injections', function () {
  class Config {
    constructor(readonly url: string) {}
  }

  // A JavaScript caller can pass a short list: the types would refuse it.
  it('refuses fewer injections than the function has parameters', function () {
    const di = new CaffeineIoC({ decorators: false })
    const fn = (c: Config, _other: Config): string => c.url

    expect(() => di.bind(token<string>('short'), t => t.toFunction(fn as never, [Config]))).toThrow(
      'function has 2 parameter(s) but only 1 injection(s) were provided',
    )
  })

  it('hands a defaulted parameter its optional injection', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Config, t => t.toValue(new Config('bound')))
    di.bind(token<string>('url'), t =>
      t.toFunction((c: Config | undefined = new Config('default')) => c.url, [$i.optional(Config)]),
    )

    await di.init()

    expect(di.get(token<string>('url'))).toBe('bound')
  })
})

describe('factory context', function () {
  // The container has no part in it: a lookup made there is one that start-up can neither order nor check.
  it('hands a factory the key it builds for and nothing else', async function () {
    const kThing = token<string>('thing')
    const handed: object[] = []
    const di = new CaffeineIoC({ decorators: false })
    di.bind(kThing, t =>
      t.toFactory(ctx => {
        handed.push(ctx)
        return 'built'
      }),
    )

    await di.init()

    expect(di.get(kThing)).toBe('built')
    expect(handed).toEqual([{ key: kThing }])
    expect(Reflect.ownKeys(handed[0]!)).toEqual(['key'])
    expect('container' in handed[0]!).toBe(false)
    expect('binding' in handed[0]!).toBe(false)
  })

  it('hands an async factory without injections the key it builds for and nothing else', async function () {
    const kThing = token<string>('thing')
    const handed: object[] = []
    const di = new CaffeineIoC({ decorators: false })
    di.bind(kThing, t =>
      t.toAsyncFactory(async ctx => {
        handed.push(ctx)
        return 'built'
      }),
    )

    await di.init()

    expect(di.get(kThing)).toBe('built')
    expect(handed).toEqual([{ key: kThing }])
    expect(Reflect.ownKeys(handed[0]!)).toEqual(['key'])
    expect('container' in handed[0]!).toBe(false)
    expect('binding' in handed[0]!).toBe(false)
  })
})
