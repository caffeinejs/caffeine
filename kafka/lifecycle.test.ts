import { createApplication, FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { type ContainerOps, Profile, token } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from './broker.testkit.js'
import type { ConsumerClient, KafkaClients, ProducerClient } from './config.js'
import { KafkaHandler } from './decorators/kafka_handler.js'
import { KafkaListener } from './decorators/kafka_listener.js'
import { ErrKafkaUnknownInstance } from './errors.js'
import { containerKey } from './symbols.js'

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
