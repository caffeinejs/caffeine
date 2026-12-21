import { createApplication, newConfiguration } from '@caffeinejs/application'
import type { InferConfig } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import { ErrKafkaListenerConfiguration } from '../../errors.js'
import { KafkaDeadLetter } from '../kafka_dead_letter.js'
import { KafkaHandler } from '../kafka_handler.js'
import { KafkaListener } from '../kafka_listener.js'

@KafkaHandler()
class DeadLetterConsumer {
  @KafkaListener({ topics: 'kdl-plain' })
  onPlain(): void {
    throw new Error('always')
  }

  @KafkaListener({ topics: 'kdl-default' })
  @KafkaDeadLetter()
  onDefault(): void {
    throw new Error('always')
  }

  @KafkaListener({ topics: 'kdl-own' })
  @KafkaDeadLetter({ topic: () => 'kdl-own-dead' })
  onOwn(): void {
    throw new Error('always')
  }
}

const schema = $t.Object({ dead: $t.String() })
type AppConfig = InferConfig<typeof schema>

@KafkaHandler()
@Profile('kdl-config')
class ConfiguredConsumer {
  @KafkaListener({ topics: 'kdl-config' })
  @KafkaDeadLetter<AppConfig>((o, { config }) => {
    o.topic = () => config.dead
  })
  onConfigured(): void {
    throw new Error('always')
  }
}

const boom = new Error('the callback failed')

@KafkaHandler()
@Profile('kdl-throws')
class ThrowingConsumer {
  @KafkaListener({ topics: 'kdl-throws' })
  @KafkaDeadLetter(() => {
    throw boom
  })
  onOrder(): void {}
}

describe('@KafkaDeadLetter', () => {
  it('dead-letters the records of its listener only, when the instance dead-letters none', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kdl')))
    await app.run()

    broker.produce({ topic: 'kdl-plain', value: 'plain' })
    broker.produce({ topic: 'kdl-default', value: 'default' })
    await Promise.all([broker.committedOn('kdl-plain', 1), broker.committedOn('kdl-default', 1)])
    await app.close()

    expect(broker.sent.map(message => [message.topic, message.value])).toEqual([['kdl-default-kdl.DLT', 'default']])
  })

  it('wins over the dead-letter options of the instance', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID('kdl')
          .deadLetter({ topic: () => 'kdl-instance-dead' }),
      ),
    )
    await app.run()

    broker.produce({ topic: 'kdl-plain', value: 'plain' })
    broker.produce({ topic: 'kdl-own', value: 'own' })
    await Promise.all([broker.committedOn('kdl-plain', 1), broker.committedOn('kdl-own', 1)])
    await app.close()

    expect(new Map(broker.sent.map(message => [message.value, message.topic]))).toEqual(
      new Map([
        ['plain', 'kdl-instance-dead'],
        ['own', 'kdl-own-dead'],
      ]),
    )
  })

  it('fails start-up when the callback throws, rather than dead-letter to the default topic', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['kdl-throws'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kdl')),
    )

    const error: unknown = await app.run().catch((reason: unknown) => reason)
    await app.close()

    expect(error).toBeInstanceOf(ErrKafkaListenerConfiguration)
    expect((error as ErrKafkaListenerConfiguration).cause).toBe(boom)
    expect(broker.consumes).toEqual([])
  })

  it('publishes to the dead-letter topic its configuration names', async () => {
    const broker = new FakeBroker()
    const config = newConfiguration(schema)
      .source(new InlineConfigSource({ dead: 'kdl-config-dead' }))
      .build().config
    const app = createApplication({ config, profiles: ['kdl-config'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kdl')),
    )
    await app.run()

    broker.produce({ topic: 'kdl-config', value: 'configured' })
    await broker.sentTo('kdl-config-dead', 1)
    await app.close()

    expect(broker.sent.map(message => [message.topic, message.value])).toEqual([['kdl-config-dead', 'configured']])
  })
})
