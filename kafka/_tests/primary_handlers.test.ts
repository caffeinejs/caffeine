import { createApplication } from '@caffeinejs/application'
import { Primary } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import type { KafkaMessage } from '../config.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'

const order = deferred<string>()
const user = deferred<string>()

@KafkaHandler()
@Primary()
class OrdersConsumer {
  @KafkaListener({ topics: 'primary-orders', groupID: 'primary-orders' })
  on(message: KafkaMessage<string>): void {
    order.resolve(message.value)
  }
}

@KafkaHandler()
@Primary()
class UsersConsumer {
  @KafkaListener({ topics: 'primary-users', groupID: 'primary-users' })
  on(message: KafkaMessage<string>): void {
    user.resolve(message.value)
  }
}

describe('handlers marked as primary', () => {
  it('calls two unrelated handlers that are both primary', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b:9092')))
    onTestFinished(() => app.close())
    await app.run()

    broker.produce({ topic: 'primary-orders', value: 'order' })
    broker.produce({ topic: 'primary-users', value: 'user' })

    expect(await order.promise).toBe('order')
    expect(await user.promise).toBe('user')
  })
})
