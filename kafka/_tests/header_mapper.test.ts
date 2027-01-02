import { createApplication } from '@caffeinejs/application'
import { $t } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import type { KafkaHeaderValue, KafkaMessage } from '../config.js'
import type { KafkaContext } from '../consumer/context.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { KafkaParams } from '../decorators/kafka_params.js'
import { ErrKafkaBatchRecord, ErrKafkaDeserialization, ErrKafkaInvalidValue } from '../errors.js'
import type { KafkaHeaderMapper } from '../header_mapper.js'
import type { KafkaBuilder } from '../kafka_builder.js'
import type { KafkaFailure } from '../observability/observability.js'
import { KafkaProducer } from '../producer.js'
import type { RecoverContext } from '../retry/error_handling.js'
import { IKafkaProducer, RetryHeaders } from '../symbols.js'

const TYPES = 'spring_json_header_types'
const BIN = Buffer.from([0xff, 0x00])

// The headers a Spring Kafka application writes: text as it is, any other type as JSON, bytes as they are, and the type
// of each but the bytes in a header of its own.
const SPRING = {
  source: Buffer.from('checkout'),
  tenant: Buffer.from('{"id":"t1"}'),
  count: Buffer.from('3'),
  'x-bin': BIN,
  [TYPES]: Buffer.from('{"source":"java.lang.String","tenant":"java.util.LinkedHashMap","count":"java.lang.Integer"}'),
}

const MAPPED = new Map<string, unknown>([
  ['source', 'checkout'],
  ['tenant', { id: 't1' }],
  ['count', 3],
  ['x-bin', BIN],
])

const springMapper: KafkaHeaderMapper = {
  read: headers => {
    const types = new Map(Object.entries(JSON.parse(headers.get(TYPES)?.toString() ?? '{}') as Record<string, string>))
    // Changed in place: what the package forwards must not lose it.
    headers.delete(TYPES)
    return new Map(
      [...headers].map(([name, bytes]): [string, unknown] => {
        const type = types.get(name)
        if (type === undefined || bytes === undefined) {
          return [name, bytes]
        }
        return [name, type === 'java.lang.String' ? bytes.toString() : JSON.parse(bytes.toString())]
      }),
    )
  },
  write: headers => new Map([...headers].map(([name, value]) => [name, `written:${String(value)}`])),
}

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

// Fails on the header a test marks a record with, as `JSON.parse` fails on text that is not JSON.
const unreadable = new ErrBoom('cannot read the headers')
const failingMapper: KafkaHeaderMapper = {
  read: headers => {
    if (headers.has('bad')) {
      throw unreadable
    }
    return new Map([['read', 'yes']])
  },
}

// What the listeners of this file received, reset by `boot`.
let handled: KafkaMessage[] = []
let batches: KafkaMessage[][] = []

const headersOf = (messages: readonly KafkaMessage[]): unknown[] => messages.map(message => message.headers)

@KafkaHandler()
@Profile('hm-orders')
class OrdersConsumer {
  @KafkaListener({ topics: 'hm-orders', groupID: 'hm-g' })
  onOrder(message: KafkaMessage): void {
    handled.push(message)
  }
}

@KafkaHandler()
@Profile('hm-fails')
class FailingConsumer {
  @KafkaListener({ topics: 'hm-fails', groupID: 'hm-fails-g' })
  onOrder(message: KafkaMessage): void {
    handled.push(message)
    throw new ErrBoom('cannot place the order')
  }
}

const orderSchema = $t.Object({ id: $t.String(), qty: $t.Integer({ default: 1 }) })

@KafkaHandler()
@Profile('hm-schema')
class SchemaConsumer {
  @KafkaListener({ topics: 'hm-schema', groupID: 'hm-schema-g', schema: { value: orderSchema } })
  onOrder(message: KafkaMessage): void {
    handled.push(message)
  }
}

@KafkaHandler()
@Profile('hm-batch')
class BatchConsumer {
  @KafkaListener({ topics: 'hm-batch', groupID: 'hm-batch-g', batch: 10 })
  onOrders(messages: KafkaMessage[]): void {
    batches.push(messages)
  }

  @KafkaListener({ topics: 'hm-batch-schema', groupID: 'hm-batch-schema-g', batch: 10, schema: { value: orderSchema } })
  onChecked(messages: KafkaMessage[]): void {
    batches.push(messages)
  }
}

@KafkaHandler()
@Profile('hm-sends')
class SendingConsumer {
  @KafkaListener({ topics: 'hm-sends', groupID: 'hm-sends-g' })
  @KafkaParams(k => [k.context()])
  async onOrder(ctx: KafkaContext): Promise<void> {
    await ctx.send('hm-out', 'done', { headers: { source: 'handler' } })
    throw new ErrBoom('cannot place the order')
  }
}

@KafkaHandler()
@Profile('hm-dead')
class MappedDeadLetters {
  @KafkaListener({ topics: 'hm-orders-hm-g.DLT', groupID: 'hm-dead-g' })
  onDead(message: KafkaMessage): void {
    handled.push(message)
  }
}

@KafkaHandler({ instance: 'dead' })
@Profile('hm-dead')
class RawDeadLetters {
  readonly received: KafkaMessage[] = []

  @KafkaListener({ topics: 'hm-orders-hm-g.DLT', groupID: 'hm-raw-g' })
  onDead(message: KafkaMessage): void {
    this.received.push(message)
  }
}

// What each call of the listener of `hm-picks` received.
let picked: unknown[][] = []

@KafkaHandler()
@Profile('hm-picks')
class BatchPicksConsumer {
  @KafkaListener({ topics: 'hm-picks', groupID: 'hm-picks-g', batch: 3 })
  @KafkaParams(k => [k.header('tenant'), k.headerBytes('tenant'), k.key()])
  onOrders(tenants: unknown[], bytes: unknown[], keys: string[]): void {
    picked.push([tenants, bytes, keys])
    if (picked.length === 1) {
      throw new ErrKafkaBatchRecord(1, new ErrBoom('the second record fails'))
    }
  }
}

describe('a header mapper through the engine', () => {
  let running: { close(): Promise<void> } | undefined

  afterEach(async () => {
    await running?.close()
    running = undefined
  })

  async function boot(profile: string, configure: (k: KafkaBuilder) => KafkaBuilder): Promise<FakeBroker> {
    handled = []
    batches = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: [profile] }).install(
      KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
    )
    await app.run()
    running = app
    return broker
  }

  const order = Buffer.from('{ "id": "o-1" }')

  it('hands a listener the headers it reads, with those it drops left out and those it does not know as bytes', async () => {
    const broker = await boot('hm-orders', k => k.headerMapper(springMapper))

    broker.produce({ topic: 'hm-orders', key: 'k1', value: order, headers: SPRING })
    await broker.committedOn('hm-orders', 1)

    expect(headersOf(handled)).toStrictEqual([MAPPED])
    expect(handled[0]!.key).toBe('k1')
    expect(handled[0]!.value).toEqual({ id: 'o-1' })
    expect(handled[0]!.headerEntries).toEqual(Object.entries(SPRING))
  })

  it('reads them again from a retry topic, where the record keeps the bytes received', async () => {
    const broker = await boot('hm-fails', k =>
      k.headerMapper(springMapper).retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 0 } }),
    )

    broker.produce({ topic: 'hm-fails', value: order, headers: SPRING })
    await broker.committedOn('hm-fails-hm-fails-g-retry-0', 1)

    const [forwarded] = await broker.sentTo('hm-fails-hm-fails-g-retry-0', 1)
    expect(Object.fromEntries(forwarded!.headers as Map<string, KafkaHeaderValue>)).toMatchObject(SPRING)
    expect(handled).toHaveLength(2)
    expect(handled[0]!.headers).toStrictEqual(MAPPED)
    expect(Object.fromEntries(handled[1]!.headers)).toMatchObject({
      ...Object.fromEntries(MAPPED),
      [RetryHeaders.ATTEMPT]: Buffer.from('2'),
    })
    expect(handled[1]!.headers.has(TYPES)).toBe(false)
  })

  it("goes with the listener's schema: the listener gets the headers it read and the value the schema gave", async () => {
    const broker = await boot('hm-schema', k => k.headerMapper(springMapper))

    broker.produce({ topic: 'hm-schema', value: order, headers: SPRING })
    await broker.committedOn('hm-schema', 1)

    expect(headersOf(handled)).toStrictEqual([MAPPED])
    expect(handled[0]!.value).toEqual({ id: 'o-1', qty: 1 })
  })

  it.each([
    ['without a schema', 'hm-batch', { id: 'o-1' }],
    ['with a schema', 'hm-batch-schema', { id: 'o-1', qty: 1 }],
  ])('reads the headers of every record of a batch %s', async (_name, topic, value) => {
    const broker = await boot('hm-batch', k => k.headerMapper(springMapper))

    broker.produce({ topic, value: order, headers: SPRING })
    broker.produce({ topic, value: order, headers: { source: 'plain' } })
    await expect.poll(() => batches.flat()).toHaveLength(2)

    expect(headersOf(batches.flat())).toStrictEqual([MAPPED, new Map([['source', Buffer.from('plain')]])])
    expect(batches.flat().map(message => message.value)).toEqual([value, value])
  })

  it('sends a record whose headers it cannot read to recovery, once, with its bytes', async () => {
    const read = vi.fn(failingMapper.read!)
    const calls: Array<{ record: KafkaMessage; error: unknown; ctx: RecoverContext }> = []
    const broker = await boot('hm-orders', k =>
      k
        .headerMapper({ read })
        .retry({ attempts: 3 })
        .classifier(() => true)
        .recoverer((record, error, ctx) => void calls.push({ record, error, ctx })),
    )

    broker.produce({ topic: 'hm-orders', key: 'k1', value: order, headers: { bad: 'x' } })
    await broker.committedOn('hm-orders', 1)

    expect(read).toHaveBeenCalledTimes(1)
    expect(handled).toEqual([])
    expect(calls).toHaveLength(1)
    const [{ record, error, ctx }] = calls
    expect(error).toBeInstanceOf(ErrKafkaDeserialization)
    expect((error as ErrKafkaDeserialization).part).toBe('header')
    expect((error as ErrKafkaDeserialization).cause).toBe(unreadable)
    expect(ctx.attempt).toBe(0)
    expect(record.key).toBe('k1')
    expect(record.value).toStrictEqual(order)
    expect(record.headers).toStrictEqual(new Map([['bad', Buffer.from('x')]]))
  })

  it('reports a record whose headers it cannot read with its value as read, when nothing recovers it', async () => {
    const failures: KafkaFailure[] = []
    const broker = await boot('hm-orders', k =>
      k.headerMapper(failingMapper).onFailure(failure => failures.push(failure)),
    )

    broker.produce({ topic: 'hm-orders', value: order, headers: { bad: 'x' } })
    await broker.committedOn('hm-orders', 1)

    expect(handled).toEqual([])
    expect(failures).toHaveLength(1)
    expect((failures[0]!.error as ErrKafkaDeserialization).part).toBe('header')
    expect(failures[0]!.record.value).toStrictEqual({ id: 'o-1' })
    expect(failures[0]!.record.headers).toStrictEqual(new Map([['bad', Buffer.from('x')]]))
  })

  it('refuses only the record of a batch whose headers it cannot read', async () => {
    const read = vi.fn(failingMapper.read!)
    const calls: Array<{ record: KafkaMessage; error: unknown }> = []
    const broker = await boot('hm-batch', k =>
      k.headerMapper({ read }).recoverer((record, error) => void calls.push({ record, error })),
    )

    broker.produce({ topic: 'hm-batch', key: 'a', value: order })
    broker.produce({ topic: 'hm-batch', key: 'b', value: order, headers: { bad: 'x' } })
    broker.produce({ topic: 'hm-batch', key: 'c', value: order })
    await expect.poll(() => batches.flat().map(message => message.key)).toEqual(['a', 'c'])

    // Once for each record of the batch, the refused one included.
    expect(read).toHaveBeenCalledTimes(3)
    expect(headersOf(batches.flat())).toStrictEqual([new Map([['read', 'yes']]), new Map([['read', 'yes']])])
    expect(calls.map(({ record }) => [record.key, record.value])).toStrictEqual([['b', order]])
    expect((calls[0]!.error as ErrKafkaDeserialization).part).toBe('header')
  })

  it('leaves the recoverer the bytes of a record the listener failed on', async () => {
    const recovered: KafkaMessage[] = []
    const broker = await boot('hm-fails', k =>
      k.headerMapper(springMapper).recoverer(record => void recovered.push(record)),
    )

    broker.produce({ topic: 'hm-fails', value: order, headers: SPRING })
    await broker.committedOn('hm-fails', 1)

    expect(headersOf(handled)).toStrictEqual([MAPPED])
    expect(headersOf(recovered)).toStrictEqual([new Map(Object.entries(SPRING))])
  })

  it('writes the headers of ctx.send, and not those of a retry or a dead letter', async () => {
    const broker = await boot('hm-sends', k =>
      k
        .headerMapper(springMapper)
        .retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 * Millisecond } })
        .deadLetter(),
    )

    broker.produce({ topic: 'hm-sends', value: order, headers: { source: 'checkout' } })
    const [dead] = await broker.sentTo('hm-sends-hm-sends-g.DLT', 1)
    const [retried] = await broker.sentTo('hm-sends-hm-sends-g-retry-0', 1)
    const [sent] = await broker.sentTo('hm-out', 1)

    expect(sent!.headers).toStrictEqual(new Map([['source', 'written:handler']]))
    expect((retried!.headers as Map<string, KafkaHeaderValue>).get('source')).toEqual(Buffer.from('checkout'))
    expect((dead!.headers as Record<string, KafkaHeaderValue>)['x-exception-class']).toBe('ErrBoom')
  })

  it('can be an object of a class, which reads and writes with its own fields', async () => {
    class Prefixed implements KafkaHeaderMapper<string> {
      readonly #prefix = 'p:'
      read(headers: Map<string, Buffer | undefined>): Map<string, string> {
        return new Map([...headers].map(([name, bytes]) => [name, this.#prefix + String(bytes)]))
      }
      write(headers: Map<string, KafkaHeaderValue | undefined>): Map<string, string> {
        return new Map([...headers].map(([name, value]) => [name, this.#prefix + String(value)]))
      }
    }
    handled = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['hm-orders'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').headerMapper(new Prefixed())),
    )
    await app.run()
    running = app

    await app.container.get<KafkaProducer>(KafkaProducer).send('hm-orders', order, { headers: { source: 'x' } })
    await broker.committedOn('hm-orders', 1)

    expect(headersOf(handled)).toStrictEqual([new Map([['source', 'p:p:x']])])
  })

  it('keeps the headers of the package out of its reach: retry and dead letter work when it drops them all', async () => {
    const broker = await boot('hm-fails', k =>
      k
        .headerMapper({ read: () => new Map(), write: () => new Map() })
        .retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 0 } })
        .deadLetter(),
    )

    broker.produce({ topic: 'hm-fails', value: order, headers: { source: 'checkout' } })
    const [dead] = await broker.sentTo('hm-fails-hm-fails-g.DLT', 1)

    expect(headersOf(handled)).toStrictEqual([new Map(), new Map()])
    expect(dead!.headers).toMatchObject({
      source: Buffer.from('checkout'),
      'x-exception-class': 'ErrBoom',
      'x-attempts': '2',
      'x-original-topic': 'hm-fails',
      'x-original-partition': '0',
      'x-original-offset': '0',
    })
  })

  it.each([
    ['reads them', false],
    ['then throws', true],
  ])(
    'can change the bytes it is given, and what is forwarded keeps those received, when it %s',
    async (_name, throws) => {
      const broker = await boot('hm-fails', k =>
        k
          .headerMapper({
            // Reads a little-endian number, which `swap16` turns around in place.
            read: headers => {
              const count = headers.get('count')!.swap16().readInt16BE()
              if (throws) {
                throw unreadable
              }
              return new Map([['count', count]])
            },
          })
          .retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 0 } })
          .deadLetter(),
      )

      broker.produce({ topic: 'hm-fails', value: order, headers: { count: Buffer.from([0x02, 0x01]) } })
      const [dead] = await broker.sentTo('hm-fails-hm-fails-g.DLT', 1)

      const received = Buffer.from([0x02, 0x01])
      expect((dead!.headers as Record<string, unknown>).count).toEqual(received)
      expect(headersOf(handled)).toStrictEqual(throws ? [] : Array(2).fill(new Map([['count', 0x0102]])))
      expect(handled.map(({ headerEntries }) => headerEntries.find(([name]) => name === 'count'))).toEqual(
        throws ? [] : Array(2).fill(['count', received]),
      )
    },
  )

  it('dead-letters a record whose headers it can no longer read on a retry topic, without trying it again', async () => {
    const broker = await boot('hm-fails', k =>
      k
        .headerMapper({
          read: headers => new Map([...headers].map(([name, bytes]) => [name, JSON.parse(String(bytes))])),
        })
        .retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 0 } })
        .deadLetter(),
    )

    broker.produce({ topic: 'hm-fails', value: order, headers: { tenant: '{"id":"t1"}' } })
    const [dead] = await broker.sentTo('hm-fails-hm-fails-g.DLT', 1)
    await broker.committedOn('hm-fails-hm-fails-g-retry-0', 1)

    expect(headersOf(handled)).toStrictEqual([new Map([['tenant', { id: 't1' }]])])
    expect(dead!.value).toStrictEqual(order)
    expect(dead!.headers).toMatchObject({
      tenant: Buffer.from('{"id":"t1"}'),
      'x-exception-class': 'ErrKafkaDeserialization',
      'x-attempts': '0',
      'x-original-topic': 'hm-fails',
    })
    expect(broker.sent.map(({ topic }) => topic)).toEqual(['hm-fails-hm-fails-g-retry-0', 'hm-fails-hm-fails-g.DLT'])
  })

  it('gives every attempt of a blocking retry the headers it reads', async () => {
    const broker = await boot('hm-fails', k =>
      k.headerMapper(springMapper).retry({ attempts: 2, backoff: { type: 'fixed', delay: 0 } }),
    )

    broker.produce({ topic: 'hm-fails', value: order, headers: SPRING })
    await broker.committedOn('hm-fails', 1)

    expect(headersOf(handled)).toStrictEqual([MAPPED, MAPPED])
  })

  it('gives a batch listener picks the headers it reads and the bytes sent, also for the rest of a batch tried again', async () => {
    picked = []
    const broker = await boot('hm-picks', k =>
      k.headerMapper(springMapper).retry({ attempts: 2, backoff: { type: 'fixed', delay: 0 } }),
    )
    const tenants = ['a', 'b', 'c'].map(id => ({ id }))
    for (const tenant of tenants) {
      broker.produce({
        topic: 'hm-picks',
        key: tenant.id,
        value: order,
        headers: { tenant: JSON.stringify(tenant), [TYPES]: '{"tenant":"java.util.LinkedHashMap"}' },
      })
    }
    await expect.poll(() => broker.committed.at(-1)?.offset).toBe(2n)

    const bytes = tenants.map(tenant => Buffer.from(JSON.stringify(tenant)))
    expect(picked).toStrictEqual([
      [tenants, bytes, ['a', 'b', 'c']],
      [tenants.slice(1), bytes.slice(1), ['b', 'c']],
    ])
  })

  it('belongs to its instance: another one sends and reads headers with its own, or with none', async () => {
    handled = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const orders = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['hm-orders'] })
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b')))
      .install(
        KafkaWithClients(orders.clients(), 'orders', k => k.brokers('b').groupID('g').headerMapper(springMapper)),
      )
    await app.run()
    running = app

    await app.container.get(IKafkaProducer('orders')).send('hm-out', order, { headers: { source: 'x' } })
    await app.container.get(IKafkaProducer()).send('hm-orders', order, { headers: { source: 'x' } })
    await broker.committedOn('hm-orders', 1)

    expect(orders.sent.map(({ headers }) => headers)).toStrictEqual([new Map([['source', 'written:x']])])
    expect(headersOf(handled)).toStrictEqual([new Map([['source', Buffer.from('x')]])])
  })

  it('refuses in a batch each record its headers, its value or its schema rules out, in place, and commits them all', async () => {
    const calls: unknown[] = []
    const broker = await boot('hm-batch', k =>
      k
        .headerMapper(failingMapper)
        .deserializers({ value: bytes => JSON.parse(String(bytes)) as unknown })
        .recoverer((record, error) => {
          calls.push([
            record.key,
            error instanceof ErrKafkaDeserialization ? error.part : error instanceof ErrKafkaInvalidValue && 'schema',
          ])
        }),
    )
    const topic = 'hm-batch-schema'

    broker.produce({ topic, key: 'a', value: order })
    broker.produce({ topic, key: 'b', value: order, headers: { bad: 'x' } })
    broker.produce({ topic, key: 'c', value: Buffer.from('{'), headers: { bad: 'x' } })
    broker.produce({ topic, key: 'd', value: Buffer.from('{}') })
    broker.produce({ topic, key: 'e', value: order })
    await expect.poll(() => broker.committed.at(-1)?.offset).toBe(4n)

    expect(calls).toEqual([
      ['b', 'header'],
      ['c', 'value'],
      ['d', 'schema'],
    ])
    expect(batches.map(batch => batch.map(({ key, value }) => [key, value]))).toEqual([
      [['a', { id: 'o-1', qty: 1 }]],
      [['e', { id: 'o-1', qty: 1 }]],
    ])
  })

  it('leaves the dead letter of headers it cannot read to an instance without it', async () => {
    handled = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['hm-orders', 'hm-dead'] })
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b').headerMapper(failingMapper).deadLetter()))
      .install(KafkaWithClients(broker.clients(), 'dead', k => k.brokers('b')))
    await app.run()
    running = app
    const { received } = app.container.get(RawDeadLetters)

    broker.produce({ topic: 'hm-orders', value: order, headers: { bad: 'x' } })
    await broker.sentTo('hm-orders-hm-g.DLT-hm-dead-g.DLT', 1)
    await expect.poll(() => received).toHaveLength(1)

    expect(handled).toEqual([])
    expect(received[0]!.value).toEqual({ id: 'o-1' })
    expect(received[0]!.headers.get('bad')).toEqual(Buffer.from('x'))
  })
})
