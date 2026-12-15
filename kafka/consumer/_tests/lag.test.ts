import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import { KAFKA_CHANNELS, type KafkaLagMessage } from '../../observability/observability.js'
import { retryTopics } from '../../retry/retry.js'
import { kafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'

// --- handlers (module scope; the profile of each test picks the ones it boots) ----------------------------------

@KafkaHandler()
@Profile('lg-one', 'lg-two')
class LagFirst {
  @KafkaListener({ topic: 'lg-t', groupId: 'lg-g' })
  on(): void {}
}

@KafkaHandler()
@Profile('lg-two')
class LagSecond {
  @KafkaListener({ topic: 'lg-u', groupId: 'lg-h' })
  on(): void {}
}

@KafkaHandler()
@Profile('lg-retry')
class LagRetried {
  @KafkaListener({ topic: 'lg-r', groupId: 'lg-rg' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  on(): void {}
}

// Two listeners of one group and topic with different deserializers: two consumers in one group.
@KafkaHandler()
@Profile('lg-split')
class LagSplitPlain {
  @KafkaListener({ topic: 'lg-s', groupId: 'lg-sg' })
  on(): void {}
}

@KafkaHandler()
@Profile('lg-split')
class LagSplitRaw {
  @KafkaListener({ topic: 'lg-s', groupId: 'lg-sg', deserializers: { value: ((data: unknown) => data) as never } })
  on(): void {}
}

// --- helpers ---------------------------------------------------------------------------------------------------

const running: Array<{ close(): Promise<void> }> = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
  for (const app of running.splice(0)) {
    await app.close()
  }
})

// What the lag channel publishes, in order.
function observeLag(): KafkaLagMessage[] {
  const seen: KafkaLagMessage[] = []
  const onMessage = (message: unknown): void => {
    seen.push(message as KafkaLagMessage)
  }
  subscribe(KAFKA_CHANNELS.lag, onMessage)
  cleanups.push(() => unsubscribe(KAFKA_CHANNELS.lag, onMessage))
  return seen
}

async function boot(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  options: FakeBrokerOptions = {},
) {
  const broker = new FakeBroker(options)
  const app = createApplication({ profiles: [profile], logger: new RecordingLogger() }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  running.push(app)
  await app.run()
  return { broker, app }
}

// --- tests -----------------------------------------------------------------------------------------------------

describe('lag monitoring', () => {
  it('starts no monitoring, and reports nothing on close, without lagInterval', async () => {
    const seen = observeLag()
    const { broker, app } = await boot('lg-one')

    expect(broker.consumes.map(call => call.groupId)).toEqual(['lg-g'])
    expect(broker.lagMonitors).toEqual([])

    await app.close()

    expect(seen).toEqual([])
  })

  it('monitors every main consumer with its topics and the interval', async () => {
    const { broker } = await boot('lg-two', k => k.lagInterval(30 * Second))

    expect(broker.lagMonitors.toSorted((a, b) => a.groupId.localeCompare(b.groupId))).toEqual([
      { groupId: 'lg-g', topics: ['lg-t'], interval: 30 * Second },
      { groupId: 'lg-h', topics: ['lg-u'], interval: 30 * Second },
    ])
  })

  it('takes the interval from the configuration block', async () => {
    const { broker } = await boot('lg-one', k => k.config({ lagInterval: 5 * Second }))

    expect(broker.lagMonitors).toEqual([{ groupId: 'lg-g', topics: ['lg-t'], interval: 5 * Second }])
  })

  it('monitors no retry consumer, and reports none closing', async () => {
    const seen = observeLag()
    const { broker, app } = await boot('lg-retry', k => k.lagInterval(1 * Second))

    // The listener has a retry consumer of its own, and only the main one is monitored.
    expect(broker.consumes.map(call => call.groupId)).toHaveLength(2)
    expect(broker.lagMonitors).toEqual([{ groupId: 'lg-rg', topics: ['lg-r'], interval: 1 * Second }])

    await app.close()

    expect(seen.map(message => message.groupId)).toEqual(['lg-rg'])
  })

  it('publishes the samples of the consumer that fired, leaving out the partitions it holds no offset for', async () => {
    const seen = observeLag()
    const { broker } = await boot('lg-two', k => k.lagInterval(30 * Second))

    broker.fireLag('lg-g', new Map([['lg-t', [3n, -1n, -2n, 0n]]]))

    expect(seen).toStrictEqual([
      {
        instance: 'default',
        groupId: 'lg-g',
        consumer: 'lg-g#1',
        topics: ['lg-t'],
        partitions: [
          { topic: 'lg-t', partition: 0, lag: 3n },
          { topic: 'lg-t', partition: 3, lag: 0n },
        ],
      },
    ])
  })

  it('publishes an empty sample for the topics of a consumer that closes', async () => {
    const { broker, app } = await boot('lg-two', k => k.lagInterval(30 * Second))
    const seen = observeLag()
    broker.fireLag('lg-g', new Map([['lg-t', [7n]]]))

    await app.close()

    expect(seen.map(message => [message.groupId, message.topics, message.partitions])).toEqual([
      ['lg-g', ['lg-t'], [{ topic: 'lg-t', partition: 0, lag: 7n }]],
      ['lg-g', ['lg-t'], []],
      ['lg-h', ['lg-u'], []],
    ])
  })

  it('names each consumer of a group apart, so their samples never stand for each other', async () => {
    const seen = observeLag()
    const { broker } = await boot('lg-split', k => k.lagInterval(30 * Second))

    broker.fireLag('lg-sg', new Map([['lg-s', [4n]]]))

    expect(seen.map(message => [message.groupId, message.consumer, message.partitions])).toEqual([
      ['lg-sg', 'lg-sg#1', [{ topic: 'lg-s', partition: 0, lag: 4n }]],
      ['lg-sg', 'lg-sg#2', [{ topic: 'lg-s', partition: 0, lag: 4n }]],
    ])
  })

  it('starts no monitoring for a consumer whose open finishes after the stop', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ consumeGate: groupId => (groupId === 'lg-g' ? gate.promise : undefined) })
    const app = createApplication({ profiles: ['lg-one'], logger: new RecordingLogger() }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').lagInterval(30 * Second)),
    )
    running.push(app)
    const starting = app.run()
    await broker.consumesOf('lg-g', 1)
    const engine = app.container.get<KafkaListenerContainer>(kafkaListenerContainer('default'))

    const stopping = engine.stop()
    gate.resolve()
    await stopping
    await starting

    expect(broker.lagMonitors).toEqual([])
    expect(engine.status()).toBe('stopped')
  })
})
