import { createApplication, FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { type ContainerOps, Profile, token } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from './broker.testkit.js'
import type { ConsumerClient, KafkaClients, ProducerClient } from './config.js'
import { KafkaHandler } from './decorators/kafka_handler.js'
import { KafkaListener } from './decorators/kafka_listener.js'
import { ErrKafkaUnknownInstance } from './errors.js'
import { containerKey, kafkaTemplate } from './symbols.js'
import type { KafkaTemplate } from './template.js'

function noopClients(): KafkaClients {
  const producer: ProducerClient = { send: () => Promise.resolve(), close: () => Promise.resolve() }
  const consumer: ConsumerClient = {
    consume: () =>
      Promise.resolve(Object.assign({ async *[Symbol.asyncIterator]() {} }, { close: () => Promise.resolve() })),
    close: () => Promise.resolve(),
  }
  return { createProducer: () => producer, createConsumer: () => consumer }
}

// Tagged for an instance that no test below configures — isolated in its own file so it does not orphan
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

// A feature whose only binding runs `hook` during `container.init()`, after the features installed before it.
class HookFeature extends FeatureBuilder {
  readonly [kFeatureName]: string
  readonly #hook: (container: ContainerOps) => void | Promise<void>

  constructor(name: string, hook: (container: ContainerOps) => void | Promise<void>) {
    super()
    this[kFeatureName] = name
    this.#hook = hook
  }

  protected override configure(kit: FeatureConfigureKit): void {
    kit.container.bind(token<{ container: ContainerOps }>(Symbol(this[kFeatureName])), t =>
      t.toFactory(ctx => ({ container: ctx.container })).bootstrap(({ container }) => this.#hook(container)),
    )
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

@KafkaHandler<[KafkaTemplate]>({ dependencies: [kafkaTemplate('b')] })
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

describe('closing every instance', () => {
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
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('localhost:9092').groupId('g')),
    ) // only the default instance

    await expect(app.run()).rejects.toBeInstanceOf(ErrKafkaUnknownInstance)
  })
})

describe('each instance', () => {
  it("starts and stops each instance's engine", async () => {
    const broker = new FakeBroker()
    const app = createApplication({})
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-each-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-each', k => k.brokers('b').groupId('li-each')))

    await app.run()
    const ghost = app.container.get(containerKey('ghost'))
    const each = app.container.get(containerKey('li-each'))
    expect(ghost.status()).toBe('running')
    expect(each.status()).toBe('running')

    await app.close()
    // Looked up before close: a lookup after it throws.
    expect(ghost.status()).toBe('stopped')
    expect(each.status()).toBe('stopped')
  })

  // A lazy container creates a lifecycle only when its hook is reached; the engines' own bindings stop them.
  it('stops every engine on close when a hook between two instances fails', async () => {
    const boom = new Error('boom')
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['li-lazy'], container: { lazy: true } })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-lazy-ghost')))
      .install(KafkaWithClients(broker.clients(), 'li-lazy-one', k => k.brokers('b')))
      .install(
        new HookFeature('boom', () => {
          throw boom
        }),
      )
      .install(KafkaWithClients(broker.clients(), 'li-lazy-two', k => k.brokers('b')))

    await expect(app.run()).rejects.toBe(boom)
    await app.close()

    const opened = broker.consumes.map(c => c.groupId)
    expect(opened).toContain('li-lazy-two')
    expect([...broker.closed].sort()).toEqual([...opened].sort())
  })

  it('stops every engine when one fails to close its consumer, and rejects the close with that failure', async () => {
    const boom = new Error('cannot close li-one')
    const broker = new FakeBroker()
    const base = broker.clients()
    const failing: KafkaClients = {
      ...base,
      createConsumer: (config, groupId): ConsumerClient => ({
        ...base.createConsumer(config, groupId),
        close: () => Promise.reject(boom),
      }),
    }
    const app = createApplication({ profiles: ['li-rollback'] })
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-fail-ghost')))
      .install(KafkaWithClients(failing, 'li-one', k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), 'li-two', k => k.brokers('b')))
    await app.run()
    const engines = ['ghost', 'li-one', 'li-two'].map(name => app.container.get(containerKey(name)))

    const error = await app.close().catch((reason: unknown) => reason)

    // The application gathers each failed teardown step; the container, each component that failed to dispose.
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toHaveLength(1)
    const disposal = (error as AggregateError).errors[0] as AggregateError
    expect(disposal).toBeInstanceOf(AggregateError)
    expect(disposal.errors).toHaveLength(1)
    expect(disposal.errors[0]).toBe(boom)
    expect(engines.map(engine => engine.status())).toEqual(['stopped', 'stopped', 'stopped'])
    expect([...broker.closed].sort()).toEqual(['li-fail-ghost', 'li-two'])
  })

  it('starts each engine once, so a later hook does not restart one something stopped', async () => {
    const broker = new FakeBroker()
    const app = createApplication({})
      .install(KafkaWithClients(broker.clients(), 'ghost', k => k.brokers('b').groupId('li-once-ghost')))
      .install(new HookFeature('stopper', container => container.get(containerKey('ghost')).stop()))
      .install(KafkaWithClients(broker.clients(), 'li-once', k => k.brokers('b').groupId('li-once')))

    await app.run()

    expect(app.container.get(containerKey('ghost')).status()).toBe('stopped')
    expect(app.container.get(containerKey('li-once')).status()).toBe('running')

    await app.close()
  })
})
