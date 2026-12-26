import { createApplication } from '@caffeinejs/application'
import { describe, it, expect } from 'vitest'

import { KafkaWithClients } from '../../broker.testkit.js'
import type { ConsumerClient, KafkaClients, KafkaMessage, KafkaOutboundMessage, LibraryProducer } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import type { KafkaFailure } from '../../observability/observability.js'
import { KafkaProducer } from '../../producer.js'
import { $k } from '../pickers.js'

// --- a minimal in-memory broker: producer sends are delivered to consumer streams by topic -----------------

function toMessage(out: KafkaOutboundMessage): KafkaMessage {
  return {
    key: out.key ?? '',
    value: out.value,
    topic: out.topic,
    partition: out.partition ?? 0,
    offset: 0n,
    timestamp: 0n,
    headers: new Map(),
    headerEntries: [],
    leaderEpoch: 0,
    metadata: {},
    commit: () => {},
    toJSON: () => ({}) as never,
  }
}

class FakeStream {
  readonly topics: Set<string>
  #queue: KafkaMessage[] = []
  #waiters: Array<(r: IteratorResult<KafkaMessage>) => void> = []
  #closed = false

  constructor(topics: string[]) {
    this.topics = new Set(topics)
  }

  deliver(message: KafkaMessage): void {
    if (this.#closed) {
      return
    }
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) {
      waiter({ value: message, done: false })
    } else {
      this.#queue.push(message)
    }
  }

  close(): Promise<void> {
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ value: undefined as unknown as KafkaMessage, done: true })
    }
    return Promise.resolve()
  }

  [Symbol.asyncIterator](): AsyncIterator<KafkaMessage> {
    return {
      next: (): Promise<IteratorResult<KafkaMessage>> => {
        const queued = this.#queue.shift()
        if (queued !== undefined) {
          return Promise.resolve({ value: queued, done: false })
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as unknown as KafkaMessage, done: true })
        }
        return new Promise(resolve => this.#waiters.push(resolve))
      },
    }
  }
}

class FakeBroker {
  readonly streams: FakeStream[] = []

  clients(): KafkaClients {
    return {
      createProducer: () =>
        ({
          send: (options: { messages: KafkaOutboundMessage[]; acks?: number } & Record<string, unknown>) => {
            for (const message of options.messages) {
              const km = toMessage(message)
              for (const stream of this.streams) {
                if (stream.topics.has(message.topic)) {
                  stream.deliver(km)
                }
              }
            }
            return Promise.resolve({})
          },
          close: () => Promise.resolve(),
        }) as unknown as LibraryProducer,
      createConsumer: (): ConsumerClient => ({
        consume: (options: { topics: string[] }) => {
          const stream = new FakeStream(options.topics)
          this.streams.push(stream)
          return Promise.resolve(stream)
        },
        close: () => Promise.resolve(),
      }),
    }
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

// --- handler classes (module scope; unique topics to avoid cross-test/-file interference) -------------------

const singletonReceived = deferred<KafkaMessage>()

@KafkaHandler()
class SingletonConsumer {
  @KafkaListener({ topics: 'kt-orders' })
  onOrder(message: KafkaMessage): void {
    singletonReceived.resolve(message)
  }
}

const failureSeen = deferred<KafkaFailure>()
let ktThrown: unknown

@KafkaHandler()
class ThrowingConsumer {
  @KafkaListener({ topics: 'kt-err' })
  onEvent(): void {
    ktThrown = new Error('boom')
    throw ktThrown
  }
}

const paramsReceived = deferred<{ value: unknown; key: string }>()

@KafkaHandler()
class ParamsConsumer {
  @KafkaListener({ topics: 'kt-params' })
  @KafkaParams(k => [k.value(), k.key()])
  onEvent(value: unknown, key: string): void {
    paramsReceived.resolve({ value, key })
  }
}

const pickReceived = deferred<unknown[]>()

@KafkaHandler()
class PickListConsumer {
  @KafkaListener({ topics: 'kt-picks' })
  @KafkaParams([$k.key(), $k.value()])
  onEvent(...args: unknown[]): void {
    pickReceived.resolve(args)
  }
}

const GROUP = 'kafka-test-default'

describe('KafkaListenerContainer', () => {
  it('dispatches a produced message to the matching @KafkaListener (singleton)', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('localhost:9092').groupID(GROUP)),
    )

    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('kt-orders', { id: 7 })

    const message = await singletonReceived.promise
    expect(message.topic).toBe('kt-orders')
    expect(message.value).toEqual({ id: 7 })

    await built.close()
  })

  it('reports a handler failure to onFailure instead of crashing the stream', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('localhost:9092')
          .groupID(GROUP)
          .onFailure(failure => failureSeen.resolve(failure)),
      ),
    )

    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('kt-err', 'x')

    const failure = await failureSeen.promise
    expect(failure.error).toBe(ktThrown)
    expect([failure.stage, failure.attempt, failure.topic, failure.offset, failure.capped]).toEqual([
      'recover',
      1,
      'kt-err',
      0n,
      false,
    ])

    await built.close()
  })

  it('extracts handler arguments via @KafkaParams', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('localhost:9092').groupID(GROUP)),
    )

    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('kt-params', { n: 1 }, { key: 'kk' })

    const received = await paramsReceived.promise
    expect(received).toEqual({ value: { n: 1 }, key: 'kk' })

    await built.close()
  })

  it('takes the @KafkaParams pickers as a list, in argument order', async () => {
    const broker = new FakeBroker()
    const built = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('localhost:9092').groupID(GROUP)),
    )
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('kt-picks', { n: 1 }, { key: 'kk' })

    expect(await pickReceived.promise).toEqual(['kk', { n: 1 }])

    await built.close()
  })
})
