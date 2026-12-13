import { createApplication } from '@caffeinejs/application'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import { KafkaDeadLetter } from '../kafka_dead_letter.js'
import { KafkaHandler } from '../kafka_handler.js'
import { KafkaListener } from '../kafka_listener.js'

@KafkaHandler()
class DeadLetterConsumer {
  @KafkaListener({ topic: 'kdl-plain' })
  onPlain(): void {
    throw new Error('always')
  }

  @KafkaListener({ topic: 'kdl-default' })
  @KafkaDeadLetter()
  onDefault(): void {
    throw new Error('always')
  }

  @KafkaListener({ topic: 'kdl-own' })
  @KafkaDeadLetter({ topic: () => 'kdl-own-dead' })
  onOwn(): void {
    throw new Error('always')
  }
}

describe('@KafkaDeadLetter', () => {
  it('dead-letters the records of its listener only, when the instance dead-letters none', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupId('kdl')))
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
          .groupId('kdl')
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
})
