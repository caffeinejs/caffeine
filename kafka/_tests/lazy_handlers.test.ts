import { createApplication } from '@caffeinejs/application'
import { Lazy, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { IKafkaListenerContainer } from '../symbols.js'

let built = 0

@KafkaHandler()
@Lazy()
@Profile('lazy-built')
class LazyConsumer {
  constructor() {
    built++
  }

  @KafkaListener({ topics: 'lazy-built', groupID: 'lazy-built' })
  on(): void {}
}

const boom = new Error('cannot build the handler')

@KafkaHandler()
@Lazy()
@Profile('lazy-failing')
class FailingLazyConsumer {
  constructor() {
    throw boom
  }

  @KafkaListener({ topics: 'lazy-failing', groupID: 'lazy-failing' })
  on(): void {}
}

describe('a lazy handler', () => {
  it('is built when the engine of its instance starts, not before', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['lazy-built'] })
      .install(KafkaWithClients(broker.clients(), 'other', k => k.brokers('b')))
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))
    onTestFinished(() => app.close())

    await app.bootstrap()
    expect(built).toBe(0)

    await app.container.get(IKafkaListenerContainer('other')).start()
    expect(built).toBe(0)

    await app.container.get(IKafkaListenerContainer()).start()
    expect(built).toBe(1)
  })

  it('fails run() when it cannot be built, before its instance consumes', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['lazy-failing'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b')),
    )
    onTestFinished(() => app.close())
    await app.bootstrap()

    await expect(app.run()).rejects.toBe(boom)
    expect(broker.consumes).toEqual([])
  })
})
