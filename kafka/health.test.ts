import { createApplication } from '@caffeinejs/application'
import { HealthIndicator, type HealthReport, up } from '@caffeinejs/application/health'
import { describe, expect, it } from 'vitest'

import { KafkaWithClients } from './broker.testkit.js'
import type { ConsumerClient, KafkaClients, LibraryProducer } from './config.js'
import type { KafkaContainerStatus } from './consumer/consumer.js'
import { KafkaHealthIndicator } from './health.js'
import { IKafkaListenerContainer } from './symbols.js'

function indicator(name: string, status: KafkaContainerStatus, indicatorName = 'kafka'): KafkaHealthIndicator {
  return new KafkaHealthIndicator({ name, status: () => status }, indicatorName)
}

describe('KafkaHealthIndicator', () => {
  it('reports up while its instance is running', () => {
    expect(indicator('default', 'running').check()).toEqual({ status: 'up', data: { status: 'running' } })
  })

  it('tolerates a rebalance, which is a normal part of group membership', () => {
    expect(indicator('default', 'rebalancing').check()).toEqual({ status: 'up', data: { status: 'rebalancing' } })
  })

  it('reports down and names the instance that stopped consuming', () => {
    expect(indicator('audit', 'stopped', 'kafka:audit').check()).toEqual({
      status: 'down',
      detail: 'audit is stopped',
      data: { status: 'stopped' },
    })
  })

  it('reports down before the consumers have started', () => {
    expect(indicator('default', 'idle').check()).toEqual({
      status: 'down',
      detail: 'default is idle',
      data: { status: 'idle' },
    })
  })

  it('reports down while a consumer stays disconnected from its broker past the grace', () => {
    expect(indicator('default', 'disconnected').check()).toEqual({
      status: 'down',
      detail: 'default is disconnected',
      data: { status: 'disconnected' },
    })
  })

  it('answers to the name it was given', () => {
    expect(indicator('audit', 'running', 'kafka:audit').name).toBe('kafka:audit')
  })

  it('contributes to readiness only, never to liveness', () => {
    expect(indicator('default', 'running').groups).toEqual(['readiness'])
  })
})

function noopClients(): KafkaClients {
  const producer = { send: () => Promise.resolve({}), close: () => Promise.resolve() } as unknown as LibraryProducer
  const consumer: ConsumerClient = {
    consume: () =>
      Promise.resolve(Object.assign({ async *[Symbol.asyncIterator]() {} }, { close: () => Promise.resolve() })),
    close: () => Promise.resolve(),
  }
  return { createProducer: () => producer, createConsumer: () => consumer }
}

class Database extends HealthIndicator {
  get name(): string {
    return 'database'
  }

  check(): HealthReport {
    return up()
  }
}

const names = (indicators: readonly HealthIndicator[]): string[] => indicators.map(i => i.name)

// Kafka's indicator used to register only while nothing else extended HealthIndicator, so an application with a
// check of its own lost Kafka's readiness without a word. Readiness is now something each instance asks for.
describe('Kafka(k => k.health())', () => {
  it('registers no indicator unless an instance asks for one', async () => {
    const app = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('localhost:9092')))
    await app.bootstrap()

    expect(names(app.container.getManyOptional(HealthIndicator))).not.toContain('kafka')

    await app.close()
  })

  it('registers the indicator next to one the application bound', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('localhost:9092').health()),
    )
    app.container.bind(Database, t => t.toSelf().extends(HealthIndicator))
    await app.bootstrap()

    expect(names(app.container.getMany(HealthIndicator)).sort()).toEqual(['database', 'kafka'])

    await app.close()
  })

  it('reports only the instances that asked for it', async () => {
    const app = createApplication({})
      .install(KafkaWithClients(noopClients(), k => k.brokers('localhost:9092').health()))
      .install(KafkaWithClients(noopClients(), 'audit', k => k.brokers('localhost:9092')))
    await app.bootstrap()

    expect(names(app.container.getMany(HealthIndicator))).toEqual(['kafka'])

    await app.close()
  })

  it('reports each instance from its own engine', async () => {
    const app = createApplication({})
      .install(KafkaWithClients(noopClients(), k => k.brokers('localhost:9092').health()))
      .install(KafkaWithClients(noopClients(), 'audit', k => k.brokers('localhost:9092').health()))
    await app.run()

    await app.container.get(IKafkaListenerContainer('audit')).stop()
    const outcomes = (await app.health.readiness()).outcomes

    expect(outcomes.find(o => o.name === 'kafka')).toMatchObject({ status: 'up', data: { status: 'running' } })
    expect(outcomes.find(o => o.name === 'kafka:audit')).toMatchObject({
      status: 'down',
      detail: 'audit is stopped',
      data: { status: 'stopped' },
    })

    await app.close()
  })

  it('leaves a named instance in readiness when kafka is excluded', async () => {
    const app = createApplication({})
      .install(KafkaWithClients(noopClients(), k => k.brokers('localhost:9092').health()))
      .install(KafkaWithClients(noopClients(), 'audit', k => k.brokers('localhost:9092').health()))
    await app.run()

    const outcomes = (await app.health.readiness({ exclude: ['kafka'] })).outcomes

    expect(outcomes.map(o => o.name)).toEqual(['kafka:audit'])

    await app.close()
  })
})
