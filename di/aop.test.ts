import { describe, expect, it, vi } from 'vitest'

import { createAnnotation } from './annotations.js'
import { $aop, type JoinPoint, type MethodAspect, type Pointcut } from './aop.js'
import type { BindingSpec } from './binding_spec.js'
import { CaffeineIoC } from './container.js'
import { Configuration } from './decorators/configuration.js'
import { Profile } from './decorators/profile.js'
import { Provides } from './decorators/provides.js'
import { ErrInvalidAspect } from './errors.js'
import { $i } from './injection.js'
import { type InjectionToken, token } from './key.js'
import { Scopes } from './scope.js'

// An aspect that records each call it advises, by the method's name or by its own `name` when it has one.
function recorder(log: Array<string | symbol>, name?: string): new () => MethodAspect {
  return class implements MethodAspect {
    before(jp: JoinPoint) {
      log.push(name ?? jp.methodName)
    }
  }
}

// Resolves `cls`, or `value` bound under it, in a container whose one aspect records every call it advises, so a test
// reads what was advised from `calls` alone.
async function woven<T extends object>(cls: new () => T, pointcut: Pointcut = $aop.forClass(cls), value?: T) {
  const calls: Array<string | symbol> = []
  const di = new CaffeineIoC({ decorators: false })
  di.bind(cls, t => (value === undefined ? t.toSelf() : t.toValue(value)))
  di.aspect(recorder(calls), t => t.toSelf().pointcuts(pointcut))
  await di.init()
  return { instance: di.get(cls), calls, di }
}

const locks: Array<[string, (instance: object) => void]> = [
  ['an extensible instance', () => undefined],
  ['a frozen instance', instance => Object.freeze(instance)],
  ['a sealed instance', instance => Object.seal(instance)],
]

// An aspect intercepts method calls. Resolving an instance must not run anything else on it, and every member the
// aspect does not advise must behave as it does on an instance the container never touched.
describe('weaving an aspect into an instance', () => {
  describe('accessors', () => {
    // A getter that needs a later lifecycle phase, or throws until first use, would otherwise stop start-up.
    it('never runs a getter while resolving, so one that throws does not stop start-up', async () => {
      class Service {
        get value(): string {
          throw new Error('getter must not run while resolving')
        }

        ping(): string {
          return 'pong'
        }
      }

      const { instance, calls } = await woven(Service)

      expect(instance.ping()).toBe('pong')
      expect(calls).toEqual(['ping'])
    })

    it('runs a getter only when it is read, and returns the live value', async () => {
      let reads = 0
      class Counter {
        state = 1

        get value(): number {
          reads++
          return this.state
        }
      }

      const { instance } = await woven(Counter)
      expect(reads).toBe(0)

      expect(instance.value).toBe(1)
      instance.state = 2
      expect(instance.value).toBe(2)
      expect(reads).toBe(2)
    })

    // A getter/setter pair that holds a callback is an accessor: it must not turn into a plain value at resolve time.
    it('keeps a getter/setter pair an accessor, so an assignment still runs the setter', async () => {
      const assigned: Array<() => string> = []
      class Emitter {
        #listener: () => string = () => 'first'

        get listener(): () => string {
          return this.#listener
        }

        set listener(fn: () => string) {
          assigned.push(fn)
          this.#listener = fn
        }
      }

      const { instance, calls } = await woven(Emitter)
      const second = () => 'second'
      instance.listener = second

      expect(assigned).toEqual([second])
      expect(instance.listener).toBe(second)
      expect(instance.listener()).toBe('second')
      expect(Object.hasOwn(instance, 'listener')).toBe(false)
      expect(calls).toEqual([])
    })

    it('keeps a setter-only accessor working', async () => {
      const levels: string[] = []
      class Logger {
        set level(level: string) {
          levels.push(level)
        }
      }

      const { instance } = await woven(Logger)
      instance.level = 'debug'

      expect(levels).toEqual(['debug'])
      expect(Object.hasOwn(instance, 'level')).toBe(false)
    })

    // A pointcut names methods. A function a getter hands out is not a method of the class, and wrapping it would freeze
    // the value the getter returned at resolve time.
    it('does not advise a function a getter returns, even when a pointcut names the getter', async () => {
      let version = 1
      class Router {
        get handler(): () => number {
          const current = version
          return () => current
        }
      }

      const { instance, calls } = await woven(Router, $aop.forClass(Router, 'handler'))
      version = 2

      expect(instance.handler()).toBe(2)
      expect(calls).toEqual([])
    })

    it('neither weaves nor reads static members', async () => {
      let reads = 0
      class Settings {
        static get defaults(): string {
          reads++
          return 'defaults'
        }

        static load(): string {
          return 'loaded'
        }

        read(): string {
          return 'read'
        }
      }
      const load = Settings.load

      const { calls } = await woven(Settings)

      expect(reads).toBe(0)
      expect(Settings.load).toBe(load)
      expect(Settings.load()).toBe('loaded')
      expect(calls).toEqual([])
    })
  })

  describe('methods', () => {
    it('advises sync, async, generator and async generator methods once per call, returning what each returns', async () => {
      class Kinds {
        sync(): number {
          return 1
        }

        async async(): Promise<number> {
          return 2
        }

        *gen(): Generator<number> {
          yield 3
          yield 4
        }

        async *agen(): AsyncGenerator<number> {
          yield 5
          yield 6
        }
      }

      const { instance, calls } = await woven(Kinds)
      const collected: number[] = []
      for await (const n of instance.agen()) {
        collected.push(n)
      }

      expect(instance.sync()).toBe(1)
      expect(await instance.async()).toBe(2)
      expect([...instance.gen()]).toEqual([3, 4])
      expect(collected).toEqual([5, 6])
      expect(calls).toEqual(['agen', 'sync', 'async', 'gen'])
    })

    // A promise subclass carries methods of its own, such as a way to cancel: a new promise in its place would drop them.
    it('returns the very promise an aspect with only around returns', async () => {
      class Cancellable<T> extends Promise<T> {
        readonly cancel = vi.fn()
      }
      const made = new Cancellable<number>(resolve => resolve(1))
      class Source {
        load(): Cancellable<number> {
          return made
        }
      }
      class Around implements MethodAspect {
        around(jp: JoinPoint) {
          return jp.proceed()
        }
      }
      const di = new CaffeineIoC({ decorators: false })
      di.bind(Source, t => t.toSelf())
      di.aspect(Around, t => t.toSelf().pointcuts($aop.forClass(Source)))
      await di.init()

      const result = di.get(Source).load()
      result.cancel()

      expect(result).toBe(made)
      expect(made.cancel).toHaveBeenCalledTimes(1)
      expect(await result).toBe(1)
    })

    // `super.m()` reaches the base method directly, not through the instance, so it is not advised a second time.
    it('advises an override that calls super once', async () => {
      class Base {
        describe(): string {
          return 'base'
        }
      }
      class Child extends Base {
        override describe(): string {
          return `child of ${super.describe()}`
        }
      }

      const { instance, calls } = await woven(Child)

      expect(instance.describe()).toBe('child of base')
      expect(calls).toEqual(['describe'])
    })

    it('advises a method bound in the constructor, also when it is called detached', async () => {
      class Clicker {
        clicks = 0

        constructor() {
          this.click = this.click.bind(this)
        }

        click(): number {
          return ++this.clicks
        }
      }

      const { instance, calls } = await woven(Clicker)
      const detached = instance.click

      expect(detached()).toBe(1)
      expect(instance.clicks).toBe(1)
      expect(calls).toEqual(['click'])
    })

    // A class pointcut covers what the class declares. An arrow function field belongs to each instance, so only a
    // pointcut that names it advises it.
    it('advises an arrow function field only when a pointcut names it', async () => {
      class Handler {
        handle = (): string => 'handled'
      }

      const byClass = await woven(Handler)
      const byName = await woven(Handler, $aop.forClass(Handler, 'handle'))

      expect(byClass.instance.handle()).toBe('handled')
      expect(byClass.calls).toEqual([])
      expect(byName.instance.handle()).toBe('handled')
      expect(byName.calls).toEqual(['handle'])
    })

    // A method that can be neither replaced nor proxied cannot be advised: resolving must say so rather than fail with
    // a raw TypeError or leave the method running without its advice.
    it('refuses an own method that is neither writable nor configurable', async () => {
      class Locked {
        constructor() {
          Object.defineProperty(this, 'ping', { value: () => 'pong', writable: false, configurable: false })
        }
      }

      const error = await woven(Locked, $aop.forClass(Locked, 'ping')).catch((reason: unknown) => reason)

      expect(error).toBeInstanceOf(ErrInvalidAspect)
      expect((error as ErrInvalidAspect).code).toBe('ERR_INVALID_ASPECT')
      expect((error as Error).message.split('\n').slice(0, 5)).toEqual([
        'Cannot weave "Locked.ping": its own "ping" is neither writable nor configurable, so no advice can replace it',
        'Possible Solutions:',
        '  - Declare "ping" only as a method of "Locked", without binding or defining it on each instance',
        '  - Keep the own "ping" writable or configurable: do not freeze the instance, or define it with writable: true',
        '  - Leave "ping" out of the pointcut that matches "Locked"',
      ])
    })

    // Every method is checked before any is replaced: an instance the application holds, such as a bound value, is not
    // left half woven by a refusal.
    it('leaves a refused instance as it was', async () => {
      class Mixed {
        constructor() {
          Object.defineProperty(this, 'locked', { value: () => 'locked', writable: false, configurable: false })
        }

        first(): string {
          return 'first'
        }
      }
      const value = new Mixed()

      const error = await woven(Mixed, $aop.forClass(Mixed, ['first', 'locked']), value).catch(
        (reason: unknown) => reason,
      )

      expect((error as Error).message.split('\n')[0]).toBe(
        'Cannot weave "Mixed.locked": its own "locked" is neither writable nor configurable, so no advice can replace it',
      )
      expect(Object.hasOwn(value, 'first')).toBe(false)
    })

    it.each(locks)(
      'reaches a prototype method patched after resolution on %s, and keeps advising it',
      async (_, lock) => {
        class Plain {
          constructor() {
            lock(this)
          }

          ping(): string {
            return 'original'
          }
        }

        const { instance, calls } = await woven(Plain)
        expect(instance.ping()).toBe('original')
        Plain.prototype.ping = () => 'patched'

        expect(instance.ping()).toBe('patched')
        expect(instance.ping).toBe(instance.ping)
        expect(calls).toEqual(['ping', 'ping'])
      },
    )

    // A test spies on a method after the container resolved its instance; the spy must see the call.
    it.each(locks)('lets a spy on the prototype, set after resolution on %s, see the call', async (_, lock) => {
      class Plain {
        constructor() {
          lock(this)
        }

        ping(): string {
          return 'pong'
        }
      }

      const { instance, calls } = await woven(Plain)
      expect(instance.ping()).toBe('pong')
      const spy = vi.spyOn(Plain.prototype, 'ping')

      expect(instance.ping()).toBe('pong')
      expect(spy).toHaveBeenCalledTimes(1)
      expect(calls).toEqual(['ping', 'ping'])
    })

    it('lets a spy on the instance, set after resolution, see the call while the advice still runs', async () => {
      class Plain {
        ping(): string {
          return 'pong'
        }
      }

      const { instance, calls } = await woven(Plain)
      const spy = vi.spyOn(instance, 'ping')

      expect(instance.ping()).toBe('pong')
      expect(spy).toHaveBeenCalledTimes(1)
      expect(calls).toEqual(['ping'])
    })

    it('leaves a method no pointcut matches as the class declares it', async () => {
      class Pair {
        advised(): string {
          return 'advised'
        }

        other(): string {
          return 'other'
        }
      }

      const { instance } = await woven(Pair, $aop.forClass(Pair, 'advised'))

      expect(instance.other).toBe(Pair.prototype.other)
      expect(Object.hasOwn(instance, 'other')).toBe(false)
    })
  })

  describe('the instance', () => {
    it('proxies a frozen or sealed instance without running its getter', async () => {
      for (const lock of [Object.freeze, Object.seal]) {
        let reads = 0
        class Closed {
          readonly label = 'closed'

          constructor() {
            lock(this)
          }

          get value(): string {
            reads++
            return this.label
          }

          ping(): string {
            return this.label
          }
        }

        const { instance, calls } = await woven(Closed)
        expect(reads).toBe(0)

        expect(instance.ping()).toBe('closed')
        expect(instance.value).toBe('closed')
        expect(reads).toBe(1)
        expect(calls).toEqual(['ping'])
      }
    })

    // Serializing, logging and comparing an instance must not change because an aspect advises it.
    it('lists the same keys and serializes the same as an instance never woven', async () => {
      class Account {
        id = 'acc-1'
        balance = 10

        constructor() {
          this.deposit = this.deposit.bind(this)
        }

        deposit(amount: number): number {
          this.balance += amount
          return this.balance
        }

        describe(): string {
          return this.id
        }
      }

      const { instance } = await woven(Account)
      const plain = new Account()
      const forIn = (o: object) => {
        const keys: string[] = []
        for (const key in o) {
          keys.push(key)
        }
        return keys
      }

      expect(Object.keys(instance)).toEqual(Object.keys(plain))
      expect(forIn(instance)).toEqual(forIn(plain))
      expect(JSON.stringify(instance)).toBe(JSON.stringify(plain))
    })

    it('advises a singleton once per call however often it is resolved', async () => {
      class Single {
        ping(): string {
          return 'pong'
        }
      }

      const { di, calls } = await woven(Single)

      for (let i = 0; i < 3; i++) {
        expect(di.get(Single).ping()).toBe('pong')
      }

      expect(di.get(Single)).toBe(di.get(Single))
      expect(calls).toEqual(['ping', 'ping', 'ping'])
    })

    // Documented on MethodAspect: an instance is woven once, by the first container that resolves it.
    it('runs the aspects of the first container that resolved an instance two containers share', async () => {
      class Shared {
        ping(): string {
          return 'pong'
        }
      }
      const shared = new Shared()
      const log: Array<string | symbol> = []

      const containers = ['first', 'second'].map(name => {
        const di = new CaffeineIoC({ decorators: false })
        di.bind(Shared, t => t.toValue(shared))
        di.aspect(recorder(log, name), t => t.toSelf().pointcuts($aop.forClass(Shared)))
        return di
      })
      for (const di of containers) {
        await di.init()
      }

      expect(containers.map(di => di.get(Shared).ping())).toEqual(['pong', 'pong'])
      expect(log).toEqual(['first', 'first'])
    })
  })
})

// A reset aspect is a new instance: an instance created after the reset runs it, not the one the reset destroyed, which
// may hold what was closed with it.
describe('after its aspect is reset', () => {
  class Service {
    ping(): string {
      return 'pong'
    }
  }

  // Records the aspect instance that advised each call.
  function container(lifetime: typeof Scopes.SINGLETON) {
    const ran: object[] = []
    class Recorder implements MethodAspect {
      before() {
        ran.push(this)
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Service, t => t.toSelf().lifetime(lifetime))
    di.aspect(Recorder, t => t.toSelf().pointcuts($aop.forClass(Service)))
    return { di, ran, Recorder }
  }

  it('runs the rebuilt aspect in an instance created after a bulk reset', async () => {
    const { di, ran, Recorder } = container(Scopes.SINGLETON)
    await di.init()
    di.get(Service).ping()
    const first = di.get(Recorder)

    await di.resetInstances()
    di.get(Service).ping()

    expect(di.get(Recorder)).not.toBe(first)
    expect(ran).toHaveLength(2)
    expect(ran[0]).toBe(first)
    expect(ran[1]).toBe(di.get(Recorder))
  })

  it('runs the rebuilt aspect in a transient instance created after resetInstance(aspect)', async () => {
    const { di, ran, Recorder } = container(Scopes.TRANSIENT)
    await di.init()
    const before = di.get(Service)
    const first = di.get(Recorder)

    await di.resetInstance(Recorder)
    di.get(Service).ping()
    before.ping()

    expect(di.get(Recorder)).not.toBe(first)
    expect(ran).toHaveLength(2)
    expect(ran[0]).toBe(di.get(Recorder))
    expect(ran[1]).toBe(first)
  })
})

// The container builds a class it is bound to. Any other instance is supplied: by a function, by a `@Provides` method or
// as a value. Its binding may name a base of its class, or none, so its own annotations are read from the instance.
describe('an instance the container did not build', () => {
  const Audited = createAnnotation.on('method')()
  const Marked = createAnnotation.on('method')()

  class Payments {
    @Audited()
    charge(): string {
      return 'charged'
    }
  }

  // Records `Class.method` for each call an aspect advises, whatever it is built from.
  function audit(di: CaffeineIoC, pointcut: Pointcut = $aop.annotatedWith(Audited)): string[] {
    const seen: string[] = []
    class Audit implements MethodAspect {
      around(jp: JoinPoint) {
        seen.push(`${jp.ctor.name}.${String(jp.methodName)}`)
        return jp.proceed(...jp.args)
      }
    }
    di.aspect(Audit, t => t.toSelf().pointcuts(pointcut).order(0))
    return seen
  }

  const container = () => new CaffeineIoC({ decorators: false })
  const kPayments = token<Payments>('payments')

  const ways: Array<[string, (t: BindingSpec<Payments>) => unknown]> = [
    ['toFunction', t => t.toFunction(() => new Payments())],
    ['toFactory', t => t.toFactory(() => new Payments())],
    ['toValue', t => t.toValue(new Payments())],
    ['toAsyncFactory', t => t.toAsyncFactory(async () => new Payments())],
  ]

  describe('advised by the annotations of its own class', () => {
    it.each(ways)('advises a class bound under itself with %s, once per call', async (_way, supply) => {
      const di = container()
      di.bind(Payments, supply)
      const seen = audit(di)
      await di.init()

      expect(di.get(Payments).charge()).toBe('charged')
      expect(seen).toEqual(['Payments.charge'])
    })

    it.each(ways)('advises a class bound under a token with %s, once per call', async (_way, supply) => {
      const di = container()
      di.bind(kPayments, supply)
      const seen = audit(di)
      await di.init()

      expect(di.get(kPayments).charge()).toBe('charged')
      expect(seen).toEqual(['Payments.charge'])
    })

    it('advises a subclass that inherits the annotation', async () => {
      class Refundable extends Payments {}
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Refundable()))
      const seen = audit(di)
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['Refundable.charge'])
    })

    it('advises each class a factory returns in turn', async () => {
      class Transfers {
        @Audited()
        charge(): string {
          return 'transferred'
        }
      }
      let turn = 0
      const di = container()
      di.bind(kPayments, t =>
        t.toFunction(() => (turn++ % 2 === 0 ? new Payments() : new Transfers())).lifetime(Scopes.TRANSIENT),
      )
      const seen = audit(di)
      await di.init()

      expect([di.get(kPayments), di.get(kPayments), di.get(kPayments)].map(p => p.charge())).toEqual([
        'charged',
        'transferred',
        'charged',
      ])
      expect(seen).toEqual(['Payments.charge', 'Transfers.charge', 'Payments.charge'])
    })

    it('advises an instance bound under a token with $aop.forClass', async () => {
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      const seen = audit(di, $aop.forClass(Payments))
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['Payments.charge'])
    })

    it('advises every method of a class annotated as a whole', async () => {
      const Watched = createAnnotation.on('class', 'method')()
      @Watched()
      class Ledger {
        write(): void {}
      }
      class Journal extends Ledger {
        read(): void {}
      }
      const kLedger = token<Journal>('ledger')
      const di = container()
      di.bind(kLedger, t => t.toFunction(() => new Journal()))
      const seen = audit(di, $aop.annotatedWith(Watched))
      await di.init()

      di.get(kLedger).write()
      di.get(kLedger).read()

      expect(seen).toEqual(['Journal.write', 'Journal.read'])
    })

    it('refuses an annotated method the instance locked, rather than leave it unadvised', async () => {
      class Locked extends Payments {
        constructor() {
          super()
          Object.defineProperty(this, 'charge', { value: () => 'own' })
        }
      }
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Locked()))
      audit(di)

      await expect(di.init()).rejects.toBeInstanceOf(ErrInvalidAspect)
    })

    it('runs the aspects its class asks for in their order', async () => {
      const seen: string[] = []
      const named = (name: string) =>
        class implements MethodAspect {
          before() {
            seen.push(name)
          }
        }
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      di.aspect(named('second'), t => t.toSelf().pointcuts($aop.annotatedWith(Audited)).order(2))
      di.aspect(named('first'), t => t.toSelf().pointcuts($aop.annotatedWith(Audited)).order(1))
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['first', 'second'])
    })

    it('tests a pointcut that lists its annotations once per class, not once per instance', async () => {
      const tested: unknown[] = []
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()).lifetime(Scopes.TRANSIENT))
      audit(di, {
        ...$aop.pointcut((_descriptor, cls) => {
          tested.push(cls)
          return cls === Payments
        }),
        annotations: [Audited],
      })
      await di.init()
      tested.length = 0

      for (let i = 0; i < 3; i++) {
        di.get(kPayments)
      }

      expect(tested).toEqual([Payments])
    })

    it('does not test a class that carries none of the annotations a pointcut lists', async () => {
      class Ledger {
        @Marked()
        write(): void {}
      }
      const kLedger = token<Ledger>('ledger')
      const di = container()
      di.bind(kLedger, t => t.toFunction(() => new Ledger()))
      const seen = audit(di, { ...$aop.pointcut((_descriptor, cls) => cls === Ledger), annotations: [Audited] })
      await di.init()

      di.get(kLedger).write()

      expect(seen).toEqual([])
    })

    // A pointcut refuses a class it cannot protect. Remembered as "nothing to weave", the next instance would run bare.
    // As for a class a binding names: the order of the aspects decides which runs first, not which is asked first.
    it('fails with the error of the pointcut registered first when two refuse its class', async () => {
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()).lifetime(Scopes.TRANSIENT))
      const errors = [2, 1].map(order => {
        const refused = new Error(`refused by the aspect of order ${order}`)
        const refuse = $aop.pointcut((_descriptor, cls) => {
          if (cls === Payments) {
            throw refused
          }
          return false
        })
        di.aspect(recorder([]), t =>
          t
            .toSelf()
            .pointcuts({ ...refuse, annotations: [Audited] })
            .order(order),
        )
        return refused
      })
      await di.init()

      let error: unknown
      try {
        di.get(kPayments)
      } catch (reason) {
        error = reason
      }

      expect(error).toBe(errors[0])
    })

    it('refuses every instance a pointcut throws for, not only the first', async () => {
      const refusal = new Error('refused')
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()).lifetime(Scopes.TRANSIENT))
      audit(di, {
        ...$aop.pointcut((_descriptor, cls) => {
          if (cls === Payments) {
            throw refusal
          }
          return false
        }),
        annotations: [Audited],
      })
      await di.init()

      const outcomes = [0, 1].map(() => {
        try {
          return di.get(kPayments)
        } catch (error) {
          return error
        }
      })

      expect(outcomes[0]).toBe(refusal)
      expect(outcomes[1]).toBe(refusal)
    })
  })

  // The class the container builds, whose aspects are resolved with it.
  it('refuses every instance of a class whose method predicate throws, not only the first', async () => {
    const refusal = new Error('refused')
    const di = container()
    di.bind(Payments, t => t.toSelf().lifetime(Scopes.TRANSIENT))
    audit(
      di,
      $aop.forClass(Payments, () => {
        throw refusal
      }),
    )
    await di.init()

    expect(() => di.get(Payments)).toThrow(refusal)
    expect(() => di.get(Payments)).toThrow(refusal)
  })

  describe('added to what the class its binding names asks for', () => {
    class Gateway {
      @Audited()
      charge(): string {
        return 'charged'
      }
    }
    class PlainStripe extends Gateway {}
    class Stripe extends Gateway {
      @Audited()
      capture(): string {
        return 'captured'
      }
    }

    @Configuration()
    @Profile('aop-supplied-plain')
    class PlainConfig {
      @Provides(Gateway)
      gateway(): Gateway {
        return new PlainStripe()
      }
    }
    void PlainConfig

    @Configuration()
    @Profile('aop-supplied-annotated')
    class AnnotatedConfig {
      @Provides(Gateway)
      gateway(): Gateway {
        return new Stripe()
      }
    }
    void AnnotatedConfig

    it('keeps the join point of a method the named class annotates', async () => {
      const di = new CaffeineIoC({ profiles: ['aop-supplied-plain'] })
      const seen = audit(di)
      await di.init()

      di.get(Gateway).charge()

      expect(seen).toEqual(['Gateway.charge'])
    })

    it('adds the methods only the instance’s class annotates', async () => {
      const di = new CaffeineIoC({ profiles: ['aop-supplied-annotated'] })
      const seen = audit(di)
      await di.init()

      const gateway = di.get(Gateway) as Stripe
      gateway.charge()
      gateway.capture()

      expect(seen).toEqual(['Gateway.charge', 'Stripe.capture'])
    })

    it('runs added aspects in their order among the others', async () => {
      class Base {
        @Audited()
        run(): void {}
      }
      class Extended extends Base {
        @Marked()
        override run(): void {}
      }
      const order: string[] = []
      const named = (name: string) =>
        class implements MethodAspect {
          before() {
            order.push(name)
          }
        }
      const di = container()
      di.bind(Base, t => t.toFunction(() => new Extended()))
      di.aspect(named('third'), t => t.toSelf().pointcuts($aop.forClass(Base)).order(3))
      di.aspect(named('first'), t => t.toSelf().pointcuts($aop.annotatedWith(Marked)).order(1))
      di.aspect(named('second'), t => t.toSelf().pointcuts($aop.annotatedWith(Audited)).order(2))
      await di.init()

      di.get(Base).run()

      expect(order).toEqual(['first', 'second', 'third'])
    })

    it('advises once with an aspect that lists both classes', async () => {
      const seen: string[] = []
      class Guard implements MethodAspect {
        before(jp: JoinPoint) {
          seen.push(String(jp.methodName))
        }
      }
      const di = container()
      di.bind(Gateway, t => t.toFunction(() => new Stripe()))
      di.aspect(Guard, t => t.toSelf().pointcuts($aop.forClass(Gateway), $aop.forClass(Stripe)))
      await di.init()

      ;(di.get(Gateway) as Stripe).charge()

      expect(seen).toEqual(['charge'])
    })

    it('names the class in the join point of $aop.forClass on a factory binding', async () => {
      const di = container()
      di.bind(Gateway, t => t.toFunction(() => new Gateway()))
      const seen = audit(di, $aop.forClass(Gateway))
      await di.init()

      di.get(Gateway).charge()

      expect(seen).toEqual(['Gateway.charge'])
    })
  })

  describe('selected by more than one pointcut of an aspect', () => {
    class Sealed extends Payments {
      constructor() {
        super()
        Object.freeze(this)
      }
    }
    class Ledger extends Payments {
      close(): void {}
    }
    const kLedger = token<Ledger>('ledger')
    const twice = [$aop.forClass(Payments, 'charge'), $aop.annotatedWith(Audited)] as const

    it.each<[string, InjectionToken<Payments>, (t: BindingSpec<Payments>) => unknown]>([
      ['a class the container builds', Payments, t => t.toClass(Payments)],
      ['a function under its class', Payments, t => t.toFunction(() => new Payments())],
      ['a function under a token', kPayments, t => t.toFunction(() => new Payments())],
    ])('is advised once: %s', async (_way, key, bind) => {
      const seen: Array<string | symbol> = []
      const di = container()
      di.bind(key, t => void bind(t as BindingSpec<Payments>))
      di.aspect(recorder(seen), t => t.toSelf().pointcuts(...twice))
      await di.init()

      di.get(key).charge()

      expect(seen).toEqual(['charge'])
    })

    it.each<[string, InjectionToken<Ledger>, (t: BindingSpec<Ledger>) => unknown]>([
      ['a class the container builds', Ledger, t => t.toClass(Ledger)],
      ['a function under a token', kLedger, t => t.toFunction(() => new Ledger())],
    ])('is advised on each method that only one of them selects: %s', async (_way, key, bind) => {
      const seen: Array<string | symbol> = []
      const di = container()
      di.bind(key, t => void bind(t as BindingSpec<Ledger>))
      di.aspect(recorder(seen), t => t.toSelf().pointcuts($aop.forClass(Ledger, 'close'), $aop.annotatedWith(Audited)))
      await di.init()

      di.get(key).charge()
      di.get(key).close()

      expect(seen).toEqual(['charge', 'close'])
    })

    it('is advised once when it is frozen, and wrapped instead', async () => {
      const seen: Array<string | symbol> = []
      const di = container()
      di.bind(Sealed, t => t.toSelf())
      di.aspect(recorder(seen), t => t.toSelf().pointcuts($aop.forClass(Sealed, 'charge'), $aop.annotatedWith(Audited)))
      await di.init()

      di.get(Sealed).charge()

      expect(seen).toEqual(['charge'])
    })

    it('keeps its aspects in the order they were registered', async () => {
      const seen: Array<string | symbol> = []
      const di = container()
      di.bind(Payments, t => t.toSelf())
      di.aspect(recorder(seen, 'first'), t => t.toSelf().pointcuts(...twice))
      di.aspect(recorder(seen, 'second'), t => t.toSelf().pointcuts($aop.annotatedWith(Audited)))
      await di.init()

      di.get(Payments).charge()

      expect(seen).toEqual(['first', 'second'])
    })
  })

  describe('reached through more than one binding', () => {
    it('advises a class bound twice once per call', async () => {
      const kSecond = token<Payments>('second')
      const di = container()
      di.bind(kPayments, t => t.toClass(Payments))
      di.bind(kSecond, t => t.toClass(Payments))
      const seen = audit(di)
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['Payments.charge'])
    })

    it('starts and advises once when a class has a factory and a token its class', async () => {
      const di = container()
      di.bind(kPayments, t => t.toClass(Payments))
      di.bind(Payments, t => t.toFunction(() => new Payments()))
      const seen = audit(di)
      await di.init()

      di.get(Payments).charge()

      expect(seen).toEqual(['Payments.charge'])
    })

    it('advises an instance once when a token hands on that of a class', async () => {
      const di = container()
      di.bind(Payments, t => t.toFunction(() => new Payments()))
      di.bind(kPayments, t => t.toFunction(payments => payments, [Payments]))
      const seen = audit(di)
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['Payments.charge'])
    })

    it('advises once a class that freezes itself when a token hands it on', async () => {
      class Sealed extends Payments {
        constructor() {
          super()
          Object.freeze(this)
        }
      }
      const di = container()
      di.bind(Sealed, t => t.toSelf())
      di.bind(kPayments, t => t.toFunction(sealed => sealed, [Sealed]))
      const seen = audit(di)
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['Sealed.charge'])
    })

    // The token resolves first and is advised by annotation alone; what the class key asks for must still join.
    // What a function hands on is then a stand-in: reading it would resolve the class, which here waits for the token.
    it('starts when a token hands on a deferred class that is injected with that token', async () => {
      class Orders extends Payments {
        constructor(readonly gateway: { charge(): string }) {
          super()
        }
      }
      const kGateway = token<Payments>('gateway')
      const di = container()
      di.bind(Orders, t => t.toSelf([kGateway]))
      di.bind(kGateway, t => t.toFunction((orders: Payments) => orders, [$i.defer(() => Orders)]))
      const seen = audit(di)
      await di.init()

      expect(di.get(kGateway).charge()).toBe('charged')
      expect(seen).toEqual(['Orders.charge'])
    })

    it.each<[string, (t: BindingSpec<Payments>) => unknown]>([
      ['the container builds', t => t.toClass(Payments)],
      ['a function supplies', t => t.toFunction(() => new Payments())],
    ])('advises once an instance %s when a token hands it on deferred', async (_name, supply) => {
      const di = container()
      di.bind(Payments, supply as never)
      di.bind(kPayments, t => t.toFunction(payments => payments, [$i.defer(() => Payments)]))
      const seen = audit(di)
      await di.init()

      di.get(kPayments).charge()
      di.get(Payments).charge()

      expect(seen).toEqual(['Payments.charge', 'Payments.charge'])
    })

    // `$aop.forClass` already reaches the instance through the class key that hands it on.
    it('advises once an instance its class key hands on deferred', async () => {
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      di.bind(Payments, t => t.toFunction(payments => payments, [$i.defer(() => kPayments)]))
      const seen = audit(di, $aop.forClass(Payments))
      await di.init()

      di.get(Payments).charge()
      di.get(kPayments).charge()

      expect(seen).toEqual(['Payments.charge', 'Payments.charge'])
    })

    it('advises once an instance handed on deferred by its class key, then by a token', async () => {
      const kAlias = token<Payments>('alias')
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()).lazy())
      di.bind(Payments, t => t.toFunction(payments => payments, [$i.defer(() => kPayments)]).lazy())
      di.bind(kAlias, t => t.toFunction(payments => payments, [kPayments]).lazy())
      const seen = audit(di, $aop.forClass(Payments))
      await di.init()

      di.get(Payments).charge()
      di.get(kAlias).charge()
      di.get(Payments).charge()

      expect(seen).toEqual(['Payments.charge', 'Payments.charge', 'Payments.charge'])
    })

    it('advises once each instance of a transient key that hands on the same deferred one', async () => {
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      di.bind(Payments, t => t.toFunction(payments => payments, [$i.defer(() => kPayments)]).lifetime(Scopes.TRANSIENT))
      const seen = audit(di, $aop.forClass(Payments))
      await di.init()

      for (let i = 0; i < 3; i++) {
        di.get(Payments).charge()
      }

      expect(seen).toEqual(['Payments.charge', 'Payments.charge', 'Payments.charge'])
    })

    it('keeps what a deferred instance asks for itself beside what its class key asks for', async () => {
      class Refunds extends Payments {
        refund(): string {
          return 'refunded'
        }
      }
      const kRefunds = token<Refunds>('refunds')
      const di = container()
      di.bind(kRefunds, t => t.toFunction(() => new Refunds()))
      di.bind(Refunds, t => t.toFunction(refunds => refunds, [$i.defer(() => kRefunds)]))
      const byAnnotation = audit(di)
      const byClass = audit(di, $aop.forClass(Refunds, ['refund']))
      await di.init()

      di.get(Refunds).charge()
      di.get(Refunds).refund()

      expect(byAnnotation).toEqual(['Refunds.charge'])
      expect(byClass).toEqual(['Refunds.refund'])
    })

    it('keeps the aspects of both classes when a key names another class for a deferred instance', async () => {
      class Gateway {}
      const seen: string[] = []
      const di = container()
      di.bind(Payments, t => t.toFunction(() => new Payments()))
      di.bind(Gateway, t => t.toFunction(payments => payments, [$i.defer(() => Payments)]))
      for (const [name, cls] of Object.entries({ Gateway, Payments })) {
        class Named implements MethodAspect {
          before() {
            seen.push(name)
          }
        }
        di.aspect(Named, t => t.toSelf().pointcuts($aop.forClass(cls)))
      }
      await di.init()

      ;(di.get(Gateway) as Payments).charge()

      expect(seen).toEqual(['Gateway', 'Payments'])
    })

    class Refundable extends Payments {}

    @Configuration()
    @Profile('aop-supplied-handed-on')
    class HandedOnConfig {
      @Provides(Payments, [kPayments])
      payments(own: Payments): Payments {
        return own
      }
    }
    void HandedOnConfig

    it('keeps the class its binding names in the join point when a token supplied the instance first', async () => {
      const di = new CaffeineIoC({ profiles: ['aop-supplied-handed-on'] })
      di.bind(kPayments, t => t.toFunction(() => new Refundable()))
      const seen = audit(di)
      await di.init()

      di.get(Payments).charge()

      expect(seen).toEqual(['Payments.charge'])
    })

    // The aspects of a call under way are those it started with: one that joins in front would run a hook twice.
    it('runs each hook once when a hook resolves a binding that adds an aspect to the instance', async () => {
      const seen: string[] = []
      class OnAudited implements MethodAspect {
        before() {
          seen.push('audited')
          di.get(Gate)
        }
      }
      class OnGate implements MethodAspect {
        before() {
          seen.push('gate')
        }
      }
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      di.bind(Gate, t => t.toFunction(payments => payments as unknown as Gate, [kPayments]).lazy())
      di.aspect(OnAudited, t => t.toSelf().pointcuts($aop.annotatedWith(Audited)).order(2))
      di.aspect(OnGate, t => t.toSelf().pointcuts($aop.forClass(Gate)).order(1))
      await di.init()

      di.get(kPayments).charge()
      const first = seen.splice(0)
      di.get(kPayments).charge()

      expect(first).toEqual(['audited'])
      expect(seen).toEqual(['gate', 'audited'])
    })

    // A spy, or a tool that patches methods, takes the place of the method that runs the aspects, and calls it.
    it.each<[string, (t: BindingSpec<Payments>) => unknown]>([
      ['the container builds', t => t.toClass(Payments)],
      ['a function supplies', t => t.toFunction(() => new Payments())],
    ])('advises once an instance %s that is spied on, then handed on again', async (_name, supply) => {
      const di = container()
      di.bind(Payments, supply as never)
      di.bind(kPayments, t => t.toFunction(payments => payments, [Payments]).lifetime(Scopes.TRANSIENT))
      const seen = audit(di)
      await di.init()
      const spy = vi.spyOn(di.get(Payments), 'charge')

      di.get(kPayments).charge()

      expect(spy).toHaveBeenCalledTimes(1)
      expect(seen).toEqual(['Payments.charge'])
    })

    it('still adds the aspects of a second binding to an instance a first one advised', async () => {
      const di = container()
      di.bind(kPayments, t => t.toValue(new Payments()))
      di.bind(Gate, t => t.toFunction(payments => payments as unknown as Gate, [kPayments]))
      const annotated = audit(di)
      const targeted = audit(di, $aop.forClass(Gate))
      await di.init()
      di.get(kPayments)

      ;(di.get(Gate) as unknown as Payments).charge()

      expect(annotated).toEqual(['Payments.charge'])
      expect(targeted).toEqual(['Gate.charge'])
    })

    class Gate {
      charge(): string {
        return 'gate'
      }
    }
  })

  // An aspect may be built from an async binding resolved after what it advises.
  describe('before its aspect exists', () => {
    const kPool = token<{ readonly open: boolean }>('pool')

    class Audit implements MethodAspect {
      static seen: string[] = []

      constructor(readonly dependency: unknown) {}

      before(jp: JoinPoint) {
        Audit.seen.push(String(jp.methodName))
      }
    }

    function auditWith<T>(di: CaffeineIoC, dependency: InjectionToken<T>): string[] {
      Audit.seen = []
      di.aspect(Audit, t => t.toSelf([dependency]).pointcuts($aop.annotatedWith(Audited)))
      return Audit.seen
    }

    it('starts with an async instance whose aspect needs a later async binding, and advises it', async () => {
      const di = container()
      di.bind(kPayments, t => t.toAsyncFactory(async () => new Payments()))
      di.bind(kPool, t => t.toAsyncFactory(async () => ({ open: true })))
      const seen = auditWith(di, kPool)
      await di.init()

      di.get(kPayments).charge()

      expect(seen).toEqual(['charge'])
    })

    it('runs a call made while the aspect waits for an async binding, unadvised', async () => {
      const kWarmup = token<string>('warmup')
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      di.bind(kWarmup, t => t.toAsyncFactory(async payments => payments.charge(), [kPayments]))
      di.bind(kPool, t => t.toAsyncFactory(async () => ({ open: true })))
      const seen = auditWith(di, kPool)
      await di.init()
      const early = [...seen]

      di.get(kPayments).charge()

      expect(di.get(kWarmup)).toBe('charged')
      expect(early).toEqual([])
      expect(seen).toEqual(['charge'])
    })

    // Only an aspect that is not ready yet lets the call through: a broken one must not switch itself off in silence.
    it('fails the call with the error of an aspect that cannot be built', async () => {
      const refused = new Error('no connection')
      class Broken implements MethodAspect {
        constructor() {
          throw refused
        }
      }
      const di = container()
      di.bind(kPayments, t => t.toFunction(() => new Payments()))
      di.aspect(Broken, t => t.toSelf().lazy().pointcuts($aop.annotatedWith(Audited)))
      await di.init()

      let error: unknown
      try {
        di.get(kPayments).charge()
      } catch (reason) {
        error = reason
      }

      expect(error).toBe(refused)
    })
  })

  // Nothing is built once start-up has failed, an aspect included, and what the application opened must still close.
  describe('once start-up failed', () => {
    const down = new Error('no database')

    class Connection {
      closed = 0

      @Audited()
      close(): void {
        this.closed++
      }
    }

    async function failed(connection: Connection): Promise<{ di: CaffeineIoC; seen: string[] }> {
      const di = container()
      di.bind(token<Connection>('connection'), t => t.toValue(connection).preDestroy(c => c.close()))
      di.bind(token<Connection>('database'), t =>
        t.toFunction(() => {
          throw down
        }),
      )
      const seen = audit(di)
      await expect(di.init()).rejects.toBe(down)
      return { di, seen }
    }

    it('runs the destruction hook of an instance whose annotated method the hook calls', async () => {
      const connection = new Connection()
      const { di } = await failed(connection)

      await di.dispose()

      expect(connection.closed).toBe(1)
    })

    it('leaves a value alone once its container is disposed', async () => {
      const connection = new Connection()
      const { di, seen } = await failed(connection)
      await di.dispose()
      connection.closed = 0

      connection.close()

      expect(connection.closed).toBe(1)
      expect(seen).toEqual([])
    })
  })

  it('runs the rebuilt aspect once its aspect was reset, in an earlier instance too', async () => {
    const ran: number[] = []
    let built = 0
    class Audit implements MethodAspect {
      readonly id = ++built

      before() {
        ran.push(this.id)
      }
    }
    const di = container()
    di.bind(kPayments, t => t.toFunction(() => new Payments()).lifetime(Scopes.TRANSIENT))
    di.aspect(Audit, t => t.toSelf().pointcuts($aop.annotatedWith(Audited)))
    await di.init()
    const earlier = di.get(kPayments)
    earlier.charge()

    await di.resetInstance(Audit)
    const later = di.get(kPayments)
    const builtAtResolution = built
    later.charge()
    earlier.charge()

    expect(ran).toEqual([1, 2, 2])
    expect(builtAtResolution).toBe(1)
  })

  // A value belongs to whoever made it: a test, a second application, or the code that keeps a reference to it.
  describe('a value its owner keeps', () => {
    it('leaves a spy set before resolution a spy, which sees each call', async () => {
      const payments = new Payments()
      vi.spyOn(payments, 'charge').mockReturnValue('stubbed')
      const di = container()
      di.bind(Payments, t => t.toValue(payments))
      const seen = audit(di)
      await di.init()

      expect(di.get(Payments)).toBe(payments)
      expect(di.get(Payments).charge()).toBe('stubbed')
      expect(payments.charge).toHaveBeenCalledTimes(1)
      expect(seen).toEqual(['Payments.charge'])
    })

    it('runs the aspects of the application that supplies it now, not those of one that closed', async () => {
      const payments = new Payments()
      const first = container()
      first.bind(Payments, t => t.toValue(payments))
      const before = audit(first)
      await first.init()
      await first.dispose()

      const second = container()
      second.bind(Payments, t => t.toValue(payments))
      const after = audit(second)
      await second.init()
      second.get(Payments).charge()

      expect(before).toEqual([])
      expect(after).toEqual(['Payments.charge'])
    })

    it('is advised until its application has closed, its destruction hook included', async () => {
      const di = container()
      di.bind(Payments, t => t.toValue(new Payments()).preDestroy(payments => void payments.charge()))
      const seen = audit(di)
      await di.init()

      await di.dispose()

      expect(seen).toEqual(['Payments.charge'])
    })

    it('is advised again in a second application that installs the same aspect', async () => {
      const seen: string[] = []
      class Shared implements MethodAspect {
        before(jp: JoinPoint) {
          seen.push(String(jp.methodName))
        }
      }
      const payments = new Payments()
      const boot = async () => {
        const di = container()
        di.bind(kPayments, t => t.toValue(payments))
        di.aspect(Shared, t => t.toSelf().pointcuts($aop.annotatedWith(Audited)))
        await di.init()
        return di
      }
      await (await boot()).dispose()

      const second = await boot()
      second.get(kPayments).charge()

      expect(seen).toEqual(['charge'])
    })

    it('runs what its own class asks for in each application, beside what the first one wove for the class it names', async () => {
      class Refundable extends Payments {}
      const shared = new Refundable()
      const seen: string[] = []
      const boot = async (name: string) => {
        const di = container()
        di.bind(Payments, t => t.toValue(shared))
        for (const cls of [Payments, Refundable]) {
          class Named implements MethodAspect {
            before() {
              seen.push(`${name} ${cls.name}`)
            }
          }
          di.aspect(Named, t => t.toSelf().pointcuts($aop.forClass(cls)))
        }
        await di.init()
        return di
      }
      await (await boot('first')).dispose()

      const second = await boot('second')
      second.get(Payments).charge()

      expect(seen).toEqual(['first Payments', 'second Refundable'])
    })

    it('is left alone once its application closed', async () => {
      const payments = new Payments()
      const di = container()
      di.bind(Payments, t => t.toValue(payments))
      const seen = audit(di)
      await di.init()
      await di.dispose()

      expect(payments.charge()).toBe('charged')
      expect(seen).toEqual([])
    })
  })

  // What nothing asked an aspect for stays out of its reach, however broad the pointcut: a logger, a list, a double.
  describe('left alone', () => {
    it('is not selected by a pointcut that lists no annotation, even when its class carries one', async () => {
      class Log {
        @Marked()
        info(): void {}
      }
      class Service {
        run(): string {
          return 'ran'
        }
      }
      const kLog = token<Log>('log')
      const seen: string[] = []
      class Everything implements MethodAspect {
        before(jp: JoinPoint) {
          seen.push(String(jp.methodName))
        }
      }
      const di = container()
      di.bind(Log, t => t.toValue(new Log()))
      di.bind(kLog, t => t.toFunction(() => new Log()))
      di.bind(Service, t => t.toSelf())
      di.aspect(Everything, t => t.toSelf().pointcuts($aop.pointcut((_descriptor, cls) => cls !== Everything)))
      await di.init()

      di.get(Log).info()
      di.get(kLog).info()
      di.get(Service).run()

      expect(seen).toEqual(['run'])
    })

    // A frozen instance takes no wrapper, and a proxy of it would lose its private members.
    it('is not advised when it is frozen, and keeps its private members', async () => {
      class Vault {
        readonly #code = 'secret'

        @Audited()
        open(): string {
          return this.#code
        }
      }
      const vault = new Vault()
      Object.freeze(vault)
      const di = container()
      di.bind(Vault, t => t.toValue(vault))
      const seen = audit(di)
      await di.init()

      expect(di.get(Vault)).toBe(vault)
      expect(di.get(Vault).open()).toBe('secret')
      expect(seen).toEqual([])
    })

    it('is still advised by $aop.forClass when it is frozen and bound under its class', async () => {
      const di = container()
      di.bind(Payments, t => t.toFunction(() => Object.freeze(new Payments())))
      const seen = audit(di, $aop.forClass(Payments))
      await di.init()

      expect(di.get(Payments).charge()).toBe('charged')
      expect(seen).toEqual(['Payments.charge'])
    })

    it('is left as its function made it each time when its class asks for nothing', async () => {
      class Invoice {
        total(): number {
          return 7
        }
      }
      const kInvoice = token<Invoice>('invoice')
      const kKept = token<Invoice>('kept invoice')
      const kDeferred = token<Invoice>('deferred invoice')
      const di = container()
      di.bind(kKept, t => t.toFunction(() => new Invoice()))
      di.bind(kInvoice, t => t.toFunction(() => new Invoice()).lifetime(Scopes.TRANSIENT))
      di.bind(kDeferred, t => t.toFunction(invoice => invoice, [$i.defer(() => kKept)]))
      audit(di)
      await di.init()

      const invoices = [di.get(kInvoice), di.get(kInvoice), di.get(kInvoice)]

      expect(invoices.map(invoice => Reflect.ownKeys(invoice))).toEqual([[], [], []])
      expect(di.get(kDeferred).total()).toBe(7)
    })

    it('is not advised for the annotations of a class it does not extend', async () => {
      class Fake {
        charge(): string {
          return 'faked'
        }
      }
      const doubles: Payments[] = [new Fake(), { charge: () => 'literal' }]

      for (const double of doubles) {
        const di = container()
        di.bind(Payments, t => t.toValue(double))
        const seen = audit(di)
        await di.init()

        di.get(Payments).charge()

        expect(di.get(Payments)).toBe(double)
        expect(seen).toEqual([])
      }
    })

    // A remote client is often a proxy of a function that turns each read into a call.
    it('is not read when it is a function', async () => {
      const read: unknown[] = []
      const client = new Proxy(() => 'called', {
        get(_target, prop) {
          read.push(prop)
          return undefined
        },
      })
      const kClient = token<() => string>('client')
      const di = container()
      di.bind(kClient, t => t.toFunction(() => client).lazy())
      audit(di)
      await di.init()

      expect(di.get(kClient)()).toBe('called')
      expect(read).toEqual([])
    })

    it('comes back as supplied when it is no object of an annotated class', async () => {
      const frozen = Object.freeze({ a: 1 })
      const bare = Object.assign(Object.create(null) as object, { b: 2 })
      const classless = Object.assign(Object.create(Object.create(null) as object) as object, { c: 3 })
      const values: unknown[] = [null, 'text', 8080, frozen, bare, classless, [1, 2], () => 1]
      const di = container()
      const keys = values.map((value, i) => {
        const key = token<string>(`value${i}`)
        di.bind(key, t => t.toFactory(() => value as string))
        return key
      })
      audit(di)
      await di.init()

      expect(keys.every((key, i) => di.get(key) === values[i])).toBe(true)
    })
  })

  it('still advises a function supplied for a class $aop.forClass names', async () => {
    class Task {
      run(): string {
        return 'task'
      }
    }
    const di = container()
    di.bind(Task, t => t.toValue(Object.assign(() => undefined, { run: () => 'function' })))
    const seen = audit(di, $aop.forClass(Task, 'run'))
    await di.init()

    expect(di.get(Task).run()).toBe('function')
    expect(seen).toHaveLength(1)
  })
})
