import { createApplication, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { Conditional, Profile } from '@caffeinejs/di'
import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { deferred, FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import type { KafkaMessage } from '../config.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'

const schema = z.object({ payments: z.object({ gateway: z.enum(['stripe', 'adyen']) }) })
type AppConfig = z.infer<typeof schema>

interface PaymentHandler {
  onPayment(message: KafkaMessage<string>): void
}

let calls: Array<{ by: string; value: string }>
let received: ReturnType<typeof deferred<void>>

beforeEach(() => {
  calls = []
  received = deferred()
})

function record(by: string, message: KafkaMessage<string>): void {
  calls.push({ by, value: message.value })
  received.resolve()
}

// Both handlers of a pair read one topic, each in its own group: were both registered, both would receive the record.

@KafkaHandler()
@Conditional<AppConfig>(c => c.config(config => config.payments.gateway === 'stripe'))
@Profile('ch-config')
class StripePaymentConsumer implements PaymentHandler {
  @KafkaListener({ topic: 'ch-payments', groupId: 'ch-stripe' })
  onPayment(message: KafkaMessage<string>): void {
    record('ch-stripe', message)
  }
}

@KafkaHandler()
@Conditional<AppConfig>(c => c.config(config => config.payments.gateway === 'adyen'))
@Profile('ch-config')
class AdyenPaymentConsumer implements PaymentHandler {
  @KafkaListener({ topic: 'ch-payments', groupId: 'ch-adyen' })
  onPayment(message: KafkaMessage<string>): void {
    record('ch-adyen', message)
  }
}

@KafkaHandler()
@Profile('ch-custom')
class CustomPaymentConsumer implements PaymentHandler {
  @KafkaListener({ topic: 'ch-payments', groupId: 'ch-custom' })
  onPayment(message: KafkaMessage<string>): void {
    record('ch-custom', message)
  }
}

@KafkaHandler()
@Conditional(c => c.missing(CustomPaymentConsumer))
@Profile('ch-fallback')
class FallbackPaymentConsumer implements PaymentHandler {
  @KafkaListener({ topic: 'ch-payments', groupId: 'ch-fallback' })
  onPayment(message: KafkaMessage<string>): void {
    record('ch-fallback', message)
  }
}

describe('two handlers of one interface, registered on a condition', () => {
  it.each([
    { gateway: 'stripe', used: StripePaymentConsumer, unused: AdyenPaymentConsumer, groupId: 'ch-stripe' },
    { gateway: 'adyen', used: AdyenPaymentConsumer, unused: StripePaymentConsumer, groupId: 'ch-adyen' },
  ])('consumes only with the one the configuration selects ($gateway)', async ({ gateway, used, unused, groupId }) => {
    const broker = new FakeBroker()
    const { config } = newConfiguration(schema)
      .source(new InlineConfigSource({ payments: { gateway } }))
      .build()
    const app = createApplication({ profiles: ['ch-config'], config }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b')),
    )
    await app.run()

    broker.produce({ topic: 'ch-payments', value: 'paid' })
    await received.promise
    // Closing waits for the records in flight, so a second handler would have been called by now.
    await app.close()

    expect(app.container.has(used)).toBe(true)
    expect(app.container.has(unused)).toBe(false)
    expect(broker.consumes.map(consume => consume.groupId)).toEqual([groupId])
    expect(calls).toEqual([{ by: groupId, value: 'paid' }])
  })

  it.each([
    { when: 'the other is absent', profiles: ['ch-fallback'], groupId: 'ch-fallback' },
    { when: 'the other is present', profiles: ['ch-fallback', 'ch-custom'], groupId: 'ch-custom' },
  ])('consumes only with $groupId when a fallback is declared and $when', async ({ profiles, groupId }) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles }).install(KafkaWithClients(broker.clients(), k => k.brokers('b')))
    await app.run()

    broker.produce({ topic: 'ch-payments', value: 'paid' })
    await received.promise
    await app.close()

    expect(app.container.has(FallbackPaymentConsumer)).toBe(groupId === 'ch-fallback')
    expect(app.container.has(CustomPaymentConsumer)).toBe(groupId === 'ch-custom')
    expect(broker.consumes.map(consume => consume.groupId)).toEqual([groupId])
    expect(calls).toEqual([{ by: groupId, value: 'paid' }])
  })
})
