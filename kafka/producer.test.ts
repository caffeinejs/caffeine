import { AsyncLocalStorage } from 'node:async_hooks'
import { tracingChannel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { type ProduceResult, instancesChannel, kValidateOptions, noopSerializer } from '@platformatic/kafka'
import { describe, it, expect, vi } from 'vitest'

import { FakeBroker } from './broker.testkit.js'
import { defaultKafkaClients } from './clients.js'
import type {
  KafkaClients,
  KafkaOutboundMessage,
  KafkaSerializers,
  LibraryProducer,
  ResolvedKafkaConfig,
} from './config.js'
import { resolveConnection } from './connection.js'
import { ErrKafkaSend } from './errors.js'
import { KAFKA_CHANNELS, type KafkaSendContext, type KafkaSendRecord } from './observability/observability.js'
import { KafkaProducer } from './producer.js'
import type { KafkaRuntime } from './runtime.js'
import { kSend, kSendBytes } from './symbols.js'

interface Sent {
  messages: unknown[]
  /** The 0-based creation order of the producer that sent them. */
  producer: number
  /** Everything of the send but its messages: the options the producer was given. */
  options: Record<string, unknown>
}

interface FakeRuntimeOptions {
  client?: ResolvedKafkaConfig['client']
  serializers?: KafkaSerializers
  producer?: ResolvedKafkaConfig['producer']
  /** The 0-based creation order of the producers whose `close()` rejects, each with its own error. */
  rejectClose?: number[]
  /** Replaces the built-in fake clients. */
  clients?: KafkaClients
  onSendError?: (error: ErrKafkaSend) => void
  /** What the fake producer's `send` resolves for the messages it was given. */
  offsets?: (messages: KafkaOutboundMessage[]) => ProduceResult
  /** Rejects the send of these messages with what it returns, unless that is `undefined`. */
  sendError?: (messages: KafkaOutboundMessage[]) => unknown
  /** Holds every send that `sendError` does not fail until it resolves. */
  sendGate?: Promise<void>
}

function fakeRuntime(options: FakeRuntimeOptions = {}): {
  runtime: KafkaRuntime
  sent: Sent[]
  configs: ResolvedKafkaConfig[]
  created: () => number
  closed: () => number
  /** The error each rejecting producer's `close()` rejects with, by creation order. */
  closeErrors: Error[]
  /** Resolves when a send reaches the fake producer. */
  sendStarted: Promise<void>
} {
  const sendStarted = Promise.withResolvers<void>()
  const sent: Sent[] = []
  const configs: ResolvedKafkaConfig[] = []
  const closeErrors: Error[] = []
  let closedCount = 0

  const clients: KafkaClients = {
    createProducer(producerConfig) {
      const order = configs.length
      configs.push(producerConfig)
      const closeError = new Error('close')
      closeErrors[order] = closeError
      const producer = {
        send(sendOptions: { messages: KafkaOutboundMessage[]; acks?: number } & Record<string, unknown>) {
          const { messages, ...rest } = sendOptions
          sent.push({ messages, producer: order, options: rest })
          sendStarted.resolve()
          const failure = options.sendError?.(messages)
          if (failure !== undefined) {
            return Promise.reject(failure)
          }
          // The library's own fallback: an idempotent producer sends with `all`, any other with its `acks`.
          const acks = sendOptions.acks ?? (producerConfig.producer.idempotent ? -1 : producerConfig.producer.acks)
          const result = acks === 0 ? { unwritableNodes: [] } : (options.offsets?.(messages) ?? {})
          return options.sendGate === undefined ? Promise.resolve(result) : options.sendGate.then(() => result)
        },
        [kValidateOptions]: () => null,
        async close() {
          closedCount++
          if (options.rejectClose?.includes(order)) {
            throw closeError
          }
        },
      }
      return producer as unknown as LibraryProducer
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
    closeErrors,
    sendStarted: sendStarted.promise,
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

describe('KafkaProducer', () => {
  it('sends a single value with key/headers/partition', async () => {
    const { runtime, sent } = fakeRuntime()
    const kafkaProducer = new KafkaProducer(runtime)

    await kafkaProducer.send('orders', { id: 1 }, { key: 'k1', headers: { source: 'test' }, partition: 2 })

    expect(sent).toHaveLength(1)
    expect(sent[0].messages).toEqual([
      { topic: 'orders', value: { id: 1 }, key: 'k1', headers: { source: 'test' }, partition: 2 },
    ])
  })

  it('send() hands the producer the timestamp, the metadata and Map headers it was given', async () => {
    const { runtime, sent } = fakeRuntime()
    const kafkaProducer = new KafkaProducer(runtime)
    const headers = new Map([['source', Buffer.from('test')]])

    await kafkaProducer.send('orders', { id: 1 }, { timestamp: 5n, metadata: { schemas: { value: 42 } }, headers })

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
    const kafkaProducer = new KafkaProducer(runtime)

    expect(created()).toBe(0)
    await kafkaProducer.send('t', 1)
    await kafkaProducer.send('t', 2)
    expect(created()).toBe(1)
  })

  it('sends a fully-formed message and a batch', async () => {
    const { runtime, sent } = fakeRuntime()
    const kafkaProducer = new KafkaProducer(runtime)

    await kafkaProducer.sendMessage({ topic: 't', value: 'v', key: 'k' })
    await kafkaProducer.sendBatch([
      { topic: 'a', value: 1 },
      { topic: 'b', value: 2 },
    ])

    expect(sent[0].messages).toEqual([{ topic: 't', value: 'v', key: 'k' }])
    expect(sent[1].messages).toEqual([
      { topic: 'a', value: 1 },
      { topic: 'b', value: 2 },
    ])
  })

  it('sendBatch of no messages sends nothing and resolves an empty result', async () => {
    const { runtime, sent, created } = fakeRuntime()
    const kafkaProducer = new KafkaProducer(runtime)

    expect(await kafkaProducer.sendBatch([])).toEqual({})
    expect(sent).toHaveLength(0)
    expect(created()).toBe(0)
  })

  it("send resolves the producer's result as given", async () => {
    const result = { offsets: [{ topic: 'orders', partition: 2, offset: 7n }], unwritableNodes: [3] }
    const { runtime } = fakeRuntime({ offsets: () => result })
    const kafkaProducer = new KafkaProducer(runtime)

    expect(await kafkaProducer.send('orders', 1)).toBe(result)
  })

  it("sendMessage resolves the producer's result as given", async () => {
    const result = { offsets: [{ topic: 'orders', partition: 2, offset: 7n }] }
    const { runtime } = fakeRuntime({ offsets: () => result })
    const kafkaProducer = new KafkaProducer(runtime)

    expect(await kafkaProducer.sendMessage({ topic: 'orders', value: 1 })).toBe(result)
  })

  it("sendBatch resolves the producer's result as given, one entry per partition in the producer's order", async () => {
    const result = {
      offsets: [
        { topic: 'b', partition: 0, offset: 9n },
        { topic: 'a', partition: 1, offset: 4n },
      ],
    }
    const { runtime } = fakeRuntime({ offsets: () => result })
    const kafkaProducer = new KafkaProducer(runtime)

    expect(
      await kafkaProducer.sendBatch([
        { topic: 'a', value: 1, partition: 1 },
        { topic: 'b', value: 2, partition: 0 },
      ]),
    ).toBe(result)
  })

  it('passes a -1 offset through when the broker assigned none', async () => {
    const { runtime } = fakeRuntime({ offsets: () => ({ offsets: [{ topic: 'orders', partition: 0, offset: -1n }] }) })
    const kafkaProducer = new KafkaProducer(runtime)

    const result = await kafkaProducer.send('orders', 1)

    expect(result.offsets?.[0]?.offset).toBe(-1n)
  })

  it('sendBatch resolves the first offset of each partition it wrote', async () => {
    const broker = new FakeBroker()
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
    await kafkaProducer.send('t', 'x', { partition: 0 })
    await kafkaProducer.send('t', 'x', { partition: 0 })

    const results = await kafkaProducer.sendBatch([
      { topic: 't', value: 'a', partition: 0 },
      { topic: 't', value: 'b', partition: 0 },
      { topic: 't', value: 'c', partition: 1 },
    ])

    expect(results).toEqual({
      offsets: [
        { topic: 't', partition: 0, offset: 2n },
        { topic: 't', partition: 1, offset: 0n },
      ],
    })
  })

  describe('with acks none', () => {
    const acksNone = { acks: 0, idempotent: false, compression: 'none', retries: 3 } as const

    it('sendMessage resolves no offsets', async () => {
      const broker = new FakeBroker()
      const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients(), producer: acksNone }).runtime)

      expect(await kafkaProducer.sendMessage({ topic: 't', value: 'x', partition: 0 })).toEqual({
        unwritableNodes: [],
      })
    })

    it('send resolves no offsets and still writes the record', async () => {
      const broker = new FakeBroker()
      const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients(), producer: acksNone }).runtime)

      expect(await kafkaProducer.send('t', 'x', { partition: 0 })).toEqual({ unwritableNodes: [] })

      const acknowledged = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
      expect(await acknowledged.send('t', 'y', { partition: 0 })).toEqual({
        offsets: [{ topic: 't', partition: 0, offset: 1n }],
      })
    })

    it('sendBatch resolves no offsets and still writes every record', async () => {
      const broker = new FakeBroker()
      const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients(), producer: acksNone }).runtime)

      expect(
        await kafkaProducer.sendBatch([
          { topic: 't', value: 'a', partition: 0 },
          { topic: 't', value: 'b', partition: 0 },
        ]),
      ).toEqual({ unwritableNodes: [] })

      const acknowledged = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
      expect(await acknowledged.send('t', 'y', { partition: 0 })).toEqual({
        offsets: [{ topic: 't', partition: 0, offset: 2n }],
      })
    })
  })

  it('closes the producer only when one was created', async () => {
    const { runtime, closed } = fakeRuntime()
    const kafkaProducer = new KafkaProducer(runtime)

    await kafkaProducer.close()
    expect(closed()).toBe(0)

    await kafkaProducer.send('t', 1)
    await kafkaProducer.close()
    expect(closed()).toBe(1)
  })

  describe('per-send options', () => {
    const settings = {
      acks: 'leader',
      compression: 'gzip',
      sendTimeout: 1.5 * Millisecond,
      autocreateTopics: true,
      repeatOnStaleMetadata: false,
      idempotent: false,
    } as const
    const converted = {
      acks: 1,
      compression: 'gzip',
      sendTimeout: 2,
      autocreateTopics: true,
      repeatOnStaleMetadata: false,
      idempotent: false,
    }
    const instance = { acks: -1, idempotent: false, compression: 'none', retries: 3 } as const

    it('send hands the producer each option it was given, converted', async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer.send('t', 1, settings)

      expect(sent[0]!.options).toEqual(converted)
    })

    it('sendMessage and sendBatch take the same options as their second argument', async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer.sendMessage({ topic: 't', value: 1 }, settings)
      await kafkaProducer.sendBatch([{ topic: 't', value: 2 }], settings)

      expect(sent.map(entry => entry.options)).toEqual([converted, converted])
    })

    it("a send without options passes none, so the producer's own settings apply", async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer.send('t', 1)
      await kafkaProducer.sendMessage({ topic: 't', value: 1 })
      await kafkaProducer.sendBatch([{ topic: 't', value: 1 }])

      expect(sent.map(entry => entry.options)).toStrictEqual([{}, {}, {}])
    })

    it('send keeps its settings off the record', async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer.send('t', 1, { key: 'k', ...settings })

      const [message] = sent[0]!.messages as Array<Record<string, unknown>>
      for (const name of Object.keys(settings)) {
        expect(Object.keys(message!)).not.toContain(name)
      }
      expect(message!.key).toBe('k')
    })

    it("the engine's forwards pass no options", async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer[kSend]({ topic: 't', value: 1 })
      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      expect(sent.map(entry => entry.options)).toStrictEqual([{}, {}])
    })

    it('passes a sendTimeout of 0 or less through unchecked, as the library takes it', async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer.send('t', 1, { sendTimeout: 0 })
      await kafkaProducer.sendMessage({ topic: 't', value: 1 }, { sendTimeout: -2 * Millisecond })
      const stream = kafkaProducer.asStream({ batchSize: 1, sendTimeout: 0 })
      stream.write({ topic: 't', value: 1 })
      await stream.close()

      expect(sent.map(entry => entry.options)).toEqual([{ sendTimeout: 0 }, { sendTimeout: -2 }, { sendTimeout: 0 }])
    })
  })

  it('sends a Buffer header unchanged', async () => {
    const { runtime, sent } = fakeRuntime()
    const kafkaProducer = new KafkaProducer(runtime)
    const bytes = Buffer.from([0, 255])

    await kafkaProducer.send('t', 1, { headers: { bin: bytes } })

    const [message] = sent[0].messages as Array<{ headers: Record<string, unknown> }>
    expect(message.headers.bin).toBe(bytes)
  })

  describe('[kSendBytes]', () => {
    it('sends bytes through one producer with pass-through key and value serializers', async () => {
      const serializers: KafkaSerializers = { key: () => undefined, value: () => undefined }
      const { runtime, sent, configs } = fakeRuntime({ serializers })
      const kafkaProducer = new KafkaProducer(runtime)
      const key = Buffer.from('k')
      const value = Buffer.from([0xff, 0x00])

      await kafkaProducer[kSendBytes]({ topic: 'dlt', key, value, headers: { h: '1' } })
      await kafkaProducer[kSendBytes]({ topic: 'dlt', key: null, value: null, headers: {} })

      expect(configs).toHaveLength(1)
      expect(configs[0].serializers.key).toBe(noopSerializer)
      expect(configs[0].serializers.value).toBe(noopSerializer)
      expect(Object.keys(configs[0].serializers).sort()).toEqual(['key', 'value'])
      expect(sent).toEqual([
        { producer: 0, options: {}, messages: [{ topic: 'dlt', key, value, headers: { h: '1' } }] },
        { producer: 0, options: {}, messages: [{ topic: 'dlt', key: null, value: null, headers: {} }] },
      ])
    })

    it("sends a tombstone as null, which the library's strict mode takes", async () => {
      const { runtime, sent } = fakeRuntime()
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer[kSendBytes]({ topic: 'dlt', key: null, value: undefined, headers: {} })

      expect(sent[0].messages).toEqual([{ topic: 'dlt', key: null, value: null, headers: {} }])
    })

    it('keeps the instance serializers on the producer of send', async () => {
      const serializers: KafkaSerializers = { key: () => undefined, value: () => undefined }
      const { runtime, configs } = fakeRuntime({ serializers })
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })
      await kafkaProducer.send('t', 1)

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
      const kafkaProducer = new KafkaProducer(runtime)

      await kafkaProducer.send('t', 1)
      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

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
      const kafkaProducer = new KafkaProducer(runtime)
      await kafkaProducer.send('t', 1)
      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await kafkaProducer.close()
      await kafkaProducer.close()

      expect(closed()).toBe(2)
    })

    it('closes the bytes producer when closing the other rejects, and rethrows that error', async () => {
      const { runtime, closed, closeErrors } = fakeRuntime({ rejectClose: [0] })
      const kafkaProducer = new KafkaProducer(runtime)
      await kafkaProducer.send('t', 1)
      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await expect(kafkaProducer.close()).rejects.toBe(closeErrors[0])

      expect(closed()).toBe(2)
    })

    it('rethrows the first error when both closes reject', async () => {
      const { runtime, closed, closeErrors } = fakeRuntime({ rejectClose: [0, 1] })
      const kafkaProducer = new KafkaProducer(runtime)
      await kafkaProducer.send('t', 1)
      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await expect(kafkaProducer.close()).rejects.toBe(closeErrors[0])

      expect(closed()).toBe(2)
    })

    it('rejects with the bytes producer error when only that close rejects', async () => {
      const { runtime, closed, closeErrors } = fakeRuntime({ rejectClose: [1] })
      const kafkaProducer = new KafkaProducer(runtime)
      await kafkaProducer.send('t', 1)
      await kafkaProducer[kSendBytes]({ topic: 't', key: null, value: null, headers: {} })

      await expect(kafkaProducer.close()).rejects.toBe(closeErrors[1])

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
      const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)

      const err = await sendError(kafkaProducer.send('down', 'secret-value'))

      expect(err.message).not.toContain('secret-value')
      expect(err.cause).toBe(quoting)
    })

    it('send rejects with ErrKafkaSend holding the record it built and the cause', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      const err = await sendError(
        kafkaProducer.send('down', { id: 1 }, { key: 'k', headers: { h: '1' }, partition: 0 }),
      )

      expect(err.code).toBe('ERR_KAFKA_SEND')
      expect(err.cause).toBe(boom)
      expect(err.records).toEqual([{ topic: 'down', value: { id: 1 }, key: 'k', headers: { h: '1' }, partition: 0 }])
      expect(broker.sent).toEqual([])
    })

    it('sendMessage rejects with the message it was given, and reports it', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )
      const message = { topic: 'down', value: 1 }

      const err = await sendError(kafkaProducer.sendMessage(message))

      expect(err.cause).toBe(boom)
      expect(err.records).toHaveLength(1)
      expect(err.records[0]).toBe(message)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(err)
    })

    it('sendBatch rejects with every message of the batch, in order, and reports it', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )
      const a = { topic: 'down', value: 1 }
      const b = { topic: 'down', value: 2 }

      const err = await sendError(kafkaProducer.sendBatch([a, b]))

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
      const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
      const a = { topic: 'down', value: 1 }
      const b = { topic: 'down', value: 2 }
      const batch = [a, b]

      const rejected = sendError(kafkaProducer.sendBatch(batch))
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
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      const err = await sendError(kafkaProducer.send('down', 1))

      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(err)
    })

    it('rejects with ErrKafkaSend when onSendError throws', async () => {
      const broker = failing()
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({
          clients: broker.clients(),
          onSendError: () => {
            throw new Error('hook')
          },
        }).runtime,
      )

      const err = await sendError(kafkaProducer.send('down', 1))

      expect(err.cause).toBe(boom)
    })

    it('rejects without waiting for onSendError, and leaves no unhandled rejection when the hook rejects', async () => {
      const broker = failing()
      const unhandled: unknown[] = []
      const record = (reason: unknown): number => unhandled.push(reason)
      process.on('unhandledRejection', record)
      try {
        const held = Promise.withResolvers<void>()
        const kafkaProducer = new KafkaProducer(
          fakeRuntime({ clients: broker.clients(), onSendError: (): void => held.promise as unknown as void }).runtime,
        )

        const err = await sendError(kafkaProducer.send('down', 1))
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
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      await kafkaProducer.send('up', 1)
      await kafkaProducer.sendMessage({ topic: 'up', value: 2 })
      await kafkaProducer.sendBatch([
        { topic: 'up', value: 3 },
        { topic: 'up', value: 4 },
      ])

      expect(seen).toEqual([])
      expect(broker.sent).toHaveLength(4)
    })

    it('leaves a send through producer() unwrapped and unreported', async () => {
      const broker = failing()
      const seen: ErrKafkaSend[] = []
      const kafkaProducer = new KafkaProducer(
        fakeRuntime({ clients: broker.clients(), onSendError: e => seen.push(e) }).runtime,
      )

      await expect(kafkaProducer.producer().send({ messages: [{ topic: 'down', value: 1 }] })).rejects.toBe(boom)
      expect(seen).toEqual([])
    })
  })
  describe('asStream', () => {
    const instance = { acks: -1, idempotent: false, compression: 'none', retries: 3 } as const

    it('writes each record through the producer in batches of batchSize', async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 2 })

      stream.write({ topic: 't', value: 1 })
      stream.write({ topic: 't', value: 2 })
      stream.write({ topic: 't', value: 3 })
      await stream.close()

      expect(sent.map(entry => entry.messages)).toEqual([
        [
          { topic: 't', value: 1 },
          { topic: 't', value: 2 },
        ],
        [{ topic: 't', value: 3 }],
      ])
    })

    it("sends each batch with the stream's settings", async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({
        batchSize: 1,
        acks: 'leader',
        idempotent: false,
        compression: 'gzip',
        sendTimeout: 1.5 * Millisecond,
        autocreateTopics: true,
        repeatOnStaleMetadata: false,
      })

      stream.write({ topic: 't', value: 1 })
      stream.write({ topic: 't', value: 2 })
      await stream.close()

      const settings = {
        acks: 1,
        idempotent: false,
        compression: 'gzip',
        sendTimeout: 2,
        autocreateTopics: true,
        repeatOnStaleMetadata: false,
      }
      expect(sent.map(entry => entry.options)).toStrictEqual([settings, settings])
    })

    it('asStream gives the stream the highWaterMark it was given, whatever its batchSize', () => {
      const { runtime } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      expect(kafkaProducer.asStream({ highWaterMark: 4, batchSize: 20 }).writableHighWaterMark).toBe(4)
    })

    it.each([
      { size: 'its batchSize', options: { batchSize: 20 }, held: 20 },
      { size: 'the default batchSize', options: {}, held: 100 },
    ])('a stream without a highWaterMark holds no more than $size before a write waits', ({ options, held }) => {
      const { runtime } = fakeRuntime({ producer: instance })

      expect(new KafkaProducer(runtime).asStream(options).writableHighWaterMark).toBe(held)
    })

    it.each([
      { size: 'its batchSize', options: { batchSize: 20 }, count: 40, batches: [20, 20] },
      { size: 'the default batchSize', options: {}, count: 200, batches: [100, 100] },
    ])(
      'a source piped into a stream without a highWaterMark fills each batch to $size',
      async ({ options, count, batches }) => {
        const { runtime, sent } = fakeRuntime({ producer: instance })
        const records = Array.from({ length: count }, (_, value) => ({ topic: 't', value }))

        await pipeline(Readable.from(records), new KafkaProducer(runtime).asStream(options))

        expect(sent.map(entry => entry.messages.length)).toEqual(batches)
      },
    )

    it('a partial batch is sent once batchTime has passed, rounded up to whole milliseconds', async () => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const stream = kafkaProducer.asStream({ batchSize: 10, batchTime: 1.5 * Millisecond })
        stream.write({ topic: 't', value: 1 })

        await vi.advanceTimersByTimeAsync(1)
        expect(sent).toHaveLength(0)

        await vi.advanceTimersByTimeAsync(1)
        expect(sent.map(entry => entry.messages)).toEqual([[{ topic: 't', value: 1 }]])
        await stream.close()
      } finally {
        await vi.runOnlyPendingTimersAsync()
        vi.useRealTimers()
      }
    })

    it('a batch passes through the send channel', async ({ onTestFinished }) => {
      const { runtime, sent } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      const { started } = observe(onTestFinished, ctx => ctx.records[0]!.setHeader('x-trace', 'a'))
      const stream = kafkaProducer.asStream({ batchSize: 2 })

      stream.write({ topic: 'a', value: 1 })
      stream.write({ topic: 'b', value: 2 })
      stream.write({ topic: 'c', value: 3 })
      await stream.close()

      expect(started.map(ctx => ctx.records.map(record => record.topic))).toEqual([['a', 'b'], ['c']])
      expect(
        sent.map(entry => entry.messages.map(message => (message as { headers: Map<string, string> }).headers)),
      ).toEqual([[new Map([['x-trace', 'a']]), new Map()], [new Map([['x-trace', 'a']])]])
    })

    it('a failed batch destroys the stream with ErrKafkaSend holding the batch, and reports it once', async () => {
      const boom = new Error('down')
      const seen: ErrKafkaSend[] = []
      const { runtime } = fakeRuntime({ sendError: () => boom, onSendError: error => seen.push(error) })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 1 })
      const failed = once(stream, 'error')

      stream.write({ topic: 't', value: 1 })
      const [error] = (await failed) as [ErrKafkaSend]

      expect(error).toBeInstanceOf(ErrKafkaSend)
      expect(error.records).toEqual([{ topic: 't', value: 1 }])
      expect(error.cause).toBe(boom)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(error)
    })

    it('reports each batch in batch mode', async () => {
      const result = { offsets: [{ topic: 't', partition: 0, offset: 4n }] }
      const { runtime } = fakeRuntime({ producer: instance, offsets: () => result })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 2, reportMode: 'batch' })
      const reports: unknown[] = []
      stream.on('delivery-report', report => reports.push(report))

      stream.write({ topic: 't', value: 1 })
      stream.write({ topic: 't', value: 2 })
      stream.write({ topic: 't', value: 3 })
      await stream.close()

      expect(reports).toEqual([
        { batchId: 0, count: 2, result },
        { batchId: 1, count: 1, result },
      ])
      expect((reports[0] as { result: unknown }).result).toBe(result)
    })

    it("the stream's producer is the KafkaProducer's library producer", () => {
      const { runtime } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)

      expect(kafkaProducer.asStream().producer).toBe(kafkaProducer.producer())
    })

    it("under client.strict, asStream refuses a batchSize of 0 with the library's UserError", async () => {
      const runtime = (strict: boolean): KafkaRuntime =>
        fakeRuntime({ clients: defaultKafkaClients, producer: instance, client: { strict } }).runtime
      const strict = new KafkaProducer(runtime(true))
      const lenient = new KafkaProducer(runtime(false))
      try {
        expect(() => strict.asStream({ batchSize: 0 })).toThrow(
          expect.objectContaining({ code: 'PLT_KFK_USER' }) as Error,
        )
        expect(strict.asStream({ acks: 'leader', idempotent: false, batchTime: 1.5 * Millisecond })).toBeDefined()
        expect(lenient.asStream({ batchSize: 0 })).toBeDefined()
      } finally {
        await strict.close()
        await lenient.close()
      }
    })

    it('close ends an open stream, sending what it held, before it closes the producer', async () => {
      const gate = Promise.withResolvers<void>()
      const { runtime, sent, closed, created, sendStarted } = fakeRuntime({
        producer: instance,
        sendGate: gate.promise,
      })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 10 })
      stream.write({ topic: 't', value: 1 })

      const closing = kafkaProducer.close()
      await sendStarted
      expect(closed()).toBe(0)
      gate.resolve()
      await closing

      expect(sent.map(entry => entry.messages)).toEqual([[{ topic: 't', value: 1 }]])
      expect(closed()).toBe(1)
      expect(created()).toBe(1)
    })

    it("close still closes the producers when a stream's last batch fails, and rethrows that error", async () => {
      const { runtime, closed } = fakeRuntime({ producer: instance, sendError: () => new Error('down') })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 10 })
      stream.write({ topic: 't', value: 1 })

      const error = await sendError(kafkaProducer.close())

      expect(error.records).toEqual([{ topic: 't', value: 1 }])
      expect(closed()).toBe(1)
    })

    it('close leaves a stream that already finished alone', async () => {
      const { runtime, sent, closed } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 10 })
      stream.write({ topic: 't', value: 1 })
      await stream.close()

      await kafkaProducer.close()

      expect(sent).toHaveLength(1)
      expect(closed()).toBe(1)
    })

    it("close hears a second stream's failure while the first still sends", async () => {
      const gate = Promise.withResolvers<void>()
      const { runtime, closed } = fakeRuntime({
        producer: instance,
        sendGate: gate.promise,
        sendError: messages => (messages[0]!.topic === 'down' ? new Error('down') : undefined),
      })
      const kafkaProducer = new KafkaProducer(runtime)
      const uncaught: unknown[] = []
      const record = (error: unknown): number => uncaught.push(error)
      process.on('uncaughtException', record)
      try {
        const first = kafkaProducer.asStream({ batchSize: 10, batchTime: -1 })
        const second = kafkaProducer.asStream({ batchSize: 10, batchTime: -1 })
        const failed = once(second, 'error')
        first.write({ topic: 'held', value: 1 })
        second.write({ topic: 'down', value: 2 })

        const closing = sendError(kafkaProducer.close())
        await failed
        expect(closed()).toBe(0)
        gate.resolve()
        const error = await closing

        expect(error.records).toEqual([{ topic: 'down', value: 2 }])
        expect(uncaught).toEqual([])
        expect(closed()).toBe(1)
      } finally {
        process.off('uncaughtException', record)
      }
    })

    it('close closes the producers it started with, and leaves alone a send that starts right after it', async () => {
      const { runtime, created, closed } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      await kafkaProducer.send('t', 1)

      const closing = kafkaProducer.close()
      await kafkaProducer.send('t', 2)
      await closing

      expect(created()).toBe(2)
      expect(closed()).toBe(1)
    })

    it.each([
      { sender: 'the write that fills it', batchSize: 1 },
      { sender: 'its timer', batchSize: 10 },
    ])('sends a batch in the async context the stream was opened in when $sender sends it', async ({ batchSize }) => {
      const contexts = new AsyncLocalStorage<string>()
      const sentIn: Array<string | undefined> = []
      const { runtime, sendStarted } = fakeRuntime({
        producer: instance,
        offsets: () => {
          sentIn.push(contexts.getStore())
          return {}
        },
      })
      const stream = contexts.run('opener', () => new KafkaProducer(runtime).asStream({ batchSize }))

      contexts.run('writer', () => stream.write({ topic: 't', value: 1 }))
      await sendStarted
      await stream.close()

      expect(sentIn).toEqual(['opener'])
    })

    it('tells onSendError and the send channel of a batch in the context the stream was opened in', async ({
      onTestFinished,
    }) => {
      const contexts = new AsyncLocalStorage<string>()
      const seenIn: Array<string | undefined> = []
      const { runtime } = fakeRuntime({
        producer: instance,
        sendError: () => new Error('down'),
        onSendError: () => seenIn.push(contexts.getStore()),
      })
      const handlers = {
        start: () => seenIn.push(contexts.getStore()),
        asyncEnd: () => seenIn.push(contexts.getStore()),
      }
      channel.subscribe(handlers)
      onTestFinished(() => channel.unsubscribe(handlers))
      const stream = contexts.run('opener', () => new KafkaProducer(runtime).asStream({ batchSize: 1 }))
      const failed = once(stream, 'error')

      contexts.run('writer', () => stream.write({ topic: 't', value: 1 }))
      await failed

      expect(seenIn).toEqual(['opener', 'opener', 'opener'])
    })

    it('close waits for a stream the application has ended and that still sends', async () => {
      const gate = Promise.withResolvers<void>()
      const { runtime, closed, sendStarted } = fakeRuntime({ producer: instance, sendGate: gate.promise })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 10 })
      let closedAtFinish: number | undefined
      stream.once('finish', () => (closedAtFinish = closed()))
      stream.end({ topic: 't', value: 1 })
      await sendStarted

      const closing = kafkaProducer.close()
      gate.resolve()
      await closing

      expect(closedAtFinish).toBe(0)
      expect(closed()).toBe(1)
    })

    it.each([
      { work: 'a send', start: (kafkaProducer: KafkaProducer) => kafkaProducer.send('t', 2) },
      {
        work: 'a forward',
        start: (kafkaProducer: KafkaProducer) =>
          kafkaProducer[kSendBytes]({ topic: 't', value: Buffer.from('2'), headers: {} }),
      },
    ])('close leaves alone $work that starts while an open stream still sends', async ({ start }) => {
      const gate = Promise.withResolvers<void>()
      const { runtime, sent, closed, sendStarted } = fakeRuntime({ producer: instance, sendGate: gate.promise })
      const kafkaProducer = new KafkaProducer(runtime)
      kafkaProducer.asStream({ batchSize: 10 }).write({ topic: 't', value: 1 })

      const closing = kafkaProducer.close()
      await sendStarted
      const late = start(kafkaProducer)
      gate.resolve()
      await Promise.all([closing, late])

      expect(sent.map(entry => entry.producer)).toEqual([0, 1])
      expect(closed()).toBe(1)
    })

    it('close leaves a stream opened while it waits for the others open, and a second close ends it', async () => {
      const gate = Promise.withResolvers<void>()
      const { runtime, created, closed, sent, sendStarted } = fakeRuntime({
        producer: instance,
        sendGate: gate.promise,
      })
      const kafkaProducer = new KafkaProducer(runtime)
      kafkaProducer.asStream({ batchSize: 10 }).write({ topic: 't', value: 1 })

      const closing = kafkaProducer.close()
      await sendStarted
      const late = kafkaProducer.asStream({ batchSize: 10, batchTime: -1 })
      late.write({ topic: 't', value: 2 })
      gate.resolve()
      await closing

      expect(late.writableEnded).toBe(false)
      expect(sent.map(entry => entry.messages)).toEqual([[{ topic: 't', value: 1 }]])
      expect(created()).toBe(2)
      expect(closed()).toBe(1)

      await kafkaProducer.close()

      expect(sent.map(entry => entry.messages)).toEqual([[{ topic: 't', value: 1 }], [{ topic: 't', value: 2 }]])
      expect(created()).toBe(2)
      expect(closed()).toBe(2)
    })

    it("a stream without settings passes none, so the producer's own apply", async () => {
      const { runtime, sent } = fakeRuntime({ producer: { ...instance, acks: 1 } })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 1 })

      stream.write({ topic: 't', value: 1 })
      await stream.close()

      expect(sent.map(entry => entry.options)).toStrictEqual([{}])
    })

    it('close resolves when the application destroyed a stream just before it', async () => {
      const { runtime, closed } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 10 })

      stream.destroy()
      await kafkaProducer.close()

      expect(closed()).toBe(1)
    })

    it("close called from a failed stream's error handler closes the producer and does not reject with that error", async () => {
      const { runtime, closed } = fakeRuntime({ producer: instance, sendError: () => new Error('down') })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 1 })
      const closing = new Promise<void>((resolve, reject) => {
        stream.once('error', () => kafkaProducer.close().then(resolve, reject))
      })

      stream.write({ topic: 't', value: 1 })
      await closing

      expect(closed()).toBe(1)
    })

    it("close rethrows a stream's failure over a producer's, still closes the producer, and reports the batch once", async () => {
      const seen: ErrKafkaSend[] = []
      const { runtime, closed } = fakeRuntime({
        producer: instance,
        sendError: () => new Error('down'),
        rejectClose: [0],
        onSendError: error => seen.push(error),
      })
      const kafkaProducer = new KafkaProducer(runtime)
      const stream = kafkaProducer.asStream({ batchSize: 10 })
      stream.write({ topic: 't', value: 1 })

      const error = await sendError(kafkaProducer.close())

      expect(error.records).toEqual([{ topic: 't', value: 1 }])
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(error)
      expect(closed()).toBe(1)
    })

    it("a subscriber of the library's instances channel sees the KafkaProducer's library producer on a new stream", () => {
      const { runtime } = fakeRuntime({ producer: instance })
      const kafkaProducer = new KafkaProducer(runtime)
      const seen: unknown[] = []
      const listener = (message: unknown): void => {
        const { type, instance } = message as { type: string; instance: { producer: unknown } }
        if (type === 'producer-stream') {
          seen.push(instance.producer)
        }
      }
      instancesChannel.subscribe(listener)
      try {
        kafkaProducer.asStream()
      } finally {
        instancesChannel.unsubscribe(listener)
      }

      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(kafkaProducer.producer())
    })
  })
})

describe('send channel', () => {
  it("lets a subscriber add a header to the record sent without touching the caller's headers", async ({
    onTestFinished,
  }) => {
    const broker = new FakeBroker()
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
    const { started, ended } = observe(onTestFinished, ctx => ctx.records[0]!.setHeader('x-trace', 'a'))
    const headers = { source: 'test' }

    await kafkaProducer.send('orders', 'v', { headers })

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

  it("resolves the producer's result to the caller and keeps it off the context", async ({ onTestFinished }) => {
    const result = { offsets: [{ topic: 'orders', partition: 1, offset: 5n }] }
    const { runtime } = fakeRuntime({ offsets: () => result })
    const kafkaProducer = new KafkaProducer(runtime)
    const { ended } = observe(onTestFinished)

    expect(await kafkaProducer.send('orders', 'v')).toBe(result)

    expect(ended).toHaveLength(1)
    expect((ended[0] as { result?: unknown }).result).toBe(undefined)
  })

  it('sends a header Buffer as it was when set, whatever the subscriber does to it afterwards', async ({
    onTestFinished,
  }) => {
    const broker = new FakeBroker()
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
    const bytes = Buffer.from('abc')
    observe(onTestFinished, ctx => {
      ctx.records[0]!.setHeader('x-bytes', bytes)
      bytes.write('xyz')
    })

    await kafkaProducer.send('orders', 'v')

    const [sent] = await broker.sentTo('orders', 1)
    expect((sent!.headers as Map<string, Buffer>).get('x-bytes')).toEqual(Buffer.from('abc'))
  })

  it('gives a subscriber frozen views whose enumerable keys are the topic and setHeader', async ({
    onTestFinished,
  }) => {
    const broker = new FakeBroker()
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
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

    await kafkaProducer.sendBatch([
      { topic: 'a', value: 1 },
      { topic: 'b', value: 2 },
    ])

    expect(keys).toEqual(['topic', 'setHeader'])
    expect(thrown).toHaveLength(2)
    expect(thrown.every(error => error instanceof TypeError)).toBe(true)
    expect(broker.sent.map(message => message.topic)).toEqual(['a', 'b'])
  })

  it('gives a subscriber each record of a batch as given, in order, not enumerable', async ({ onTestFinished }) => {
    const kafkaProducer = new KafkaProducer(fakeRuntime().runtime)
    let records: readonly KafkaSendRecord[] = []
    observe(onTestFinished, ctx => {
      records = ctx.records
    })
    const first = { topic: 'a', key: 'k1', value: { n: 1 } }
    const second = { topic: 'a', key: 'k2', value: { n: 2 } }

    await kafkaProducer.sendBatch([first, second])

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
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients }).runtime)

    await kafkaProducer[kSendBytes]({ topic: 'dlt', key: null, value: null, headers: {} })

    expect(seen).toEqual(['test'])
  })

  it('gives a subscriber the key and value of a forwarded record as bytes', async ({ onTestFinished }) => {
    const kafkaProducer = new KafkaProducer(fakeRuntime().runtime)
    let records: readonly KafkaSendRecord[] = []
    observe(onTestFinished, ctx => {
      records = ctx.records
    })
    const key = Buffer.from('k')
    const value = Buffer.from([0xff, 0x00])

    await kafkaProducer[kSendBytes]({ topic: 'dlt', key, value, headers: {} })

    expect(records[0]!.message.key).toBe(key)
    expect(records[0]!.message.value).toBe(value)
  })

  it('sets the producer error on the context while the caller gets ErrKafkaSend with it as the cause', async ({
    onTestFinished,
  }) => {
    const producerError = new Error('broker down')
    const broker = new FakeBroker({ sendError: () => producerError })
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
    const { ended } = observe(onTestFinished)

    const error = await sendError(kafkaProducer.send('orders', 'v'))

    expect(ended).toHaveLength(1)
    expect(ended[0]!.error).toBe(producerError)
    expect(error.cause).toBe(producerError)
  })

  it("hands the producer the caller's own record when nothing subscribes", async () => {
    const broker = new FakeBroker()
    const kafkaProducer = new KafkaProducer(fakeRuntime({ clients: broker.clients() }).runtime)
    const message = { topic: 'orders', value: 'v' }

    await kafkaProducer.sendMessage(message)

    expect(broker.sent).toHaveLength(1)
    expect(broker.sent[0]).toBe(message)
  })
})
