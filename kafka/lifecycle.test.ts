import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from './broker.testkit.js'
import type { ConsumerClient, KafkaClients, ProducerClient } from './config.js'
import { KafkaHandler } from './decorators/kafka_handler.js'
import { KafkaListener } from './decorators/kafka_listener.js'
import { ErrKafkaUnknownInstance } from './errors.js'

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
