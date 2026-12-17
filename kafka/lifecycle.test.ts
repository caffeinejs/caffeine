import {
  createApplication,
  ErrApplicationClosed,
  FeatureBuilder,
  kFeatureName,
  type FeatureConfigureKit,
} from '@caffeinejs/application'
import {
  $i,
  Injectable,
  Interceptor,
  Lazy,
  type OnBootstrap,
  type OnDestroy,
  Profile,
  type Provider,
  Scopes,
  token,
} from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from './broker.testkit.js'
import type { ConsumerClient, KafkaClients } from './config.js'
import { KafkaHandler } from './decorators/kafka_handler.js'
import { KafkaListener } from './decorators/kafka_listener.js'
import { ErrKafkaListenerConfiguration, ErrKafkaUnknownHandler, ErrKafkaUnknownInstance } from './errors.js'
import { kafkaListenerContainer, kafkaTemplate } from './symbols.js'
import type { KafkaTemplate } from './template.js'

// Names an instance that no test below configures — isolated in its own file so it does not orphan
// handlers in other suites.
@KafkaHandler({ instance: 'ghost' })
class GhostConsumer {
  @KafkaListener({ topic: 't' })
  on(): void {}
}

// Two instances for the rollback test, kept out of the orphan test's application by their profile.
@KafkaHandler({ instance: 'li-one' })
@Profile('li-rollback')
class OneConsumer {
  @KafkaListener({ topic: 'li-one', groupId: 'li-one' })
  on(): void {}
}

@KafkaHandler({ instance: 'li-two' })
@Profile('li-rollback')
class TwoConsumer {
  @KafkaListener({ topic: 'li-two', groupId: 'li-two' })
  on(): void {}
}

// A feature whose only binding runs `hook` during `container.init()`.
class HookFeature extends FeatureBuilder {
  readonly [kFeatureName]: string
  readonly #hook: () => void | Promise<void>

  constructor(name: string, hook: () => void | Promise<void>) {
    super()
    this[kFeatureName] = name
    this.#hook = hook
  }

  protected override configure(kit: FeatureConfigureKit): void {
    kit.container.bind(token<{ name: string }>(Symbol(this[kFeatureName])), t =>
      t.toFunction(() => ({ name: this[kFeatureName] })).bootstrap(() => this.#hook()),
    )
  }
}

// A feature that runs `run` during `Application.run()`, in its install order.
class RunFeature extends FeatureBuilder {
  readonly [kFeatureName]: string
  readonly #run: () => void | Promise<void>

  constructor(name: string, run: () => void | Promise<void>) {
    super()
    this[kFeatureName] = name
    this.#run = run
  }

  protected override onRun(): void | Promise<void> {
    return this.#run()
  }
}

@KafkaHandler({ instance: 'li-lazy-one' })
@Profile('li-lazy')
class LazyOneConsumer {
  @KafkaListener({ topic: 'li-lazy-one', groupId: 'li-lazy-one' })
  on(): void {}
}

@KafkaHandler({ instance: 'li-lazy-two' })
@Profile('li-lazy')
class LazyTwoConsumer {
  @KafkaListener({ topic: 'li-lazy-two', groupId: 'li-lazy-two' })
  on(): void {}
}

// The close-order test: a listener of the default instance that, held past the start of the close, sends through
// instance `b`'s template.
let liCloseStarted = deferred<void>()
let liCloseHeld = deferred<void>()
let liCloseOutcome: unknown

@KafkaHandler([kafkaTemplate('b')])
@Profile('li-close')
class LateSender {
  readonly #b: KafkaTemplate

  constructor(b: KafkaTemplate) {
    this.#b = b
  }

  @KafkaListener({ topic: 'a-topic', groupId: 'a' })
  async on(): Promise<void> {
    liCloseStarted.resolve()
    await liCloseHeld.promise
    try {
      await this.#b.send('b-topic', 'late')
      liCloseOutcome = 'sent'
    } catch (error) {
      liCloseOutcome = error
    }
  }
}

@KafkaHandler({ instance: 'b' })
@Profile('li-close')
class BConsumer {
  @KafkaListener({ topic: 'b-in', groupId: 'b' })
  on(): void {}
}

// The replaced-handler test: what the container hands over has the listener method, and no `@KafkaHandler` class.
@KafkaHandler()
@Profile('li-replaced')
@Interceptor<ReplacedConsumer>((_ctx, handler) => ({ on: () => handler.on() }))
class ReplacedConsumer {
  @KafkaListener({ topic: 'li-replaced', groupId: 'li-replaced' })
  on(): void {}
}

// The listener-configuration test: a listener whose configuration callback throws.
const liConfigBoom = new Error('no topic configured')

@KafkaHandler()
@Profile('li-config')
class MisconfiguredConsumer {
  @KafkaListener(() => {
    throw liConfigBoom
  })
  on(): void {}
}

// The injected-component test: a handler held past the start of the close, using what it injects at the end.
const liHeldStarted = deferred<void>()
const liHeldRelease = deferred<void>()
let liHeldOpenAtTheEnd: boolean | undefined

@Injectable()
@Profile('li-held')
class HeldClient implements OnDestroy {
  open = true

  onDestroy(): void {
    this.open = false
  }
}

@KafkaHandler([HeldClient])
@Profile('li-held')
class HeldConsumer {
  readonly #client: HeldClient

  constructor(client: HeldClient) {
    this.#client = client
  }

  @KafkaListener({ topic: 'li-held', groupId: 'li-held' })
  async on(): Promise<void> {
    liHeldStarted.resolve()
    await liHeldRelease.promise
    liHeldOpenAtTheEnd = this.#client.open
  }
}

// The readiness test: a handler of a component whose bootstrap hook waits for another component's.
let liReadyBroker = new FakeBroker()
let liReadyConsumersAtLoad: number | undefined

@Injectable()
@Profile('li-ready')
class ReadyDatabase implements OnBootstrap {
  connected = false

  onBootstrap(): void {
    this.connected = true
  }
}

@Injectable([ReadyDatabase])
@Profile('li-ready')
class ReadyCache implements OnBootstrap {
  readonly #database: ReadyDatabase

  constructor(database: ReadyDatabase) {
    this.#database = database
  }

  onBootstrap(): void {
    expect(this.#database.connected).toBe(true)
    liReadyConsumersAtLoad = liReadyBroker.consumes.length
  }
}

@KafkaHandler([ReadyCache])
@Profile('li-ready')
class ReadyConsumer {
  constructor(readonly cache: ReadyCache) {}

  @KafkaListener({ topic: 'li-ready', groupId: 'li-ready' })
  on(): void {}
}

// The default instance's handler in the transient-scope test.
@KafkaHandler()
@Profile('li-transient')
class TransientConsumer {
  @KafkaListener({ topic: 'li-transient', groupId: 'li-transient' })
  on(): void {}
}

// The late-component test: a handler whose first record creates the lazy component it uses until the end.
const liLateStarted = deferred<void>()
const liLateRelease = deferred<void>()
let liLateClient: LateClient | undefined
let liLateOpenAtTheEnd: boolean | undefined

@Injectable()
@Lazy()
@Profile('li-late')
class LateClient implements OnDestroy {
  open = true

  onDestroy(): void {
    this.open = false
  }
}

@KafkaHandler([$i.provide(LateClient)])
@Profile('li-late')
class LateConsumer {
  readonly #client: Provider<LateClient>

  constructor(client: Provider<LateClient>) {
    this.#client = client
  }

  @KafkaListener({ topic: 'li-late', groupId: 'li-late' })
  async on(): Promise<void> {
    liLateClient = this.#client.get()
    liLateStarted.resolve()
    await liLateRelease.promise
    liLateOpenAtTheEnd = liLateClient.open
  }
}

// The parallel-drain test: a handler of each instance, both held past the start of the close.
const liParallelStarted = [deferred<void>(), deferred<void>()]
const liParallelRelease = deferred<void>()

@KafkaHandler({ instance: 'li-par-one' })
@Profile('li-parallel')
class ParallelOneConsumer {
  @KafkaListener({ topic: 'li-par-one', groupId: 'li-par-one' })
  on(): Promise<void> {
    liParallelStarted[0]!.resolve()
    return liParallelRelease.promise
  }
}

@KafkaHandler({ instance: 'li-par-two' })
@Profile('li-parallel')
class ParallelTwoConsumer {
  @KafkaListener({ topic: 'li-par-two', groupId: 'li-par-two' })
  on(): Promise<void> {
    liParallelStarted[1]!.resolve()
    return liParallelRelease.promise
  }
}

describe('closing every instance', () => {
  it('drains every instance at the same time, so their drain timeouts do not add up', { timeout: 5_000 }, async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-parallel'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-par-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-par-one', k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), 'li-par-two', k => k.brokers('b')))
    await app.run()

    broker.produce({ topic: 'li-par-one', value: 'v' })
    broker.produce({ topic: 'li-par-two', value: 'v' })
    await Promise.all(liParallelStarted.map(started => started.promise))
    const closing = app.close()
    // Both stop reading while neither handler has finished: one drain does not wait for the other.
    await Promise.all([broker.pausedOf('li-par-one'), broker.pausedOf('li-par-two')])
    liParallelRelease.resolve()
    await closing

    expect([...broker.closed].sort()).toEqual(['li-par-ghost', 'li-par-one', 'li-par-two'])
  })

  it('keeps what a handler injects until Kafka has drained, in a lazy container too', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-held'], container: { lazy: true } })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-held-ghost')))
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))
    await app.run()

    broker.produce({ topic: 'li-held', value: 'v' })
    await liHeldStarted.promise
    const client = app.container.get(HeldClient)
    const closing = app.close()
    await broker.pausedOf('li-held')
    liHeldRelease.resolve()
    await closing

    expect(liHeldOpenAtTheEnd).toBe(true)
    expect(client.open).toBe(false)
  })

  it('keeps a lazy component a record created until Kafka has drained', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-late'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-late-ghost')))
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))
    await app.run()

    broker.produce({ topic: 'li-late', value: 'v' })
    await liLateStarted.promise
    const closing = app.close()
    await broker.pausedOf('li-late')
    liLateRelease.resolve()
    await closing

    expect(liLateOpenAtTheEnd).toBe(true)
    expect(liLateClient!.open).toBe(false)
  })

  it('drains every instance before closing any template, so a late send leaves no producer open', async () => {
    liCloseStarted = deferred()
    liCloseHeld = deferred()
    liCloseOutcome = undefined
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-close'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-close-ghost')))
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), 'b', k => k.brokers('b')))
    await app.run()

    await app.container.get<KafkaTemplate>(kafkaTemplate('b')).send('b-warm', 'warm')
    broker.produce({ topic: 'a-topic', value: 'a1' })
    await liCloseStarted.promise
    const closing = app.close()
    await broker.pausedOf('a')
    liCloseHeld.resolve()
    await closing

    expect(broker.openProducers).toBe(0)
    expect(liCloseOutcome).toBe('sent')
    expect((await broker.sentTo('b-topic', 1))[0]!.value).toBe('late')
  })
})

describe('closing while Kafka starts', () => {
  it('drains the instance that was opening its consumer and never opens the next one', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ consumeGate: groupId => (groupId === 'li-one' ? gate.promise : undefined) })
    const app = createApplication({ profiles: ['li-rollback'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-opening-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-one', k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), 'li-two', k => k.brokers('b')))

    const running = app.run()
    await broker.consumesOf('li-one', 1)
    const closing = app.close()
    gate.resolve()
    await expect(running).rejects.toBeInstanceOf(ErrApplicationClosed)
    await closing

    expect(broker.consumes.map(c => c.groupId)).toEqual(['li-opening-ghost', 'li-one'])
    expect([...broker.closed].sort()).toEqual(['li-one', 'li-opening-ghost'])
  })
})

describe('starting every instance', () => {
  it('stops the instances it already started when a later one fails to start', async () => {
    const boom = new Error('cannot open li-two')
    const broker = new FakeBroker({ consumeError: groupId => (groupId === 'li-two' ? boom : undefined) })
    const app = createApplication({ profiles: ['li-rollback'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-one', k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), 'li-two', k => k.brokers('b')))

    await expect(app.run()).rejects.toBe(boom)

    // Every consumer that opened is closed again, whichever instance it belongs to.
    const opened = broker.consumes.map(c => c.groupId).filter(g => g !== 'li-two')
    expect([...broker.closed].filter(g => g !== 'li-two').sort()).toEqual([...opened].sort())
    expect(opened).toContain('li-one')

    await app.close()
  })
})

describe('orphan handler detection', () => {
  it('fails fast at run() when a handler targets an unconfigured instance', async () => {
    const broker = new FakeBroker()
    // `li-one` has a listener of its own, which would open a consumer if the check came after the start.
    const app = createApplication({ profiles: ['li-rollback'] }).install(
      KafkaWithClients(broker.clients(), 'li-one', k => k.brokers('b')),
    )

    await expect(app.run()).rejects.toBeInstanceOf(ErrKafkaUnknownInstance)
    expect(broker.consumes).toEqual([])
  })

  it('fails at bootstrap(), without waiting for run()', async () => {
    const app = createApplication({ profiles: ['li-rollback'] }).install(
      KafkaWithClients(new FakeBroker().clients(), 'li-one', k => k.brokers('b')),
    )

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrKafkaUnknownInstance)

    await app.close()
  })
})

describe('a handler replaced by an object of another class', () => {
  it('fails at run(), since its listeners would never be called', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-replaced'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-replaced-ghost')))
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))

    await expect(app.run()).rejects.toBeInstanceOf(ErrKafkaUnknownHandler)
    expect(broker.consumes).toEqual([])
  })
})

describe('a listener whose configuration callback throws', () => {
  it('fails at bootstrap(), when no instance consumes yet', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-config'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-config-ghost')))
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))

    const error = await app.bootstrap().catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(ErrKafkaListenerConfiguration)
    expect((error as ErrKafkaListenerConfiguration).cause).toBe(liConfigBoom)
    expect(broker.consumes).toEqual([])
    await app.close()
  })
})

describe('when Kafka starts', () => {
  it('opens no consumer before the bootstrap hook of a component that depends on another one', async () => {
    liReadyBroker = new FakeBroker()
    const app = createApplication({ profiles: ['li-ready'] })
      .install(KafkaWithClients(liReadyBroker.clients(), 'ghost', k => k.brokers('b').groupId('li-ready-ghost')))
      .install(KafkaWithClients(liReadyBroker.clients(), k => k.brokers('b')))

    await app.run()

    expect(liReadyConsumersAtLoad).toBe(0)
    expect(liReadyBroker.consumes.map(c => c.groupId)).toContain('li-ready')

    await app.close()
  })

  it('starts consuming after the hook of a component installed after Kafka', async () => {
    const broker = new FakeBroker()
    const app = createApplication({})
    let statusInHook: string | undefined
    app.install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-order-ghost'))).install(
      new HookFeature('observer', () => {
        statusInHook = app.container.get(kafkaListenerContainer('ghost')).status()
      }),
    )

    await app.run()

    expect(statusInHook).toBe('idle')
    expect(app.container.get(kafkaListenerContainer('ghost')).status()).toBe('running')

    await app.close()
  })

  it('consumes nothing in an application that is only readied', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-readied-ghost')),
    )

    await app.bootstrap()

    expect(broker.consumes).toEqual([])
    expect(app.container.get(kafkaListenerContainer('ghost')).status()).toBe('idle')

    await app.close()
  })

  it('starts nothing in a container that reads no decorators', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ container: { decorators: false } }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupId('li-plain')),
    )

    await app.run()

    expect(broker.consumes).toEqual([])
    expect(app.container.get(kafkaListenerContainer('default')).status()).toBe('running')

    await app.close()
  })

  // The default applies to what names no scope of its own: Kafka's bindings and its handlers are singletons.
  it('consumes, reports its health and drains in a container whose default scope is transient', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-transient'], container: { defaultScopeID: Scopes.TRANSIENT } })
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b').health()))
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-transient-ghost').health()))

    await app.run()
    const readiness = await app.health.readiness()
    await app.container.get<KafkaTemplate>(kafkaTemplate()).send('li-transient-out', 'v')
    await app.container.get<KafkaTemplate>(kafkaTemplate('ghost')).send('li-transient-out', 'v')
    await app.close()

    expect(readiness.outcomes.map(o => [o.name, o.status]).sort()).toEqual([
      ['kafka', 'up'],
      ['kafka:ghost', 'up'],
    ])
    expect(broker.consumes.map(c => c.groupId)).toEqual(['li-transient', 'li-transient-ghost'])
    expect([...broker.closed].sort()).toEqual(['li-transient', 'li-transient-ghost'])
    expect(broker.openProducers).toBe(0)
  })
})

describe('each instance', () => {
  it("starts and stops each instance's engine", async () => {
    const broker = new FakeBroker()
    const app = createApplication({})
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-each-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-each', k => k.brokers('b').groupId('li-each')))

    await app.run()
    const ghost = app.container.get(kafkaListenerContainer('ghost'))
    const each = app.container.get(kafkaListenerContainer('li-each'))
    expect(ghost.status()).toBe('running')
    expect(each.status()).toBe('running')

    await app.close()
    // Looked up before close: a lookup after it throws.
    expect(ghost.status()).toBe('stopped')
    expect(each.status()).toBe('stopped')
  })

  it('stops on close an engine started by hand in an application that never ran', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-by-hand-ghost')),
    )
    await app.bootstrap()
    await app.container.get(kafkaListenerContainer('ghost')).start()
    expect(broker.consumes.map(c => c.groupId)).toEqual(['li-by-hand-ghost'])

    await app.close()

    expect([...broker.closed]).toEqual(['li-by-hand-ghost'])
  })

  it('stops the instances that run when a feature after them fails to run', async () => {
    const boom = new Error('boom')
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-lazy'], container: { lazy: true } })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-lazy-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-lazy-one', k => k.brokers('b')))
      .install(
        new RunFeature('boom', () => {
          throw boom
        }),
      )
      .install(KafkaWithClients(broker.clients(), 'li-lazy-two', k => k.brokers('b')))

    await expect(app.run()).rejects.toBe(boom)

    const opened = broker.consumes.map(c => c.groupId)
    expect(opened).toContain('li-lazy-one')
    expect(opened).not.toContain('li-lazy-two')
    expect([...broker.closed].sort()).toEqual([...opened].sort())

    await app.close()
  })

  it('stops every engine when one fails to close its consumer, and rejects the close with that failure', async () => {
    const boom = new Error('cannot close li-one')
    const broker = new FakeBroker()
    const base = broker.clients()
    const failing: KafkaClients = {
      ...base,
      createConsumer: (config, groupId, instance): ConsumerClient => ({
        ...base.createConsumer(config, groupId, instance),
        close: () => Promise.reject(boom),
      }),
    }
    const app = createApplication({ profiles: ['li-rollback'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-fail-ghost')))
      .install(KafkaWithClients(failing, 'li-one', k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), 'li-two', k => k.brokers('b')))
    await app.run()
    const engines = ['ghost', 'li-one', 'li-two'].map(name => app.container.get(kafkaListenerContainer(name)))

    const error = await app.close().catch((reason: unknown) => reason)

    // The application gathers each failed teardown step.
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toHaveLength(1)
    expect((error as AggregateError).errors[0]).toBe(boom)
    expect(engines.map(engine => engine.status())).toEqual(['stopped', 'stopped', 'stopped'])
    expect([...broker.closed].sort()).toEqual(['li-fail-ghost', 'li-two'])
  })

  it('starts each engine once, so a later hook does not restart one something stopped', async () => {
    const broker = new FakeBroker()
    const app = createApplication({})
    app
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-once-ghost')))
      .install(new RunFeature('stopper', () => app.container.get(kafkaListenerContainer('ghost')).stop()))
      .install(KafkaWithClients(broker.clients(), 'li-once', k => k.brokers('b').groupId('li-once')))

    await app.run()

    expect(app.container.get(kafkaListenerContainer('ghost')).status()).toBe('stopped')
    expect(app.container.get(kafkaListenerContainer('li-once')).status()).toBe('running')

    await app.close()
  })
})
