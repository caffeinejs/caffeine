import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { describe, it, expect } from 'vitest'

import { deferred, FakeBroker as KitBroker, KafkaWithClients } from '../broker.testkit.js'
import type { ConsumerClient, KafkaClients, KafkaMessage, KafkaOutboundMessage, LibraryProducer } from '../config.js'
import { KafkaListenerContainer } from '../consumer/consumer.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import type { KafkaConfigurer } from '../feature.js'
import { IKafkaListenerContainer } from '../index.js'
import { KafkaProducer } from '../producer.js'
import { IKafkaProducer } from '../symbols.js'

// A minimal in-memory broker delivering producer sends to consumer streams by topic (isolated per file).
function toMessage(out: KafkaOutboundMessage): KafkaMessage {
  return {
    key: out.key ?? '',
    value: out.value,
    topic: out.topic,
    partition: 0,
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
  #waiters: Array<(r: IteratorResult<KafkaMessage>) => void> = []
  #queue: KafkaMessage[] = []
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

let resolveNamed!: (m: KafkaMessage) => void
const namedReceived = new Promise<KafkaMessage>(res => {
  resolveNamed = res
})

@KafkaHandler({ instance: 'orders' })
class NamedConsumer {
  @KafkaListener({ topics: 'kt-named' })
  onEvent(message: KafkaMessage): void {
    resolveNamed(message)
  }
}

// The same group id on both instances: a pause names a group of one instance only.
let pausedSeen: ReturnType<typeof deferred<unknown>>
let defaultSeen: ReturnType<typeof deferred<unknown>>

@KafkaHandler({ instance: 'orders' })
@Profile('ni-pause')
class PausedConsumer {
  @KafkaListener({ topics: 'ni-orders', groupID: 'ni-group' })
  on(message: KafkaMessage): void {
    pausedSeen.resolve(message.value)
  }
}

@KafkaHandler()
@Profile('ni-pause')
class ConsumingConsumer {
  @KafkaListener({ topics: 'ni-default', groupID: 'ni-group' })
  on(message: KafkaMessage): void {
    defaultSeen.resolve(message.value)
  }
}

describe('named kafka instances', () => {
  it('pauses a group of the instance whose container is asked, and of no other', async ({ onTestFinished }) => {
    pausedSeen = deferred()
    defaultSeen = deferred()
    const byDefault = new KitBroker()
    const byOrders = new KitBroker()
    const app = createApplication({ profiles: ['ni-pause'] })
      .install(KafkaWithClients(byDefault.clients(), k => k.brokers('localhost:9092')))
      .install(KafkaWithClients(byOrders.clients(), 'orders', k => k.brokers('localhost:9092').groupID('ni-group')))
    onTestFinished(() => app.close())
    await app.run()
    const orders = app.container.get(IKafkaListenerContainer('orders'))
    expect(app.container.get(IKafkaListenerContainer())).toBe(app.container.get(KafkaListenerContainer))

    orders.pause('ni-group')
    byOrders.produce({ topic: 'ni-orders', value: 'o' })
    byDefault.produce({ topic: 'ni-default', value: 'd' })

    expect(await defaultSeen.promise).toBe('d')
    expect(byOrders.delivered).toEqual([])

    orders.resume('ni-group')

    expect(await pausedSeen.promise).toBe('o')
  })

  it('routes to a named handler through the named instance and its own KafkaProducer', async () => {
    const broker = new FakeBroker()
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(broker.clients(), configure) : KafkaWithClients(broker.clients(), i, configure)
    const app = createApplication({})
      .install(kfk(k => k.brokers('localhost:9092').groupID('default-group')))
      .install(kfk(k => k.brokers('localhost:9092').groupID('orders-group'), 'orders'))

    const built = app
    await built.run()
    expect(built.container.get(IKafkaListenerContainer('orders'))).not.toBe(built.container.get(KafkaListenerContainer))

    const def = built.container.get<KafkaProducer>(KafkaProducer)
    const orders = built.container.get<KafkaProducer>(IKafkaProducer('orders'))
    expect(def).not.toBe(orders)

    await orders.send('kt-named', { from: 'orders' })

    const message = await namedReceived
    expect(message.value).toEqual({ from: 'orders' })

    await built.close()
  })

  it('hands the producer and consumer factories the name of their instance', async ({ onTestFinished }) => {
    const base = new KitBroker().clients()
    const seen: string[] = []
    const wrapped: KafkaClients = {
      ...base,
      createProducer: (config, instance) => {
        seen.push(`producer:${instance}`)
        return base.createProducer(config, instance)
      },
      createConsumer: (config, groupID, instance) => {
        seen.push(`consumer:${instance}`)
        return base.createConsumer(config, groupID, instance)
      },
    }
    const app = createApplication({}).install(
      KafkaWithClients(wrapped, 'orders', k => k.brokers('b').groupID('ni-factory')),
    )
    onTestFinished(() => app.close())
    await app.run()

    await app.container.get<KafkaProducer>(IKafkaProducer('orders')).send('ni-factory', 'x')

    expect(new Set(seen)).toEqual(new Set(['consumer:orders', 'producer:orders']))
  })
})
