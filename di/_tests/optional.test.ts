import { describe, it, expect } from 'vitest'

import { CaffeineIoC } from '../container.js'
import { Injectable } from '../decorators/injectable.js'
import { Lazy } from '../decorators/lazy.js'
import { Profile } from '../decorators/profile.js'
import { ErrNoResolutionForKey, ErrNoUniqueInjectionForKey } from '../errors.js'
import { $i } from '../injection.js'
import { token } from '../key.js'

describe('Optional Injections', function () {
  describe('with no default values', function () {
    class Repo {}

    interface Service {
      run(): void
    }

    @Injectable([$i.optional(Repo)])
    class OptSvc {
      constructor(readonly repo?: Repo) {}
    }

    @Injectable([Repo])
    @Profile('opt-non-optional')
    @Lazy()
    class NonSvc {
      constructor(readonly repo?: Repo) {}
    }

    @Injectable([$i.optional(token<Service>('service'))])
    class Ctrl {
      constructor(readonly service?: Service) {}
    }

    it('should inject undefined values when dependency cannot be resolved and is marked as optional', async function () {
      const di = new CaffeineIoC()
      await di.init()
      const svc = di.get(OptSvc)
      const ctrl = di.get(Ctrl)

      expect(svc.repo).toBeUndefined()
      expect(svc.repo).not.toBe(null)
      expect(ctrl.service).toBeUndefined()
      expect(ctrl.service).not.toBe(null)
    })

    it('should throw at init when a non-optional injection has no binding', async function () {
      const di = new CaffeineIoC({ profiles: ['opt-non-optional'] })
      await expect(di.init()).rejects.toMatchObject({
        code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
        errors: [expect.any(ErrNoResolutionForKey)],
      })
    })
  })

  describe('with default values', function () {
    const kVal = token<string>(Symbol('test'))

    class Dep {
      constructor(readonly value: string) {}
    }

    @Injectable()
    class Reg {}

    @Injectable([$i.optional(kVal)])
    class OptStr {
      constructor(readonly value: string = 'optional') {}
    }

    @Injectable([Reg, $i.optional(Dep)])
    class Test {
      constructor(
        readonly reg: Reg,
        readonly dep: Dep = new Dep('default value'),
      ) {}
    }

    it('should keep the optional value', async function () {
      const di = new CaffeineIoC()
      await di.init()
      const optStr = di.get(OptStr)
      const test = di.get(Test)

      expect(optStr.value).toEqual('optional')
      expect(test.reg).toBeInstanceOf(Reg)
      expect(test.dep).toBeInstanceOf(Dep)
      expect(test.dep.value).toEqual('default value')
    })
  })
})

describe('container.getOptional()', function () {
  it('should return the instance when the key is registered', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('svc'), t => t.toValue('hello'))
    await di.init()

    expect(di.getOptional(token<Record<string, unknown>>('svc'))).toBe('hello')
  })

  it('should return undefined when the key is not registered', async function () {
    const di = new CaffeineIoC({ decorators: false })
    await di.init()

    expect(di.getOptional(token<Record<string, unknown>>('nonexistent'))).toBeUndefined()
  })

  it('should return the primary instance when multiple bindings share a key', async function () {
    const kSvc = token<Record<string, unknown>>(Symbol('opt-primary'))

    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('primary-val'), t => t.toValue('primary').names(kSvc).primary())
    di.bind(token<string>('secondary-val'), t => t.toValue('secondary').names(kSvc))
    await di.init()

    expect(di.getOptional(kSvc)).toBe('primary')
  })

  it('should throw ErrNoUniqueInjectionForKey when multiple bindings exist without a primary', async function () {
    const kSvc = token<Record<string, unknown>>(Symbol('opt-ambig'))

    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<string>('val-a'), t => t.toValue('alpha').names(kSvc))
    di.bind(token<string>('val-b'), t => t.toValue('bravo').names(kSvc))
    await di.init()

    expect(() => di.getOptional(kSvc)).toThrow(ErrNoUniqueInjectionForKey)
  })
})
