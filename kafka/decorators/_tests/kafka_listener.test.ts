import { createApplication, newConfiguration } from '@caffeinejs/application'
import type { ConfigSource, InferConfig } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { KafkaListenerContainer } from '../../consumer/consumer.js'
import { ErrKafkaListenerConfiguration, ErrKafkaMissingTopic } from '../../errors.js'
import { KafkaHandler } from '../kafka_handler.js'
import { KafkaListener } from '../kafka_listener.js'

const schema = $t.Object({
  topic: $t.String(),
  topics: $t.Array($t.String()),
  group: $t.String(),
})
type AppConfig = InferConfig<typeof schema>

const configOf = (values: AppConfig) => newConfiguration(schema).source(new InlineConfigSource(values)).build().config

const boom = new Error('the callback failed')
let handled = deferred<unknown>()
let onceCalls = 0

@KafkaHandler()
@Profile('kl-topic')
class TopicConsumer {
  @KafkaListener<AppConfig>((o, { config }) => {
    o.topics = config.topic
  })
  onOrder(message: KafkaMessage): void {
    handled.resolve(message.value)
  }
}

@KafkaHandler()
@Profile('kl-list')
class ListConsumer {
  @KafkaListener<AppConfig>((o, { config }) => {
    o.topics = config.topics
    o.groupID = config.group
  })
  onOrder(): void {}
}

@KafkaHandler()
@Profile('kl-once')
class OnceConsumer {
  @KafkaListener<AppConfig>((o, { config }) => {
    onceCalls++
    o.topics = config.topic
  })
  onOrder(): void {}
}

@KafkaHandler()
@Profile('kl-throws')
class ThrowingConsumer {
  @KafkaListener(() => {
    throw boom
  })
  onOrder(): void {}
}

@KafkaHandler()
@Profile('kl-no-topic')
class NoTopicConsumer {
  @KafkaListener<AppConfig>((o, { config }) => {
    o.groupID = config.group
  })
  onOrder(): void {}
}

// Starts an application, and returns what its start rejected with and the groups it created a consumer for.
async function refusalOf(profile: string, config: AppConfig) {
  const clients = new FakeBroker().clients()
  const created: string[] = []
  const app = createApplication({ config: configOf(config), profiles: [profile] }).install(
    KafkaWithClients(
      {
        ...clients,
        createConsumer: (consumerConfig, groupID, instance) => {
          created.push(groupID)
          return clients.createConsumer(consumerConfig, groupID, instance)
        },
      },
      k => k.brokers('b').groupID('kl'),
    ),
  )
  const error: unknown = await app.run().then(
    () => undefined,
    (reason: unknown) => reason,
  )
  await app.close()
  return { created, error }
}

const values = (overrides: Partial<AppConfig> = {}): AppConfig => ({
  topic: 'kl-orders',
  topics: ['kl-a', 'kl-b'],
  group: 'kl-group',
  ...overrides,
})

describe('@KafkaListener with a callback', () => {
  it('subscribes to the topic its configuration names', async () => {
    handled = deferred<unknown>()
    const broker = new FakeBroker()
    const app = createApplication({ config: configOf(values()), profiles: ['kl-topic'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kl')),
    )
    await app.run()

    broker.produce({ topic: 'kl-orders', value: 'order-1' })
    const value = await handled.promise
    await app.close()

    expect(value).toBe('order-1')
  })

  it('takes a list of topics and the group from the configuration', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ config: configOf(values()), profiles: ['kl-list'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kl')),
    )
    await app.run()
    await app.close()

    expect(broker.consumes.map(call => [call.groupID, call.topics])).toEqual([['kl-group', ['kl-a', 'kl-b']]])
  })

  it('gives each application the topic of its own configuration', async () => {
    const first = new FakeBroker()
    const second = new FakeBroker()
    const one = createApplication({ config: configOf(values({ topic: 'kl-one' })), profiles: ['kl-once'] }).install(
      KafkaWithClients(first.clients(), k => k.brokers('b').groupID('kl')),
    )
    const two = createApplication({ config: configOf(values({ topic: 'kl-two' })), profiles: ['kl-once'] }).install(
      KafkaWithClients(second.clients(), k => k.brokers('b').groupID('kl')),
    )
    await Promise.all([one.run(), two.run()])
    await Promise.all([one.close(), two.close()])

    expect(first.consumes.map(call => call.topics)).toEqual([['kl-one']])
    expect(second.consumes.map(call => call.topics)).toEqual([['kl-two']])
  })

  it('runs the callback once and keeps its topic, through a configuration reload and a restart of the engine', async () => {
    onceCalls = 0
    let topic = 'kl-orders'
    const source: ConfigSource = {
      name: 'changing',
      live: true,
      load: () => [{ name: 'changing', data: { ...values({ topic }) } }],
    }
    const { config } = newConfiguration(schema).source(source).build()
    const broker = new FakeBroker()
    const app = createApplication({ config, profiles: ['kl-once'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kl')),
    )
    await app.run()
    const store = app.container.get(config.storeToken)
    topic = 'kl-moved'
    await store.reload()
    const reloaded = store.current.topic
    const engine = app.container.get(KafkaListenerContainer)
    await engine.stop()
    await engine.start()
    await app.close()

    expect(reloaded).toBe('kl-moved')
    expect(onceCalls).toBe(1)
    expect(broker.consumes.map(call => call.topics)).toEqual([['kl-orders'], ['kl-orders']])
  })

  it('fails start-up when the callback throws, before any consumer is created', async () => {
    const { created, error } = await refusalOf('kl-throws', values())

    expect(error).toBeInstanceOf(ErrKafkaListenerConfiguration)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_LISTENER_CONFIGURATION' })
    expect((error as ErrKafkaListenerConfiguration).cause).toBe(boom)
    // The listener's name is nowhere but in the message.
    expect((error as Error).message).toContain('"ThrowingConsumer.onOrder"')
    expect(created).toEqual([])
  })

  it('fails start-up when the callback sets no topic', async () => {
    const { created, error } = await refusalOf('kl-no-topic', values())

    expect(error).toBeInstanceOf(ErrKafkaMissingTopic)
    expect(created).toEqual([])
  })
})
