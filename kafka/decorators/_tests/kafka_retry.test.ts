import { createApplication, newConfiguration } from '@caffeinejs/application'
import type { InferConfig } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { ErrKafkaListenerConfiguration } from '../../errors.js'
import { retryTopics, type RetryDelivery, type RetryTopic } from '../../retry/retry.js'
import { KafkaHandler } from '../kafka_handler.js'
import { KafkaListener } from '../kafka_listener.js'
import { KafkaRetry } from '../kafka_retry.js'

const schema = $t.Object({ retry: $t.Object({ attempts: $t.Integer() }) })
type AppConfig = InferConfig<typeof schema>

const configOf = (attempts: number) =>
  newConfiguration(schema)
    .source(new InlineConfigSource({ retry: { attempts } }))
    .build().config

let attempted = 0
let retried = deferred<string>()
let dispatched = deferred<unknown>()

@KafkaHandler()
@Profile('kr-attempts')
class AttemptsConsumer {
  @KafkaListener({ topics: 'kr-attempts' })
  @KafkaRetry<AppConfig>(({ config }) => ({ attempts: config.retry.attempts }))
  onOrder(): void {
    attempted++
    throw new Error('always')
  }
}

@KafkaHandler()
@Profile('kr-topics')
class TopicsConsumer {
  @KafkaListener({ topics: 'kr-topics' })
  @KafkaRetry<AppConfig>(({ config }) => retryTopics(config.retry))
  onOrder(message: KafkaMessage): void {
    if (message.topic === 'kr-topics') {
      throw new Error('first delivery')
    }
    retried.resolve(message.topic)
  }
}

// A strategy that is itself a function: a class with static methods.
class ClassStrategy {
  static topics(): RetryTopic[] {
    return []
  }

  static dispatch(delivery: RetryDelivery): Promise<void> {
    dispatched.resolve(delivery.message.value)
    return delivery.commitSuccess()
  }
}

@KafkaHandler()
@Profile('kr-function')
class FunctionStrategyConsumer {
  @KafkaListener({ topics: 'kr-function' })
  @KafkaRetry(ClassStrategy)
  onOrder(): void {}
}

const boom = new Error('the callback failed')

@KafkaHandler()
@Profile('kr-throws')
class ThrowingConsumer {
  @KafkaListener({ topics: 'kr-throws' })
  @KafkaRetry(() => {
    throw boom
  })
  onOrder(): void {}
}

describe('@KafkaRetry with a callback', () => {
  it('fails start-up when the callback throws, rather than start without its retries', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ config: configOf(3), profiles: ['kr-throws'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kr')),
    )

    const error: unknown = await app.run().catch((reason: unknown) => reason)
    await app.close()

    expect(error).toBeInstanceOf(ErrKafkaListenerConfiguration)
    expect((error as ErrKafkaListenerConfiguration).cause).toBe(boom)
    expect(broker.consumes).toEqual([])
  })

  it('retries as often as the configuration says', async () => {
    attempted = 0
    const broker = new FakeBroker()
    const app = createApplication({ config: configOf(3), profiles: ['kr-attempts'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kr')),
    )
    await app.run()

    broker.produce({ topic: 'kr-attempts', value: 'order' })
    await broker.committedOn('kr-attempts', 1)
    await app.close()

    expect(attempted).toBe(3)
  })

  it('retries through the topics of a strategy built from the configuration', async () => {
    retried = deferred<string>()
    const broker = new FakeBroker()
    const app = createApplication({ config: configOf(2), profiles: ['kr-topics'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kr')),
    )
    await app.run()

    broker.produce({ topic: 'kr-topics', value: 'order' })
    const topic = await retried.promise
    await app.close()

    expect(topic).toBe('kr-topics-kr-retry-0')
  })

  it('keeps a strategy that is itself a function', async () => {
    dispatched = deferred<unknown>()
    const broker = new FakeBroker()
    const app = createApplication({ config: configOf(2), profiles: ['kr-function'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('kr')),
    )
    await app.run()

    broker.produce({ topic: 'kr-function', value: 'order' })
    const value = await dispatched.promise
    await app.close()

    expect(value).toBe('order')
  })
})
