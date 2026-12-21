import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import { ErrKafkaMissingGroupID, ErrKafkaMissingTopic } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'

// Each class below declares a listener that could start, then one that cannot.
@KafkaHandler()
@Profile('reg-no-topic')
class NoTopicConsumer {
  @KafkaListener({ topics: 'reg-valid', groupID: 'reg-valid' })
  onValid(): void {}

  @KafkaListener(o => {
    o.groupID = 'reg'
  })
  on(): void {}
}

@KafkaHandler()
@Profile('reg-empty-topics')
class EmptyTopicsConsumer {
  @KafkaListener({ topics: 'reg-valid', groupID: 'reg-valid' })
  onValid(): void {}

  @KafkaListener({ topics: [], groupID: 'reg' })
  on(): void {}
}

// A retry policy on a method nobody marked as a listener.
@KafkaHandler()
@Profile('reg-no-listener')
class NoListenerConsumer {
  @KafkaListener({ topics: 'reg-valid', groupID: 'reg-valid' })
  onValid(): void {}

  @KafkaRetry({ attempts: 2 })
  on(): void {}
}

@KafkaHandler()
@Profile('reg-no-group')
class NoGroupConsumer {
  @KafkaListener({ topics: 'reg-valid', groupID: 'reg-valid' })
  onValid(): void {}

  @KafkaListener({ topics: 'reg-orders' })
  on(): void {}
}

@KafkaHandler()
@Profile('reg-spaced-group')
class SpacedGroupConsumer {
  @KafkaListener({ topics: 'reg-valid', groupID: 'reg-valid' })
  onValid(): void {}

  @KafkaListener({ topics: 'reg-orders', groupID: 'reg orders' })
  on(): void {}
}

// Starts an application whose instance sets no group id unless `configure` does, and returns what its start rejected with and the groups it
// created a consumer for.
async function refusalOf(profile: string, configure: (k: KafkaBuilder) => KafkaBuilder = k => k) {
  const clients = new FakeBroker().clients()
  const created: string[] = []
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(
      {
        ...clients,
        createConsumer: (config, groupID, instance) => {
          created.push(groupID)
          return clients.createConsumer(config, groupID, instance)
        },
      },
      k => configure(k.brokers('b')),
    ),
  )
  const error: unknown = await app.run().then(
    () => undefined,
    (reason: unknown) => reason,
  )
  await app.close()
  return { created, error }
}

describe('a listener that cannot subscribe', () => {
  it.each([
    ['names no topic', 'reg-no-topic'],
    ['lists no topics', 'reg-empty-topics'],
    ['lacks @KafkaListener', 'reg-no-listener'],
  ])('fails start-up when it %s, before any consumer is created', async (_reason, profile) => {
    const { created, error } = await refusalOf(profile)

    expect(error).toBeInstanceOf(ErrKafkaMissingTopic)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_MISSING_TOPIC' })
    expect(created).toEqual([])
  })

  it('fails start-up when neither it nor its instance sets a group id, before any consumer is created', async () => {
    const { created, error } = await refusalOf('reg-no-group')

    expect(error).toBeInstanceOf(ErrKafkaMissingGroupID)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_MISSING_GROUP_ID' })
    expect(created).toEqual([])
  })

  it.each([
    ['its own', 'reg-spaced-group', (k: KafkaBuilder) => k],
    ["its instance's", 'reg-no-group', (k: KafkaBuilder) => k.groupID('reg orders')],
  ])(
    'fails start-up in strict mode when %s group id holds a space, before any consumer is created',
    async (_whose, profile, configure) => {
      const { created, error } = await refusalOf(profile, k => configure(k).client({ strict: true }))

      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
      expect(created).toEqual([])
      expect((await refusalOf(profile, configure)).error).toBe(undefined)
    },
  )
})
