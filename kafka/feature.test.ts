import { createApplication, ErrFeatureAlreadyInstalled } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { describe, it, expect } from 'vitest'

import { ErrKafkaMissingBrokers } from './errors.js'
import { Kafka, type KafkaConfigurer } from './feature.js'
import { KafkaListenerContainer } from './index.js'
import { kafkaTemplate, Keys } from './symbols.js'
import { KafkaTemplate } from './template.js'

describe('kafka feature', () => {
  it('returns the same builder from .install()', () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? Kafka(configure) : Kafka(i, configure)
    const app = createApplication({})
    expect(app.install(kfk(k => k.brokers('localhost:9092')))).toBe(app)
  })

  it('binds the default template and a labelled engine through configure()', async () => {
    const container = new CaffeineIoC()
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? Kafka(configure) : Kafka(i, configure)
    const app = createApplication({ container }).install(kfk(k => k.brokers('localhost:9092').groupId('g')))

    const built = app
    await built.bootstrap()

    expect(built.container.getOptional(KafkaTemplate)).toBeInstanceOf(KafkaTemplate)
    // default template is also reachable by its instance key (name alias)
    expect(built.container.getOptional(kafkaTemplate('default'))).toBe(built.container.getOptional(KafkaTemplate))
    expect(built.container.getBindingsByLabel(Keys.KAFKA_CONTAINER)).toHaveLength(1)

    await built.close()
  })

  it('binds the default instance engine under the KafkaListenerContainer class', async () => {
    const built = createApplication({})
      .install(Kafka(k => k.brokers('b1').groupId('g')))
      .install(Kafka('orders', k => k.brokers('b2').groupId('g')))
    await built.bootstrap()

    expect(built.container.get(KafkaListenerContainer).name).toBe('default')

    await built.close()
  })

  it('binds distinct templates for multiple named instances', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? Kafka(configure) : Kafka(i, configure)
    const app = createApplication({})
      .install(kfk(k => k.brokers('b1').groupId('g')))
      .install(kfk(k => k.brokers('b2').groupId('g'), 'orders'))

    const built = app
    await built.bootstrap()

    const def = built.container.getOptional(KafkaTemplate)
    const orders = built.container.getOptional(kafkaTemplate('orders'))
    expect(def).toBeInstanceOf(KafkaTemplate)
    expect(orders).toBeInstanceOf(KafkaTemplate)
    expect(def).not.toBe(orders)
    expect(built.container.getBindingsByLabel(Keys.KAFKA_CONTAINER)).toHaveLength(2)

    await built.close()
  })

  // Brokers may arrive from the builder or from the configuration, so the first moment the answer is known is
  // when the feature bootstraps. It fails there, naming the real problem rather than arriving wrapped as a
  // configuration failure.
  it('rejects at bootstrap() when an instance has no brokers', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? Kafka(configure) : Kafka(i, configure)
    const app = createApplication({}).install(kfk(k => k.groupId('g'))) // no brokers

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrKafkaMissingBrokers)
  })

  it('names the feature calls that set the brokers when an instance has none', async () => {
    const app = createApplication({}).install(Kafka(k => k.groupId('g')))

    const err: unknown = await app.bootstrap().catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ErrKafkaMissingBrokers)
    // The feature is configured through its builder or its configuration block: the fix names both.
    expect((err as Error).message).toContain('k.brokers("localhost:9092")')
    expect((err as Error).message).toContain('"brokers" in the configuration block')
  })

  it('throws when the same instance is installed twice', () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? Kafka(configure) : Kafka(i, configure)
    expect(() => createApplication({}).install(kfk()).install(kfk())).toThrow(ErrFeatureAlreadyInstalled)
    expect(() => createApplication({}).install(kfk(undefined, 'orders')).install(kfk(undefined, 'orders'))).toThrow(
      ErrFeatureAlreadyInstalled,
    )
  })
})
