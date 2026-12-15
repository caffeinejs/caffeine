import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { DeserializationErrorRecord, KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaConfigurer } from '../../feature.js'
import type { KafkaFailure } from '../../observability/observability.js'
import { blockingRetry, retryTopics, type RetryStrategy } from '../../retry/retry.js'
import { kafkaListenerContainer } from '../../symbols.js'
import { KafkaTemplate } from '../../template.js'
import type { KafkaListenerContainer } from '../consumer.js'

class ErrDecode extends Error {
  override name = 'ErrDecode'
}

// A value deserializer that always throws.
function throwingDeserializer(): never {
  throw new ErrDecode('cannot decode')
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

let partDelivered = 0

@KafkaHandler()
@Profile('deser-part')
class BadPartConsumer {
  @KafkaListener({ topic: 'dp-topic', groupId: 'dp-group' })
  onEvent(): void {
    partDelivered++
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
    expect(error).toBeInstanceOf(ErrDecode)
    expect(record.topic).toBe('de-topic')
    expect(delivered).toBeUndefined() // listener never ran

    await built.close()
  })

  it('hands the deserialization-error handler header bytes', async () => {
    const received = deferred<DeserializationErrorRecord>()
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['deser-error'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupId('de-group')
          .onDeserializationError((_error, record) => received.resolve(record)),
      ),
    )
    await app.run()

    try {
      const bytes = Buffer.from([0xff, 0x00, 0x80])
      await app.container.get<KafkaTemplate>(KafkaTemplate).send('de-topic', 'not-decodable', { headers: { h: bytes } })

      const record = await received.promise
      expect(record.headers?.get('h')).toEqual(bytes)
    } finally {
      await app.close()
    }
  })

  it.each(['key', 'value'] as const)('hands the handler both parts of the record when the %s is bad', async part => {
    partDelivered = 0
    const received = deferred<DeserializationErrorRecord>()
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['deser-part'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .deserializers({ key: String as never, value: String as never, [part]: throwingDeserializer as never })
          .onDeserializationError((_error, record) => received.resolve(record)),
      ),
    )
    await app.run()

    try {
      broker.produce({ topic: 'dp-topic', key: 'K', value: Buffer.from('V') })

      expect(await received.promise).toMatchObject({
        payloadType: part,
        rawKey: Buffer.from('K'),
        rawValue: Buffer.from('V'),
      })
      await broker.committedOn('dp-topic', 1)
      expect(partDelivered).toBe(0)
    } finally {
      await app.close()
    }
  })
})

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

let rejectedDelivered = 0

@KafkaHandler()
@Profile('deser-rejects')
class DeserRejectsConsumer {
  @KafkaListener({ topic: 'dr-topic', groupId: 'dr-group', deserializers: { value: throwingDeserializer as never } })
  onEvent(): void {
    rejectedDelivered++
  }
}

describe('failed deserialization-error handling', () => {
  let running: { close(): Promise<void> } | undefined

  afterEach(async () => {
    if (vi.isFakeTimers()) {
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
    }
    await running?.close()
    running = undefined
  })

  it('leaves the record uncommitted when onDeserializationError rejects, and handles it after the reopen', async () => {
    rejectedDelivered = 0
    const boom = new ErrBoom('sink down')
    let calls = 0
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['deser-rejects'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b').onDeserializationError(() => {
          calls++
          if (calls === 1) {
            throw boom
          }
        }),
      ),
    )
    await app.run()
    running = app
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const errored = deferred<void>()
    app.container.get<KafkaListenerContainer>(kafkaListenerContainer('default')).on('error', () => errored.resolve())

    broker.produce({ topic: 'dr-topic', value: 'not-decodable' })
    await errored.promise

    expect(broker.committed.filter(m => m.topic === 'dr-topic')).toEqual([])

    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(1000)
    await broker.committedOn('dr-topic', 1)

    expect(broker.committed.filter(m => m.topic === 'dr-topic')).toHaveLength(1)
    expect(calls).toBe(2)
    expect(rejectedDelivered).toBe(0)
  })
})

describe('deserialization failure without onDeserializationError', () => {
  let running: { close(): Promise<void> } | undefined

  afterEach(async () => {
    await running?.close()
    running = undefined
  })

  it('commits the record once onFailure observed the failure, without running the listener', async () => {
    rejectedDelivered = 0
    const observed: KafkaFailure[] = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['deser-rejects'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b').onFailure(failure => {
          observed.push(failure)
        }),
      ),
    )
    await app.run()
    running = app

    broker.produce({ topic: 'dr-topic', value: 'not-decodable' })
    await broker.committedOn('dr-topic', 1)

    expect(observed).toHaveLength(1)
    expect(observed[0]!.error).toBeInstanceOf(ErrDecode)
    expect(observed[0]!.record.topic).toBe('dr-topic')
    expect({ ...observed[0]!, error: undefined }).toStrictEqual({
      instance: 'default',
      groupId: 'dr-group',
      topic: 'dr-topic',
      partition: 0,
      offset: 0n,
      stage: 'deserialization',
      attempt: 0,
      error: undefined,
      capped: false,
    })
    expect(broker.committed.filter(m => m.topic === 'dr-topic')).toHaveLength(1)
    expect(rejectedDelivered).toBe(0)
  })

  it('commits the record even when onFailure throws', async () => {
    rejectedDelivered = 0
    const errors: unknown[] = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['deser-rejects'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b').onFailure(() => {
          throw new ErrBoom('onFailure failed')
        }),
      ),
    )
    await app.run()
    running = app
    app.container
      .get<KafkaListenerContainer>(kafkaListenerContainer('default'))
      .on('error', error => errors.push(error))

    broker.produce({ topic: 'dr-topic', value: 'not-decodable' })
    await broker.committedOn('dr-topic', 1)

    expect(broker.committed.filter(m => m.topic === 'dr-topic')).toHaveLength(1)
    expect(rejectedDelivered).toBe(0)
    expect(errors).toEqual([])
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

let bytesSeen: unknown[] = []
let keysSeen: unknown[] = []
let bytesHandled = deferred<void>()

@KafkaHandler()
@Profile('retry-bytes')
class RetryBytesConsumer {
  @KafkaListener({
    topic: 'rb-topic',
    groupId: 'rb-group',
    deserializers: { value: ((data: Buffer) => ({ text: data.toString() })) as never },
  })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(message: KafkaMessage): void {
    keysSeen.push(message.key)
    bytesSeen.push(message.value)
    if (bytesSeen.length === 1) {
      throw new ErrBoom('first delivery')
    }
    bytesHandled.resolve()
  }
}

describe('retry with per-listener deserializers', () => {
  it('forwards the original key and value bytes, so the retry delivery deserializes as the first did', async () => {
    bytesSeen = []
    keysSeen = []
    bytesHandled = deferred<void>()
    const key = Buffer.from([0xff, 0x00, 0x7f])
    const value = Buffer.from('hello')
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['retry-bytes'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b').deserializers({
          key: ((b?: Buffer) => (b === undefined ? undefined : `key:${b.toString('hex')}`)) as never,
        }),
      ),
    )
    await app.run()

    try {
      // The outbound type says string; the broker, like the library, takes bytes.
      broker.produce({ topic: 'rb-topic', key: key as unknown as string, value })
      await bytesHandled.promise

      expect(keysSeen).toEqual(['key:ff007f', 'key:ff007f'])
      expect(bytesSeen).toEqual([{ text: 'hello' }, { text: 'hello' }])
      const [forwarded] = await broker.sentTo('rb-topic-rb-group-retry-0', 1)
      expect(Buffer.compare(forwarded.key as unknown as Buffer, key)).toBe(0)
      expect(Buffer.compare(forwarded.value as Buffer, value)).toBe(0)
    } finally {
      await app.close()
    }
  })
})

// Built from blocking retry, so the group keeps no bytes; its dispatch forwards every record.
const composedForward: RetryStrategy = {
  ...blockingRetry({ attempts: 1 }),
  async dispatch(delivery) {
    await delivery.forward('cf-out')
    await delivery.commitAdvance()
  },
}

@KafkaHandler()
@Profile('composed-forward')
class ComposedForwardConsumer {
  @KafkaListener({
    topic: 'cf-topic',
    groupId: 'cf-group',
    deserializers: { value: ((data: Buffer) => data.toString()) as never },
  })
  @KafkaRetry(composedForward)
  onEvent(): void {}
}

describe('forward from a group that keeps no bytes', () => {
  it('forwards the deserialized key and value of a strategy composed from blockingRetry', async () => {
    const broker = new FakeBroker({ applyDeserializers: true })
    const app = createApplication({ profiles: ['composed-forward'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b')),
    )
    await app.run()

    try {
      broker.produce({ topic: 'cf-topic', key: 'k1', value: Buffer.from('hello') })

      const [forwarded] = await broker.sentTo('cf-out', 1)
      expect(forwarded.key).toBe('k1')
      expect(forwarded.value).toBe('hello')
    } finally {
      await app.close()
    }
  })

  it('reports a failed forward with the producer error, unwrapped and unreported', async () => {
    const boom = new Error('down')
    const broker = new FakeBroker({
      applyDeserializers: true,
      sendError: m => (m.topic === 'cf-out' ? boom : undefined),
    })
    const seen: unknown[] = []
    const app = createApplication({ profiles: ['composed-forward'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').onSendError(e => seen.push(e))),
    )
    await app.run()
    const engine = app.container.get<KafkaListenerContainer>(kafkaListenerContainer('default'))
    const errored = deferred<unknown>()
    engine.on('error', payload => errored.resolve(payload.error))

    try {
      broker.produce({ topic: 'cf-topic', key: 'k1', value: Buffer.from('hello') })

      expect(await errored.promise).toBe(boom)
      expect(seen).toEqual([])
    } finally {
      await app.close()
    }
  })
})
