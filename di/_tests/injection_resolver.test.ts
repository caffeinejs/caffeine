import { describe, it, afterEach, expect } from 'vitest'

import { CaffeineIoC } from '../container.js'
import {
  ErrConflictingResolvers,
  ErrNoResolutionForKey,
  ErrNoValuesProvider,
  ErrResolverAlreadyRegistered,
  ErrUnknownResolver,
  ErrUnresolvableDependencies,
} from '../errors.js'
import { $i, defineInjection } from '../injection.js'
import {
  BuiltInResolvers,
  bindResolver,
  hasResolver,
  InjectionResolverFactory,
  unbindResolver,
} from '../injection_resolver.js'
import { compileChain } from '../internal/core/resolver/index.js'
import { type InjectionToken, token } from '../key.js'
import type { Provider } from '../provider.js'

const sentinel = { value: 42 }
const kTestResolver = Symbol('test-resolver')

class CustomConsumer {
  constructor(readonly dep: typeof sentinel) {}
}

class UnknownResolverConsumer {
  constructor(readonly dep: unknown) {}
}

afterEach(() => {
  if (hasResolver(kTestResolver)) {
    unbindResolver(kTestResolver)
  }
})

describe('hasResolver()', function () {
  it('returns true for built-in resolvers', function () {
    expect(hasResolver(BuiltInResolvers.MANY)).toBe(true)
    expect(hasResolver(BuiltInResolvers.MAP)).toBe(true)
    expect(hasResolver(BuiltInResolvers.SORT)).toBe(true)
    expect(hasResolver(BuiltInResolvers.PROVIDER)).toBe(true)
    expect(hasResolver(BuiltInResolvers.OBJECT)).toBe(true)
  })

  it('returns false for a name nothing registered', function () {
    expect(hasResolver(token<Record<string, unknown>>(Symbol('unknown')))).toBe(false)
  })
})

describe('bindResolver()', function () {
  it('registers a custom resolver', function () {
    const factory: InjectionResolverFactory = () => () => undefined
    bindResolver(kTestResolver, factory)
    expect(hasResolver(kTestResolver)).toBe(true)
  })

  it('throws ErrResolverAlreadyRegistered on duplicate name', function () {
    const factory: InjectionResolverFactory = () => () => undefined
    bindResolver(kTestResolver, factory)
    expect(() => bindResolver(kTestResolver, factory)).toThrow(ErrResolverAlreadyRegistered)
  })
})

describe('unbindResolver()', function () {
  it('removes a registered resolver', function () {
    bindResolver(kTestResolver, () => () => undefined)
    unbindResolver(kTestResolver)
    expect(hasResolver(kTestResolver)).toBe(false)
  })
})

describe('a custom resolver composed with built-in ones', function () {
  const kPlug = token<{ id: string }>(Symbol('custom-terminal-plug'))

  it('runs last when terminal, wrapped by a resolver declared after it', async function () {
    bindResolver(kTestResolver, () => () => sentinel, { terminal: true })

    class Holder {
      constructor(readonly dep: { get(): typeof sentinel }) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Holder, t =>
      t.toSelf([{ key: kPlug, resolvers: [{ name: kTestResolver }, { name: BuiltInResolvers.PROVIDER }] } as never]),
    )
    await di.init()

    expect(di.get(Holder).dep.get()).toBe(sentinel)
  })

  it('conflicts with another terminal resolver', async function () {
    bindResolver(kTestResolver, () => () => sentinel, { terminal: true })

    class Holder {
      constructor(readonly dep: unknown) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Holder, t =>
      t.toSelf([{ key: kPlug, resolvers: [{ name: kTestResolver }, { name: BuiltInResolvers.MANY }] } as never]),
    )

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrConflictingResolvers)],
    })
  })

  it('runs a custom transforming resolver before the terminal', async function () {
    class Alpha {
      readonly id = 'alpha'
    }

    class Beta {
      readonly id = 'beta'
    }

    // It changes the bindings and hands the rest of the chain straight back.
    bindResolver(kTestResolver, (ctx, next) => next({ ...ctx, bindings: ctx.bindings.slice(0, 1) }))

    class Holder {
      constructor(readonly plugins: { id: string }[]) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Alpha, t => t.toSelf().names(kPlug))
    di.bind(Beta, t => t.toSelf().names(kPlug))
    di.bind(Holder, t =>
      t.toSelf([{ key: kPlug, resolvers: [{ name: kTestResolver }, { name: BuiltInResolvers.MANY }] } as never]),
    )
    await di.init()

    expect(di.get(Holder).plugins).toHaveLength(1)
  })
})

describe('init() with custom resolvers', function () {
  const kPlug = token<string>(Symbol('custom-init-plug'))

  class Holder {
    constructor(readonly dep: unknown) {}
  }

  function holding(injection: unknown): CaffeineIoC {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Holder, t => t.toSelf([injection as never]))
    return di
  }

  it('accepts a terminal resolver that has a value for a key nothing is bound to', async function () {
    bindResolver(kTestResolver, ctx => () => (ctx.bindings.length === 0 ? 'fallback' : 'bound'), { terminal: true })
    const di = holding({ key: kPlug, resolvers: [{ name: kTestResolver }] })
    await di.init()

    expect(di.get(Holder).dep).toBe('fallback')
  })

  it('accepts a terminal resolver that takes several bindings, none of them primary', async function () {
    bindResolver(kTestResolver, ctx => () => ctx.bindings.length, { terminal: true })
    const di = holding({ key: kPlug, resolvers: [{ name: kTestResolver }] })
    di.bind(token<string>('custom-init-a'), t => t.toValue('a').names(kPlug))
    di.bind(token<string>('custom-init-b'), t => t.toValue('b').names(kPlug))
    await di.init()

    expect(di.get(Holder).dep).toBe(2)
  })

  it('accepts a custom resolver that does not need its key bound', async function () {
    bindResolver(kTestResolver, () => () => sentinel, { terminal: true })
    const di = holding({ key: kPlug, resolvers: [{ name: kTestResolver }] })
    await di.init()

    expect(di.get(Holder).dep).toBe(sentinel)
  })

  it('reports the very error a resolver refuses with, although its key is bound', async function () {
    const refusal = new Error('refused')
    bindResolver(
      kTestResolver,
      () => {
        throw refusal
      },
      { terminal: true },
    )
    const di = holding({ key: kPlug, resolvers: [{ name: kTestResolver }] })
    di.bind(kPlug, t => t.toValue('bound'))

    const error = await di.init().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrUnresolvableDependencies)
    expect((error as ErrUnresolvableDependencies).errors).toHaveLength(1)
    expect((error as ErrUnresolvableDependencies).errors[0]).toBe(refusal)
    expect((error as ErrUnresolvableDependencies).issues[0]).toContain(kPlug.toString())
  })

  it('reports the very error a resolver threw inside an object, running the resolver once', async function () {
    const thrown: Error[] = []
    bindResolver(
      kTestResolver,
      () => {
        thrown.push(new Error('refused'))
        throw thrown.at(-1)
      },
      { terminal: true },
    )
    const refusing = defineInjection<string>({ key: kPlug, resolvers: [{ name: kTestResolver }] })
    const di = holding($i.object({ refusing }))

    const error = await di.init().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrUnresolvableDependencies)
    expect((error as ErrUnresolvableDependencies).errors).toHaveLength(1)
    expect(thrown).toHaveLength(1)
    expect((error as ErrUnresolvableDependencies).errors[0]).toBe(thrown[0])
  })

  it('lets a resolver around an object fall back when a field has no binding', async function () {
    const fallback = { plug: 'fallback' }
    bindResolver(kTestResolver, (ctx, next) => {
      try {
        return next(ctx)
      } catch (error) {
        if (error instanceof ErrNoResolutionForKey) {
          return () => fallback
        }
        throw error
      }
    })
    const object = $i.object({ plug: kPlug })
    const di = holding({ ...object, resolvers: [{ name: kTestResolver }, ...object.resolvers!] })
    await di.init()

    expect(di.get(Holder).dep).toBe(fallback)
  })

  it('reports the error of a resolver that refuses an object, although a field has no binding either', async function () {
    const refusal = new Error('refused')
    bindResolver(kTestResolver, () => {
      throw refusal
    })
    const object = $i.object({ plug: kPlug })
    const di = holding({ ...object, resolvers: [{ name: kTestResolver }, ...object.resolvers!] })

    const error = await di.init().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrUnresolvableDependencies)
    expect((error as ErrUnresolvableDependencies).errors).toHaveLength(1)
    expect((error as ErrUnresolvableDependencies).errors[0]).toBe(refusal)
  })

  it('reports a resolver that refuses an object whose fields all resolve', async function () {
    const refusal = new Error('refused')
    bindResolver(kTestResolver, () => {
      throw refusal
    })
    const object = $i.object({ plug: kPlug })
    const di = holding({ ...object, resolvers: [{ name: kTestResolver }, ...object.resolvers!] })
    di.bind(kPlug, t => t.toValue('bound'))

    const error = await di.init().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrUnresolvableDependencies)
    expect((error as ErrUnresolvableDependencies).errors).toHaveLength(1)
    expect((error as ErrUnresolvableDependencies).errors[0]).toBe(refusal)
  })
})

describe('a resolver choosing one binding of its key', function () {
  const kStorage = token<{ id: string }>(Symbol('storage'))

  class Holder {
    constructor(readonly dep: any) {}
  }

  // Picks the binding named by the configuration and leaves the rest to the chain.
  const configured = <T>(key: InjectionToken<T>) => defineInjection<T>({ key, resolvers: [{ name: kTestResolver }] })

  function container(injection: unknown, options: { primary?: boolean; storage?: string } = {}): CaffeineIoC {
    bindResolver(kTestResolver, (ctx, next) => {
      const { storage } = ctx.container.values as { storage: string }

      return next({ ...ctx, bindings: ctx.bindings.filter(binding => binding.names.includes(storage)) })
    })

    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<{ id: string }>('storage-disk'), t => {
      t.toValue({ id: 'disk' }).names(kStorage, 'disk')
      if (options.primary) {
        t.primary()
      }
    })
    di.bind(token<{ id: string }>('storage-s3'), t => t.toValue({ id: 's3' }).names(kStorage, 's3'))
    di.bind(Holder, t => t.toSelf([injection as never]))

    if (options.storage !== undefined) {
      di.bindConfig({ storage: options.storage })
    }

    return di
  }

  it.each([true, false])('injects the chosen one, with another one primary: %s', async function (primary) {
    const di = container(configured(kStorage), { primary, storage: 's3' })
    await di.init()

    expect(di.get(Holder).dep.id).toBe('s3')
  })

  it('injects the chosen one inside a provider, an optional and over a deferred key', async function () {
    const di = container(
      $i.object({
        provided: $i.provide(configured(kStorage)),
        optional: $i.optional(configured(kStorage)),
        deferred: configured($i.defer(() => kStorage).key!),
      }),
      { primary: true, storage: 's3' },
    )
    await di.init()

    const { provided, optional, deferred } = di.get(Holder).dep
    expect(provided.get().id).toBe('s3')
    expect(optional.id).toBe('s3')
    expect(deferred.id).toBe('s3')
  })

  it('reports a choice that matches nothing', async function () {
    const di = container(configured(kStorage), { primary: true, storage: 'ftp' })

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrNoResolutionForKey)],
    })
  })

  it('reports configuration nothing bound', async function () {
    const di = container(configured(kStorage), { primary: true })

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrNoValuesProvider)],
    })
  })

  it('takes the primary wherever a resolver moved it', async function () {
    bindResolver(kTestResolver, (ctx, next) => next({ ...ctx, bindings: [...ctx.bindings].reverse() }))
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<{ id: string }>('storage-disk'), t => t.toValue({ id: 'disk' }).names(kStorage).primary())
    di.bind(token<{ id: string }>('storage-s3'), t => t.toValue({ id: 's3' }).names(kStorage))
    di.bind(Holder, t => t.toSelf([configured(kStorage)] as never))
    await di.init()

    expect(di.get(Holder).dep.id).toBe('disk')
  })
})

describe('a resolver wrapping what it is given', function () {
  const kName = token<string>(Symbol('wrapped-name'))
  const upper = <T>(key: InjectionToken<T>) => defineInjection<T>({ key, resolvers: [{ name: kTestResolver }] })

  async function resolve(injection: unknown): Promise<unknown> {
    bindResolver(kTestResolver, (ctx, next) => {
      const inner = next(ctx) as () => string

      return () => inner().toUpperCase()
    })

    class Holder {
      constructor(readonly dep: unknown) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(kName, t => t.toValue('ada'))
    di.bind(Holder, t => t.toSelf([injection as never]))
    await di.init()

    return di.get(Holder).dep
  }

  it('is wrapped by $i.provide', async function () {
    expect(((await resolve($i.provide(upper(kName)))) as Provider<string>).get()).toBe('ADA')
  })

  it('is wrapped by the functions after it in $i.compose', async function () {
    expect(((await resolve($i.compose(kName, upper, $i.provide))) as Provider<string>).get()).toBe('ADA')
  })

  it('keeps its place inside $i.object', async function () {
    expect(((await resolve($i.object({ name: upper(kName) }))) as { name: string }).name).toBe('ADA')
  })
})

describe('a resolver around an object', function () {
  it('receives every field, and falls back from one to the other', async function () {
    const kFirst = token<string>(Symbol('first'))
    const kSecond = token<string>(Symbol('second'))
    bindResolver(kTestResolver, (ctx, next) => {
      const fields = next(ctx) as () => { first?: string; second?: string }

      return () => {
        const { first, second } = fields()

        return first ?? second
      }
    })

    class Holder {
      constructor(readonly dep: unknown) {}
    }

    const object = $i.object({ first: $i.optional(kFirst), second: $i.optional(kSecond) })
    const di = new CaffeineIoC({ decorators: false })
    di.bind(kSecond, t => t.toValue('second'))
    di.bind(Holder, t => t.toSelf([defineInjection({ resolvers: [{ name: kTestResolver }, ...object.resolvers!] })]))
    await di.init()

    expect(di.get(Holder).dep).toBe('second')
  })
})

describe('wrapBinding() in a resolver', function () {
  class Dependency {}

  class Consumer {
    constructor(readonly dep: Dependency) {}
  }

  it.each(['before', 'after'])('resolves a dependency registered %s its consumer', async function (order) {
    bindResolver(
      kTestResolver,
      ctx => {
        const dependency = ctx.container.wrapBinding(ctx.bindings[0])

        return () => dependency.get()
      },
      { terminal: true },
    )
    const di = new CaffeineIoC({ decorators: false })
    const bindings = [
      () => di.bind(Dependency, t => t.toSelf()),
      () =>
        di.bind(Consumer, t =>
          t.toSelf([defineInjection<Dependency>({ key: Dependency, resolvers: [{ name: kTestResolver }] })]),
        ),
    ]
    for (const bind of order === 'before' ? bindings : bindings.reverse()) {
      bind()
    }
    await di.init()

    expect(di.get(Consumer).dep).toBe(di.get(Dependency))
  })
})

describe('providerResolverFactory — missing binding (L-2)', function () {
  it('should report the missing target of a provider at init(), before anything calls get()', async function () {
    const kMissing = token<Record<string, unknown>>(Symbol('missing-l2'))

    class Consumer {
      constructor(readonly dep: unknown) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(Consumer, t => t.toSelf([$i.provide(kMissing)]))

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrNoResolutionForKey)],
    })
  })

  it('should return a Provider whose get() is undefined when $i.provide() target is optional and missing', async function () {
    const kMissing = token<Record<string, unknown>>(Symbol('missing-optional-l2'))

    class OptConsumer {
      constructor(readonly dep: unknown) {}
    }

    const di = new CaffeineIoC({ decorators: false })
    di.bind(OptConsumer, t => t.toSelf([$i.optional($i.provide(kMissing))]))
    await di.init()

    const inst = di.get(OptConsumer)
    expect(inst.dep).toBeDefined()
    expect((inst.dep as { get: () => unknown }).get()).toBeUndefined()
  })
})

describe('defaultResolverFactory', function () {
  it('should return undefined for optional missing dependencies', function () {
    const di = new CaffeineIoC({ decorators: false })
    const kMissing = token<Record<string, unknown>>(Symbol('resolver-missing-optional'))

    const resolver = compileChain({
      container: di,
      descriptor: $i.optional(kMissing),
      key: token<Record<string, unknown>>('consumer'),
      kind: 'constructor',
      member: 'miss',
      index: 0,
    })

    expect(resolver()).toBeUndefined()
  })

  it('should resolve all bindings for multiple injection', async function () {
    const kShared = token<Record<string, unknown>>(Symbol('resolver-shared-multi'))
    const di = new CaffeineIoC({ decorators: false })

    di.bind(token<string>('a'), t => t.toValue('one').names(kShared))
    di.bind(token<string>('b'), t => t.toValue('two').names(kShared))
    await di.init()

    const resolver = compileChain({
      container: di,
      descriptor: $i.allOf(kShared),
      key: token<Record<string, unknown>>('consumer'),
      kind: 'constructor',
      member: 'm',
      index: 0,
    })

    expect(resolver()).toEqual(['one', 'two'])
  })
})

describe('custom resolver end-to-end', function () {
  it('resolves using a registered factory', async function () {
    bindResolver(kTestResolver, () => () => sentinel, { terminal: true })

    const di = new CaffeineIoC({ decorators: false })
    di.bind(CustomConsumer, t => t.toSelf([{ resolvers: [{ name: kTestResolver }] } as never]))
    await di.init()

    expect(di.get(CustomConsumer)!.dep).toBe(sentinel)
  })

  it('throws ErrUnknownResolver when resolver name is not registered', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(UnknownResolverConsumer, t => t.toSelf([{ resolvers: [{ name: Symbol('no-such-resolver') }] } as never]))

    await expect(di.init()).rejects.toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrUnknownResolver)],
    })
  })
})
