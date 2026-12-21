import { tracingChannel } from 'node:diagnostics_channel'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'
import { noopSerializer } from '@platformatic/kafka'
import { describe, it, expect } from 'vitest'

import { FakeBroker } from './broker.testkit.js'
import type {
  KafkaClients,
  KafkaOutboundMessage,
  KafkaSendResult,
  KafkaSerializers,
  ProducerClient,
  ResolvedKafkaConfig,
} from './config.js'
import { resolveConnection } from './connection.js'
import { ErrKafkaSend } from './errors.js'
import { KAFKA_CHANNELS, type KafkaSendContext, type KafkaSendRecord } from './observability/observability.js'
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
  client?: ResolvedKafkaConfig['client']
  serializers?: KafkaSerializers
  producer?: ResolvedKafkaConfig['producer']
  /** The 0-based creation order of the producers whose `close()` rejects with `Error('close <order>')`. */
  rejectClose?: number[]
  /** Replaces the built-in fake clients. */
  clients?: KafkaClients
  onSendError?: (error: ErrKafkaSend) => void
  /** What the fake producer's `send` resolves for the messages it was given. */
  offsets?: (messages: KafkaOutboundMessage[]) => { offsets?: KafkaSendResult[] }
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
          return Promise.resolve(options.offsets?.(sendOptions.messages) ?? {})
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
    producer: options.producer ?? { acks: -1, idempotent: true, compression: 'none', retries: 3 },
    consumer: {},
    client: options.client ?? {},
    ackMode: 'auto',
    fallbackMode: 'earliest',
    drainTimeout: 20 * Second,
    concurrency: 1,
    maxBuffered: 1024,
    errorDetail: 'message',
    disconnectGrace: 10 * Second,
    serializers: options.serializers ?? {},
    deserializers: {},
    topicProvisioning: { autoCreate: true, partitions: 1 },
    onSendError: options.onSendError,
  }

  return {
    runtime: {
      name: 'test',
      config,
      clients: options.clients ?? clients,
      log: newNoopLogger(),
    },
    sent,
    configs,
    created: () => configs.length,
    closed: () => closedCount,
  }
}

// The error a send rejected with; fails the test when it fulfilled or rejected with anything else.
async function sendError(sending: Promise<unknown>): Promise<ErrKafkaSend> {
  const outcome = await sending.then(
    () => undefined,
    (error: unknown) => error,
  )
  if (!(outcome instanceof ErrKafkaSend)) {
    throw new Error(`expected ErrKafkaSend, got ${String(outcome)}`)
  }
  return outcome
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

  it('send() hands the producer the timestamp, the metadata and Map headers it was given', async () => {
    const { runtime, sent } = fakeRuntime()
    const template = new KafkaTemplate(runtime)
    const headers = new Map([['source', Buffer.from('test')]])

    await template.send('orders', { id: 1 }, { timestamp: 5n, metadata: { schemas: { value: 42 } }, headers })

    expect(sent[0].messages).toEqual([
      {
        topic: 'orders',
        value: { id: 1 },
        timestamp: 5n,
        metadata: { schemas: { value: 42 } },
        headers: new Map([['source', Buffer.from('test')]]),
      },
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

    expect(sent[0].messages).toEqual([{ topic: 't', value: 'v', key: 'k' }])
    expect(sent[1].messages).toEqual([
      { topic: 'a', value: 1 },
      { topic: 'b', value: 2 },
    ])
  })

  it('does not send an empty batch', async () => {
    const { runtime, sent, created } = fakeRuntime()
    const template = new KafkaTemplate(runtime)

    expect(await template.sendBatch([])).toEqual([])
    expect(sent).toHaveLength(0)
    expect(created()).toBe(0)
  })

  it('send resolves the partition and offset the producer reports', async () => {
    const { runtime } = fakeRuntime({ offsets: () => ({ offsets: [{ topic: 'orders', partition: 2, offset: 7n }] }) })
    const template = new KafkaTemplate(runtime)

    expect(await template.send('orders', 1)).toEqual({ topic: 'orders', partition: 2, offset: 7n })
  })

  it('sendMessage resolves the partition and offset the producer reports', async () => {
    const { runtime } = fakeRuntime({ offsets: () => ({ offsets: [{ topic: 'orders', partition: 2, offset: 7n }] }) })
    const template = new KafkaTemplate(runtime)

    expect(await template.sendMessage({ topic: 'orders', value: 1 })).toEqual({
      topic: 'orders',
      partition: 2,
      offset: 7n,
    })
  })

  it("sendBatch resolves one entry per partition, in the producer's order", async () => {
    const { runtime } = fakeRuntime({
      offsets: () => ({
        offsets: [
          { topic: 'b', partition: 0, offset: 9n },
          { topic: 'a', partition: 1, offset: 4n },
        ],
      }),
    })
    const template = new KafkaTemplate(runtime)

    expect(
      await template.sendBatch([
        { topic: 'a', value: 1, partition: 1 },
        { topic: 'b', value: 2, partition: 0 },
      ]),
    ).toEqual([
      { topic: 'b', partition: 0, offset: 9n },
      { topic: 'a', partition: 1, offset: 4n },
    ])
  })

  it('passes a -1 offset through when the broker assigned none', async () => {
    const { runtime } = fakeRuntime({ offsets: () => ({ offsets: [{ topic: 'orders', partition: 0, offset: -1n }] }) })
    const template = new KafkaTemplate(runtime)

    expect(await template.send('orders', 1)).toEqual({ topic: 'orders', partition: 0, offset: -1n })
  })

  it('hands out copies holding only topic, partition and offset', async () => {
    const entry = { topic: 'orders', partition: 0, offset: 1n, extra: true }
    const { runtime } = fakeRuntime({ offsets: () => ({ offsets: [entry] }) })
    const template = new KafkaTemplate(runtime)

    const result = await template.send('orders', 1)

    expect(result).not.toBe(entry)
    expect(Object.keys(result!).sort()).toEqual(['offset', 'partition', 'topic'])
  })

  it('sendBatch resolves the first offset of each partition it wrote', async () => {
    const broker = new FakeBroker()
    const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
    await template.send('t', 'x', { partition: 0 })
    await template.send('t', 'x', { partition: 0 })

    const results = await template.sendBatch([
      { topic: 't', value: 'a', partition: 0 },
      { topic: 't', value: 'b', partition: 0 },
      { topic: 't', value: 'c', partition: 1 },
    ])

    expect(results).toEqual([
      { topic: 't', partition: 0, offset: 2n },
      { topic: 't', partition: 1, offset: 0n },
    ])
  })

  describe('with acks none', () => {
    const acksNone = { acks: 0, idempotent: false, compression: 'none', retries: 3 } as const

    it('sendMessage resolves undefined', async () => {
      const broker = new FakeBroker()
      const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients(), producer: acksNone }).runtime)

      expect(await template.sendMessage({ topic: 't', value: 'x', partition: 0 })).toBe(undefined)
    })

    it('send resolves undefined and still writes the record', async () => {
      const broker = new FakeBroker()
      const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients(), producer: acksNone }).runtime)

      expect(await template.send('t', 'x', { partition: 0 })).toBe(undefined)

      const acknowledged = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
      expect(await acknowledged.send('t', 'y', { partition: 0 })).toEqual({ topic: 't', partition: 0, offset: 1n })
    })

    it('sendBatch resolves an empty array and still writes every record', async () => {
      const broker = new FakeBroker()
      const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients(), producer: acksNone }).runtime)

      expect(
        await template.sendBatch([
          { topic: 't', value: 'a', partition: 0 },
          { topic: 't', value: 'b', partition: 0 },
        ]),
      ).toEqual([])

      const acknowledged = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
      expect(await acknowledged.send('t', 'y', { partition: 0 })).toEqual({ topic: 't', partition: 0, offset: 2n })
    })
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
    const { runtime, sent } = fakeRuntime({ producer: { acks: 1, idempotent: false, compression: 'none', retries: 3 } })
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

    it("sends a tombstone as null, which the library's strict mode takes", async () => {
      const { runtime, sent } = fakeRuntime()
      const template = new KafkaTemplate(runtime)

      await template[kSendBytes]({ topic: 'dlt', key: null, value: undefined, headers: {} })

      expect(sent[0].messages).toEqual([{ topic: 'dlt', key: null, value: null, headers: {} }])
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

    it('gives a forward the producer and client settings of a send, topic creation included', async () => {
      const { runtime, configs } = fakeRuntime({
        producer: {
          acks: 1,
          idempotent: false,
          compression: 'none',
          retries: 3,
          autocreateTopics: true,
          maxBufferedMessages: 5,
        },
        client: { requestTimeout: 2 * Second },
      })
      const template = new KafkaTemplate(runtime)

      await template.send('t', 1)
      await template[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      expect(configs).toHaveLength(2)
      expect(configs[1].producer).toEqual(configs[0].producer)
      expect(configs[1].producer.autocreateTopics).toBe(true)
      expect(configs.map(({ client }) => client)).toEqual([
        { requestTimeout: 2 * Second },
        { requestTimeout: 2 * Second },
      ])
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

  describe('send errors', () => {
    const boom = new Error('down')
    const failing = (): FakeBroker => new FakeBroker({ sendError: m => (m.topic === 'down' ? boom : undefined) })

    // A producer error may quote what it was sent; the message reaches logs, so it never carries that text.
    it('keeps the producer error text out of the message, and in the cause', async () => {
      const quoting = new Error('cannot write secret-value')
      const broker = new FakeBroker({ sendError: () => quoting })
      const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)

      const err = await sendError(template.send('down', 'secret-value'))

      expect(err.message).not.toContain('secret-value')
      expect(err.cause).toBe(quoting)
    })

    it('send rejects with ErrKafkaSend holding the record it built and the cause', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const template = new KafkaTemplate(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      const err = await sendError(template.send('down', { id: 1 }, { key: 'k', headers: { h: '1' }, partition: 0 }))

      expect(err.code).toBe('ERR_KAFKA_SEND')
      expect(err.cause).toBe(boom)
      expect(err.records).toEqual([{ topic: 'down', value: { id: 1 }, key: 'k', headers: { h: '1' }, partition: 0 }])
      expect(broker.sent).toEqual([])
    })

    it('sendMessage rejects with the message it was given, and reports it', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const template = new KafkaTemplate(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )
      const message = { topic: 'down', value: 1 }

      const err = await sendError(template.sendMessage(message))

      expect(err.cause).toBe(boom)
      expect(err.records).toHaveLength(1)
      expect(err.records[0]).toBe(message)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(err)
    })

    it('sendBatch rejects with every message of the batch, in order, and reports it', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const template = new KafkaTemplate(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )
      const a = { topic: 'down', value: 1 }
      const b = { topic: 'down', value: 2 }

      const err = await sendError(template.sendBatch([a, b]))

      expect(err.cause).toBe(boom)
      expect(err.records).toHaveLength(2)
      expect(err.records[0]).toBe(a)
      expect(err.records[1]).toBe(b)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(err)
    })

    // The caller may reuse its array while the send is in flight; the error names what was sent.
    it('sendBatch rejects with the batch as sent, whatever the caller does to its array meanwhile', async () => {
      const gate = Promise.withResolvers<void>()
      const broker = new FakeBroker({ sendGate: gate.promise, sendError: m => (m.topic === 'down' ? boom : undefined) })
      const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
      const a = { topic: 'down', value: 1 }
      const b = { topic: 'down', value: 2 }
      const batch = [a, b]

      const rejected = sendError(template.sendBatch(batch))
      batch.length = 0
      gate.resolve()
      const err = await rejected

      expect(err.cause).toBe(boom)
      expect(err.records).toHaveLength(2)
      expect(err.records[0]).toBe(a)
      expect(err.records[1]).toBe(b)
    })

    it('hands onSendError the very error the send rejects with, once', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const template = new KafkaTemplate(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      const err = await sendError(template.send('down', 1))

      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(err)
    })

    it('rejects with ErrKafkaSend when onSendError throws', async () => {
      const broker = failing()
      const template = new KafkaTemplate(
        fakeRuntime({
          clients: broker.clients(),
          onSendError: () => {
            throw new Error('hook')
          },
        }).runtime,
      )

      const err = await sendError(template.send('down', 1))

      expect(err.cause).toBe(boom)
    })

    it('rejects without waiting for onSendError, and leaves no unhandled rejection when the hook rejects', async () => {
      const broker = failing()
      const unhandled: unknown[] = []
      const record = (reason: unknown): number => unhandled.push(reason)
      process.on('unhandledRejection', record)
      try {
        const held = Promise.withResolvers<void>()
        const template = new KafkaTemplate(
          fakeRuntime({ clients: broker.clients(), onSendError: (): void => held.promise as unknown as void }).runtime,
        )

        const err = await sendError(template.send('down', 1))
        expect(err.cause).toBe(boom)

        held.reject(new Error('hook'))
        await new Promise(resolve => setImmediate(resolve))
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', record)
      }
    })

    it('never calls onSendError for a send the producer accepts', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const template = new KafkaTemplate(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      await template.send('up', 1)
      await template.sendMessage({ topic: 'up', value: 2 })
      await template.sendBatch([
        { topic: 'up', value: 3 },
        { topic: 'up', value: 4 },
      ])

      expect(seen).toEqual([])
      expect(broker.sent).toHaveLength(4)
    })

    it('leaves a send through producer() unwrapped and unreported', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const template = new KafkaTemplate(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      await expect(template.producer().send({ messages: [{ topic: 'down', value: 1 }] })).rejects.toBe(boom)
      expect(seen).toEqual([])
    })
  })
})

describe('send channel', () => {
  const channel = tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send)

  // Subscribes `start` and `asyncEnd` for this test only, collecting each context they see.
  function observe(
    onTestFinished: (fn: () => void) => void,
    start: (ctx: KafkaSendContext) => void = () => undefined,
  ): { started: KafkaSendContext[]; ended: KafkaSendContext[] } {
    const started: KafkaSendContext[] = []
    const ended: KafkaSendContext[] = []
    const handlers = {
      start: (ctx: KafkaSendContext) => {
        started.push(ctx)
        start(ctx)
      },
      asyncEnd: (ctx: KafkaSendContext) => {
        ended.push(ctx)
      },
    }
    channel.subscribe(handlers)
    onTestFinished(() => channel.unsubscribe(handlers))
    return { started, ended }
  }

  it("lets a subscriber add a header to the record sent without touching the caller's headers", async ({
    onTestFinished,
  }) => {
    const broker = new FakeBroker()
    const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
    const { started, ended } = observe(onTestFinished, ctx => ctx.records[0]!.setHeader('x-trace', 'a'))
    const headers = { source: 'test' }

    await template.send('orders', 'v', { headers })

    const [sent] = await broker.sentTo('orders', 1)
    expect(sent!.headers).toEqual(
      new Map<string, string>([
        ['source', 'test'],
        ['x-trace', 'a'],
      ]),
    )
    expect(headers).toStrictEqual({ source: 'test' })
    expect(started).toHaveLength(1)
    expect(started[0]!.instance).toBe('test')
    expect(started[0]!.records.map(record => record.topic)).toEqual(['orders'])
    expect(ended).toEqual([started[0]])
    expect(ended[0]!.error).toBe(undefined)
  })

  it("resolves the producer's offsets to the caller and keeps them off the context", async ({ onTestFinished }) => {
    const entry = { topic: 'orders', partition: 1, offset: 5n }
    const { runtime } = fakeRuntime({ offsets: () => ({ offsets: [entry] }) })
    const template = new KafkaTemplate(runtime)
    const { ended } = observe(onTestFinished)

    expect(await template.send('orders', 'v')).toEqual(entry)

    expect(ended).toHaveLength(1)
    expect((ended[0] as { result?: unknown }).result).toBe(undefined)
  })

  it('sends a header Buffer as it was when set, whatever the subscriber does to it afterwards', async ({
    onTestFinished,
  }) => {
    const broker = new FakeBroker()
    const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
    const bytes = Buffer.from('abc')
    observe(onTestFinished, ctx => {
      ctx.records[0]!.setHeader('x-bytes', bytes)
      bytes.write('xyz')
    })

    await template.send('orders', 'v')

    const [sent] = await broker.sentTo('orders', 1)
    expect((sent!.headers as Map<string, Buffer>).get('x-bytes')).toEqual(Buffer.from('abc'))
  })

  it('gives a subscriber frozen views whose enumerable keys are the topic and setHeader', async ({
    onTestFinished,
  }) => {
    const broker = new FakeBroker()
    const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
    const thrown: unknown[] = []
    let keys: string[] = []
    observe(onTestFinished, ctx => {
      const view = ctx.records[0]!
      keys = Object.keys(view)
      try {
        ;(view as { topic: string }).topic = 'elsewhere'
      } catch (error) {
        thrown.push(error)
      }
      try {
        ;(ctx.records as unknown[]).push({ topic: 'extra', setHeader: () => undefined })
      } catch (error) {
        thrown.push(error)
      }
    })

    await template.sendBatch([
      { topic: 'a', value: 1 },
      { topic: 'b', value: 2 },
    ])

    expect(keys).toEqual(['topic', 'setHeader'])
    expect(thrown).toHaveLength(2)
    expect(thrown.every(error => error instanceof TypeError)).toBe(true)
    expect(broker.sent.map(message => message.topic)).toEqual(['a', 'b'])
  })

  it('gives a subscriber each record of a batch as given, in order, not enumerable', async ({ onTestFinished }) => {
    const template = new KafkaTemplate(fakeRuntime().runtime)
    let records: readonly KafkaSendRecord[] = []
    observe(onTestFinished, ctx => {
      records = ctx.records
    })
    const first = { topic: 'a', key: 'k1', value: { n: 1 } }
    const second = { topic: 'a', key: 'k2', value: { n: 2 } }

    await template.sendBatch([first, second])

    expect(records).toHaveLength(2)
    expect(records[0]!.message).toBe(first)
    expect(records[1]!.message).toBe(second)
    expect(Object.keys(records[0]!)).toEqual(['topic', 'setHeader'])
  })

  it('creates the producer that forwards bytes with the name of its instance', async () => {
    const base = new FakeBroker().clients()
    const seen: string[] = []
    const clients: KafkaClients = {
      ...base,
      createProducer: (config, instance) => {
        seen.push(instance)
        return base.createProducer(config, instance)
      },
    }
    const template = new KafkaTemplate(fakeRuntime({ clients }).runtime)

    await template[kSendBytes]({ topic: 'dlt', key: null, value: null, headers: {} })

    expect(seen).toEqual(['test'])
  })

  it('gives a subscriber the key and value of a forwarded record as bytes', async ({ onTestFinished }) => {
    const template = new KafkaTemplate(fakeRuntime().runtime)
    let records: readonly KafkaSendRecord[] = []
    observe(onTestFinished, ctx => {
      records = ctx.records
    })
    const key = Buffer.from('k')
    const value = Buffer.from([0xff, 0x00])

    await template[kSendBytes]({ topic: 'dlt', key, value, headers: {} })

    expect(records[0]!.message.key).toBe(key)
    expect(records[0]!.message.value).toBe(value)
  })

  it('sets the producer error on the context while the caller gets ErrKafkaSend with it as the cause', async ({
    onTestFinished,
  }) => {
    const producerError = new Error('broker down')
    const broker = new FakeBroker({ sendError: () => producerError })
    const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
    const { ended } = observe(onTestFinished)

    const error = await sendError(template.send('orders', 'v'))

    expect(ended).toHaveLength(1)
    expect(ended[0]!.error).toBe(producerError)
    expect(error.cause).toBe(producerError)
  })

  it("hands the producer the caller's own record when nothing subscribes", async () => {
    const broker = new FakeBroker()
    const template = new KafkaTemplate(fakeRuntime({ clients: broker.clients() }).runtime)
    const message = { topic: 'orders', value: 'v' }

    await template.sendMessage(message)

    expect(broker.sent).toHaveLength(1)
    expect(broker.sent[0]).toBe(message)
  })
})
