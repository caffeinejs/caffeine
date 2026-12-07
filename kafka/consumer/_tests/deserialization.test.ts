import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { DeserializationErrorRecord, KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import type { KafkaConfigurer } from '../../plugin.js'
import { KafkaTemplate } from '../../template.js'

// A value deserializer that always throws.
function throwingDeserializer(): never {
  throw new Error('cannot decode')
}

let delivered: KafkaMessage | undefined

// Both handlers live in this file; each test activates only its own through a profile.
@KafkaHandler()
@Profile('deser-error')
class DeserConsumer {
  @KafkaListener({ topic: 'de-topic', deserializers: { value: throwingDeserializer as never } })
  onEvent(message: KafkaMessage): void {
    delivered = message
  }
}

describe('deserialization-error path', () => {
  it('routes a deserialization failure to onDeserializationError, not the listener', async () => {
    delivered = undefined
    const received = deferred<{ error: unknown; record: DeserializationErrorRecord }>()

    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['deser-error'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupId('de-group')
          .onDeserializationError((error, record) => received.resolve({ error, record })),
      ),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaTemplate>(KafkaTemplate).send('de-topic', 'not-decodable')

    const { error, record } = await received.promise
    expect((error as Error).message).toBe('cannot decode')
    expect(record.topic).toBe('de-topic')
    expect(delivered).toBeUndefined() // listener never ran

    await built.close()
  })
})

// A tagged deserializer so we can prove the right one reached the right consumer.
function avroValue(data?: unknown): unknown {
  return { via: 'avro', data }
}

const jsonReceived = deferred<KafkaMessage>()
const avroReceived = deferred<KafkaMessage>()

@KafkaHandler()
@Profile('per-listener-deser')
class MixedFormatConsumer {
  @KafkaListener({ topic: 'pld-json' })
  onJson(message: KafkaMessage): void {
    jsonReceived.resolve(message)
  }

  @KafkaListener({ topic: 'pld-avro', deserializers: { value: avroValue as never } })
  onAvro(message: KafkaMessage): void {
    avroReceived.resolve(message)
  }
}

describe('per-listener deserializers', () => {
  it('runs the two listeners on separate consumers with their own deserializers', async () => {
    const broker = new FakeBroker({ applyDeserializers: true })
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(broker.clients(), configure) : KafkaWithClients(broker.clients(), i, configure)
    const app = createApplication({ profiles: ['per-listener-deser'] })
      // Instance default = identity (so the JSON side passes through); the avro listener overrides it.
      .install(
        kfk(k =>
          k
            .brokers('b')
            .groupId('pld-group')
            .deserializers({ value: ((d: unknown) => d) as never }),
        ),
      )
    const built = app
    await built.run()

    // one consumer per (groupId, deserializers): instance-default JSON + the avro override
    expect(broker.streams).toHaveLength(2)

    const template = built.container.get<KafkaTemplate>(KafkaTemplate)
    await template.send('pld-json', { plain: 1 })
    await template.send('pld-avro', { raw: 2 })

    expect((await jsonReceived.promise).value).toEqual({ plain: 1 })
    expect((await avroReceived.promise).value).toEqual({ via: 'avro', data: { raw: 2 } })

    await built.close()
  })
})
