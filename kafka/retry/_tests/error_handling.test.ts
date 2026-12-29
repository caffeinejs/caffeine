import { newNoopLogger } from '@caffeinejs/application/logger'
import { describe, expect, it } from 'vitest'

import { FakeBroker } from '../../broker.testkit.js'
import { type KafkaMessage, type KafkaSettings, resolveConfig } from '../../config.js'
import { kRaw, type RawRecord } from '../../consumer/deser.js'
import { KafkaProducer } from '../../producer.js'
import { type DeadLetterOptions, deadLetterRecoverer } from '../error_handling.js'

class ErrBad extends Error {
  override name = 'ErrBad'
}

const context = { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' }

// A consumed record that kept no bytes, so its dead letter is sent from its deserialized key and value.
function withoutBytes(): KafkaMessage {
  return {
    key: 'k1',
    value: { id: 1 },
    topic: 'orders',
    partition: 3,
    offset: 7n,
    timestamp: 0n,
    headers: new Map(),
    headerEntries: [],
    leaderEpoch: 0,
    metadata: {},
    commit: () => {},
    toJSON: () => ({}) as never,
  }
}

function kafkaProducerOn(broker: FakeBroker, settings: Partial<KafkaSettings> = {}): KafkaProducer {
  const config = resolveConfig({ brokers: ['b'], ...settings }, { serializers: {}, deserializers: {} })
  return new KafkaProducer({
    name: 'default',
    config,
    clients: broker.clients(),
    log: newNoopLogger(),
  })
}

describe('deadLetterRecoverer', () => {
  it('deadLetterRecoverer rejects with the producer error, unwrapped and unreported, when a dead letter without bytes fails', async () => {
    const boom = new Error('down')
    const seen: unknown[] = []
    const broker = new FakeBroker({ sendError: message => (message.topic === 'orders-g.DLT' ? boom : undefined) })
    const kafkaProducer = kafkaProducerOn(broker, { onSendError: e => seen.push(e) })

    await expect(deadLetterRecoverer(kafkaProducer)(withoutBytes(), new Error('handler failed'), context)).rejects.toBe(
      boom,
    )
    expect(seen).toEqual([])
  })

  it.each([
    ['leader', { acks: 'leader', idempotent: false } as const, 1],
    ['all', { acks: 'all' } as const, -1],
  ])('sends a dead letter without bytes with the configured acks %s', async (_acks, producer, expected) => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker, { producer })

    await deadLetterRecoverer(kafkaProducer)(withoutBytes(), new Error('handler failed'), context)

    expect(broker.producerAcks).toEqual([expected])
    expect(broker.sent.map(message => message.topic)).toEqual(['orders-g.DLT'])
  })

  it('publishes to ${sourceTopic}-${groupID}.DLT with exception + provenance headers', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)

    await recover(withoutBytes(), new ErrBad('boom'), {
      attempt: 3,
      sourceTopic: 'orders',
      groupID: 'g',
      instance: 'default',
    })

    expect(broker.sent).toHaveLength(1)
    const message = broker.sent[0]!
    const headers = message.headers as Record<string, unknown>
    expect(message.topic).toBe('orders-g.DLT')
    expect(message.key).toBe('k1')
    expect(message.value).toEqual({ id: 1 })
    expect(headers['x-exception-class']?.toString()).toBe('ErrBad')
    expect(headers['x-exception-message']?.toString()).toBe('boom')
    expect(headers['x-original-topic']?.toString()).toBe('orders')
    expect(headers['x-original-partition']?.toString()).toBe('3')
    expect(headers['x-original-offset']?.toString()).toBe('7')
    expect(headers['x-attempts']?.toString()).toBe('3')
    // A stack trace names the service's files and code: it is left out unless asked for.
    expect(headers['x-exception-stacktrace']).toBeUndefined()
  })

  it('adds the stack trace only when asked', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer, { stackTrace: true })
    const error = new ErrBad('boom')

    await recover(withoutBytes(), error, { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    expect((broker.sent[0]!.headers as Record<string, unknown>)['x-exception-stacktrace']).toBe(error.stack)
  })

  it('stamps the original coordinates a retry-topic record carries', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const record: KafkaMessage = {
      ...withoutBytes(),
      topic: 'orders-g-retry-0',
      partition: 1,
      offset: 2n,
      headers: new Map([
        ['x-original-partition', Buffer.from('3')],
        ['x-original-offset', Buffer.from('7')],
      ]),
    }

    await recover(record, new ErrBad('boom'), { attempt: 2, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    const message = broker.sent[0]!
    const headers = message.headers as Record<string, unknown>
    expect(message.topic).toBe('orders-g.DLT')
    expect(headers['x-original-partition']?.toString()).toBe('3')
    expect(headers['x-original-offset']?.toString()).toBe('7')
  })

  it('stamps the record own coordinates on the source topic even when it carries original ones', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const record: KafkaMessage = {
      ...withoutBytes(),
      headers: new Map([
        ['x-original-partition', Buffer.from('9')],
        ['x-original-offset', Buffer.from('99')],
      ]),
    }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    const headers = broker.sent[0]!.headers as Record<string, unknown>
    expect(headers['x-original-partition']?.toString()).toBe('3')
    expect(headers['x-original-offset']?.toString()).toBe('7')
  })

  it('stamps the timestamp of a source-topic record, over one its producer stamped', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const record: KafkaMessage = {
      ...withoutBytes(),
      timestamp: 1_700_000_000_000n,
      headers: new Map([['x-original-timestamp', Buffer.from('1')]]),
    }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    const headers = broker.sent[0]!.headers as Record<string, unknown>
    expect(headers['x-original-timestamp']?.toString()).toBe('1700000000000')
  })

  it('keeps the original timestamp a retry-topic record carries, not the time it was forwarded', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const record: KafkaMessage = {
      ...withoutBytes(),
      topic: 'orders-g-retry-0',
      timestamp: 1_700_000_005_000n,
      headers: new Map([['x-original-timestamp', Buffer.from('1700000000000')]]),
    }

    await recover(record, new ErrBad('boom'), { attempt: 2, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    const headers = broker.sent[0]!.headers as Record<string, unknown>
    expect(headers['x-original-timestamp']?.toString()).toBe('1700000000000')
  })

  it('sends the raw key and value bytes of a record that carries them', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const raw: RawRecord = { captured: true, orderKey: 'k1', key: Buffer.from('k1'), value: Buffer.from([0xff, 0x00]) }
    const record: KafkaMessage = { ...withoutBytes(), metadata: { [kRaw]: raw } }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    expect(broker.sent).toHaveLength(1)
    const message = broker.sent[0]!
    const headers = message.headers as Record<string, unknown>
    expect(message.topic).toBe('orders-g.DLT')
    expect(message.key).toEqual(Buffer.from('k1'))
    expect(message.value).toEqual(Buffer.from([0xff, 0x00]))
    expect(headers['x-exception-class']).toBe('ErrBad')
    expect(headers['x-original-offset']).toBe('7')
  })

  describe.each([
    ['without captured bytes', {}],
    ['with captured bytes', { [kRaw]: { captured: true, key: Buffer.from('k1'), value: Buffer.from('v') } }],
  ])('for a record with headers, %s', (_kind, metadata) => {
    const bin = Buffer.from([0xff, 0x00])

    async function deadLetterOf(
      headers: Array<[string, Buffer | undefined]>,
      options?: DeadLetterOptions,
    ): Promise<Record<string, unknown>> {
      const broker = new FakeBroker()
      const recover = deadLetterRecoverer(kafkaProducerOn(broker), options)
      const record = { ...withoutBytes(), metadata, headers: new Map(headers), headerEntries: headers }
      await recover(record, new ErrBad('boom'), context)
      expect(broker.sent).toHaveLength(1)
      return broker.sent[0]!.headers as Record<string, unknown>
    }

    it('keeps their bytes, and a null one', async () => {
      const headers = await deadLetterOf([
        ['bin', bin],
        ['nul', undefined],
      ])

      expect(headers.bin).toBe(bin)
      expect('nul' in headers).toBe(true)
      expect(headers.nul).toBe(undefined)
      expect(headers['x-exception-class']).toBe('ErrBad')
    })

    it('says what failed here, over what an earlier dead letter said', async () => {
      const headers = await deadLetterOf([
        ['x-exception-class', Buffer.from('ErrEarlier')],
        ['x-attempts', Buffer.from('9')],
      ])

      expect(headers['x-exception-class']).toBe('ErrBad')
      expect(headers['x-attempts']).toBe('1')
    })

    it('keeps one named __proto__', async () => {
      const headers = await deadLetterOf([['__proto__', bin]])

      expect(Object.entries(headers)).toContainEqual(['__proto__', bin])
      expect(headers['x-exception-class']).toBe('ErrBad')
    })

    it('lets DeadLetterOptions.headers replace one', async () => {
      const headers = await deadLetterOf([['bin', bin]], { headers: () => ({ bin: 'replaced' }) })

      expect(headers.bin).toBe('replaced')
    })
  })

  it('passes a Buffer from DeadLetterOptions.headers unchanged, with and without captured bytes', async () => {
    const bin = Buffer.from([0xff, 0x00, 0x80])
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer, { headers: () => ({ bin }) })
    const raw: RawRecord = { captured: true, key: Buffer.from('k1'), value: Buffer.from('v') }

    await recover(withoutBytes(), new ErrBad('boom'), context)
    await recover({ ...withoutBytes(), metadata: { [kRaw]: raw } }, new ErrBad('boom'), context)

    expect((broker.sent[0]!.headers as Record<string, unknown>).bin).toBe(bin)
    expect((broker.sent[1]!.headers as Record<string, unknown>).bin).toBe(bin)
  })

  it('sends a captured null value as null', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const raw: RawRecord = { captured: true, key: Buffer.from('k1'), value: null }
    const record: KafkaMessage = { ...withoutBytes(), value: undefined, metadata: { [kRaw]: raw } }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    expect(broker.sent[0]!.value).toBe(null)
  })

  it('sends the deserialized key and value when the record kept no bytes', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer)
    const raw: RawRecord = { captured: false, orderKey: 'k1' }
    const record: KafkaMessage = { ...withoutBytes(), metadata: { [kRaw]: raw } }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupID: 'g', instance: 'default' })

    expect(broker.sent).toHaveLength(1)
    expect(broker.sent[0]!.key).toBe('k1')
    expect(broker.sent[0]!.value).toEqual({ id: 1 })
  })

  it('supports a custom topic', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = kafkaProducerOn(broker)
    const recover = deadLetterRecoverer(kafkaProducer, { topic: record => `dead.${record.topic}` })

    await recover(withoutBytes(), new Error('x'), {
      attempt: 1,
      sourceTopic: 'orders',
      groupID: 'g',
      instance: 'default',
    })

    expect(broker.sent[0]!.topic).toBe('dead.orders')
  })

  it('describes a thrown value that is not an Error by its text', async () => {
    const broker = new FakeBroker()

    await deadLetterRecoverer(kafkaProducerOn(broker))(withoutBytes(), 'out of stock', context)

    expect(broker.sent[0]!.headers).toMatchObject({
      'x-exception-class': 'Error',
      'x-exception-message': 'out of stock',
    })
  })
})
