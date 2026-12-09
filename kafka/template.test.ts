import type { Container } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { noopSerializer } from '@platformatic/kafka'
import { describe, it, expect } from 'vitest'

import type { KafkaClients, KafkaSerializers, ProducerClient, ResolvedKafkaConfig } from './config.js'
import { resolveConnection } from './connection.js'
import type { KafkaRuntime } from './runtime.js'
import { kSendBytes } from './symbols.js'
import { KafkaTemplate } from './template.js'

interface Sent {
  messages: unknown[]
  /** The 0-based creation order of the producer that sent them. */
  producer: number
  /** The `acks` the send was made with. */
  acks: number | undefined
}

interface FakeRuntimeOptions {
  serializers?: KafkaSerializers
  producer?: ResolvedKafkaConfig['producer']
  /** The 0-based creation order of the producers whose `close()` rejects with `Error('close <order>')`. */
  rejectClose?: number[]
}

function fakeRuntime(options: FakeRuntimeOptions = {}): {
  runtime: KafkaRuntime
  sent: Sent[]
  configs: ResolvedKafkaConfig[]
  created: () => number
  closed: () => number
} {
  const sent: Sent[] = []
  const configs: ResolvedKafkaConfig[] = []
  let closedCount = 0

  const clients: KafkaClients = {
    createProducer(producerConfig) {
      const order = configs.length
      configs.push(producerConfig)
      const producer: ProducerClient = {
        send(sendOptions) {
          sent.push({ messages: sendOptions.messages, producer: order, acks: sendOptions.acks })
          return Promise.resolve()
        },
        close() {
          closedCount++
          return options.rejectClose?.includes(order) ? Promise.reject(new Error(`close ${order}`)) : Promise.resolve()
        },
      }
      return producer
    },
    createConsumer() {
      throw new Error('not used')
    },
  }

  const config: ResolvedKafkaConfig = {
    brokers: ['localhost:9092'],
    clientId: 'test',
    connection: resolveConnection({}),
    producer: options.producer ?? { acks: -1, idempotent: true, compression: 'none' },
    consumer: {},
    ackMode: 'auto',
    fallbackMode: 'earliest',
    drainTimeout: 20 * Second,
    concurrency: 1,
    maxBuffered: 1024,
    serializers: options.serializers ?? {},
    deserializers: {},
    topicProvisioning: { autoCreate: true, partitions: 1 },
  }

  return {
    runtime: { name: 'test', container: {} as Container, config, clients },
    sent,
    configs,
    created: () => configs.length,
    closed: () => closedCount,
  }
}

describe('KafkaTemplate', () => {
  it('sends a single value with key/headers/partition', async () => {
    const { runtime, sent } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    await template.send('orders', { id: 1 }, { key: 'k1', headers: { source: 'test' }, partition: 2 })

    expect(sent).toHaveLength(1)
    expect(sent[0].messages).toEqual([
      { topic: 'orders', value: { id: 1 }, key: 'k1', headers: { source: 'test' }, partition: 2 },
    ])
  })

  it('creates the producer lazily and reuses it across sends', async () => {
    const { runtime, created } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    expect(created()).toBe(0)
    await template.send('t', 1)
    await template.send('t', 2)
    expect(created()).toBe(1)
  })

  it('sends a fully-formed message and a batch', async () => {
    const { runtime, sent } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    await template.sendMessage({ topic: 't', value: 'v', key: 'k' })
    await template.sendBatch([
      { topic: 'a', value: 1 },
      { topic: 'b', value: 2 },
    ])

    expect(sent[0].messages).toHaveLength(1)
    expect(sent[1].messages).toHaveLength(2)
  })

  it('does not send an empty batch', async () => {
    const { runtime, sent, created } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    await template.sendBatch([])
    expect(sent).toHaveLength(0)
    expect(created()).toBe(0)
  })

  it('closes the producer only when one was created', async () => {
    const { runtime, closed } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    await template.close()
    expect(closed()).toBe(0)

    await template.send('t', 1)
    await template.close()
    expect(closed()).toBe(1)
  })

  it('sends with acks all on every path', async () => {
    const { runtime, sent } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    await template.send('t', 1)
    await template.sendMessage({ topic: 't', value: 1 })
    await template.sendBatch([{ topic: 't', value: 1 }])
    await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

    expect(sent.map(entry => entry.acks)).toEqual([-1, -1, -1, -1])
  })

  it('sends with the configured acks on every path', async () => {
    const { runtime, sent } = fakeRuntime({ producer: { acks: 1, idempotent: false, compression: 'none' } })
    const template = new KafkaTemplate(runtime)

    await template.send('t', 1)
    await template.sendMessage({ topic: 't', value: 1 })
    await template.sendBatch([{ topic: 't', value: 1 }])
    await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

    expect(sent.map(entry => entry.acks)).toEqual([1, 1, 1, 1])
  })

  it('sends a Buffer header unchanged', async () => {
    const { runtime, sent } = fakeRuntime()
    const template = new KafkaTemplate(runtime)
    const bytes = Buffer.from([0, 255])

    await template.send('t', 1, { headers: { bin: bytes } })

    const [message] = sent[0].messages as Array<{ headers: Record<string, unknown> }>
    expect(message.headers.bin).toBe(bytes)
  })

  describe('[kSendBytes]', () => {
    it('sends bytes through one producer with pass-through key and value serializers', async () => {
      const serializers: KafkaSerializers = { key: () => undefined, value: () => undefined }
      const { runtime, sent, configs } = fakeRuntime({ serializers })
      const template = new KafkaTemplate(runtime)
      const key = Buffer.from('k')
      const value = Buffer.from([0xff, 0x00])

      await template[kSendBytes]({ topic: 'dlt', key, value, headers: { h: '1' } })
      await template[kSendBytes]({ topic: 'dlt', key: null, value: null, headers: {} })

      expect(configs).toHaveLength(1)
      expect(configs[0].serializers.key).toBe(noopSerializer)
      expect(configs[0].serializers.value).toBe(noopSerializer)
      expect(Object.keys(configs[0].serializers).sort()).toEqual(['key', 'value'])
      expect(sent).toEqual([
        { producer: 0, acks: -1, messages: [{ topic: 'dlt', key, value, headers: { h: '1' } }] },
        { producer: 0, acks: -1, messages: [{ topic: 'dlt', key: null, value: null, headers: {} }] },
      ])
    })

    it('keeps the instance serializers on the producer of send', async () => {
      const serializers: KafkaSerializers = { key: () => undefined, value: () => undefined }
      const { runtime, configs } = fakeRuntime({ serializers })
      const template = new KafkaTemplate(runtime)

      await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })
      await template.send('t', 1)

      expect(configs).toHaveLength(2)
      expect(configs[1].serializers).toBe(serializers)
    })

    it('closes both producers', async () => {
      const { runtime, closed } = fakeRuntime()
      const template = new KafkaTemplate(runtime)
      await template.send('t', 1)
      await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await template.close()
      await template.close()

      expect(closed()).toBe(2)
    })

    it('closes the bytes producer when closing the other rejects, and rethrows that error', async () => {
      const { runtime, closed } = fakeRuntime({ rejectClose: [0] })
      const template = new KafkaTemplate(runtime)
      await template.send('t', 1)
      await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await expect(template.close()).rejects.toThrow('close 0')

      expect(closed()).toBe(2)
    })

    it('rethrows the first error when both closes reject', async () => {
      const { runtime, closed } = fakeRuntime({ rejectClose: [0, 1] })
      const template = new KafkaTemplate(runtime)
      await template.send('t', 1)
      await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await expect(template.close()).rejects.toThrow('close 0')

      expect(closed()).toBe(2)
    })

    it('rejects with the bytes producer error when only that close rejects', async () => {
      const { runtime, closed } = fakeRuntime({ rejectClose: [1] })
      const template = new KafkaTemplate(runtime)
      await template.send('t', 1)
      await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await expect(template.close()).rejects.toThrow('close 1')

      expect(closed()).toBe(2)
    })
  })
})
