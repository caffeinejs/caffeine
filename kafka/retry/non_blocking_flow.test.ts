import { createApplication } from '@caffeinejs/application'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker } from '../broker.testkit.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { KafkaRetry } from '../decorators/kafka_retry.js'
import { Kafka } from '../plugin.js'
import { KafkaTemplate } from '../template.js'
import { retryTopics } from './strategy.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

const GROUP = 'nb-group'

// Fails twice, then succeeds — proves a record walks the retry topics in-process without blocking the main topic.
let flowState: { attempts: number; done: ReturnType<typeof deferred<number>> }

@KafkaHandler()
class FlowConsumer {
  @KafkaListener({ topic: 'flow' })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 10 } }))
  onEvent(): void {
    flowState.attempts++
    if (flowState.attempts < 3) {
      throw new ErrBoom(`fail ${flowState.attempts}`)
    }
    flowState.done.resolve(flowState.attempts)
  }
}

// Always fails — proves exhaustion dead-letters with the journey headers.
let poisonSeen: ReturnType<typeof deferred<number>>

@KafkaHandler()
class PoisonConsumer {
  @KafkaListener({ topic: 'poison' })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 5 } }))
  onEvent(): void {
    poisonSeen.resolve(1)
    throw new ErrBoom('always')
  }
}

describe('non-blocking retry topics (end to end)', () => {
  it('walks a failing record through the retry topics until it succeeds', async () => {
    flowState = { attempts: 0, done: deferred() }
    const broker = new FakeBroker()
    const app = createApplication({}).install(Kafka(k => k.brokers('b').groupId(GROUP), { clients: broker.clients() }))
    const built = app
    await built.run()

    await built.container.get<KafkaTemplate>(KafkaTemplate).send('flow', { x: 1 })

    expect(await flowState.done.promise).toBe(3)
    // The record was forwarded through both retry tiers, not retried in place on the main topic.
    expect(broker.sent.some(message => message.topic === 'flow-retry-0')).toBe(true)
    expect(broker.sent.some(message => message.topic === 'flow-retry-1')).toBe(true)

    await built.close()
  })

  it('dead-letters a poison record after exhausting the retry topics', async () => {
    poisonSeen = deferred()
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      Kafka(k => k.brokers('b').groupId(GROUP).deadLetter(), { clients: broker.clients() }),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaTemplate>(KafkaTemplate).send('poison', { x: 1 })
    await poisonSeen.promise

    const [dlt] = await broker.sentTo('poison.DLT', 1)
    // The record walked the one retry tier before it was dead-lettered.
    expect(broker.sent.map(message => message.topic)).toEqual(['poison', 'poison-retry-0', 'poison.DLT'])
    expect((broker.sent[1].headers as Record<string, string>)['x-retry-attempt']).toBe('2')
    const headers = dlt.headers as Record<string, string>
    expect(headers['x-exception-class']).toBe('ErrBoom')
    expect(headers['x-original-topic']).toBe('poison')
    expect(headers['x-attempts']).toBe('2')

    await built.close()
  })
})
