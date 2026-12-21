import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaClients } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaConfigurer } from '../../feature.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { blockingRetry, retryTopics } from '../../retry/retry.js'

@KafkaHandler()
class ProvConsumer {
  @KafkaListener({ topics: 'prov' })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 5 } }))
  onEvent(): void {}
}

// A listener whose strategy pins the retry-topic partition count explicitly (highest precedence).
@KafkaHandler()
class ExplicitConsumer {
  @KafkaListener({ topics: 'provx' })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 5 } }, { partitions: 4 }))
  onEvent(): void {}
}

// A named instance's listener with retry topics, so that instance provisions and creates an admin client.
@KafkaHandler({ instance: 'orders' })
@Profile('prov-named')
class NamedProvConsumer {
  @KafkaListener({ topics: 'prov-named' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {}
}

// A group id Kafka refuses in a topic name (a space), on a listener whose retry topics carry it.
@KafkaHandler()
@Profile('bad-group')
class BadGroupConsumer {
  @KafkaListener({ topics: 'bad-group-orders', groupID: 'bad group' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {}
}

// The same group id on a listener with blocking retry: only the built-in dead-letter topic carries it.
@KafkaHandler()
@Profile('bad-dlt')
class BadDeadLetterConsumer {
  @KafkaListener({ topics: 'bad-dlt-orders', groupID: 'bad group' })
  @KafkaRetry(blockingRetry({ attempts: 2 }))
  onEvent(): void {}
}

// `a-b` in group `c` and `a` in group `b-c` both name `a-b-c-retry-0`.
@KafkaHandler()
@Profile('clash')
class ClashFirstConsumer {
  @KafkaListener({ topics: 'a-b', groupID: 'c' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {}
}

@KafkaHandler()
@Profile('clash')
class ClashSecondConsumer {
  @KafkaListener({ topics: 'a', groupID: 'b-c' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {}
}

@KafkaHandler()
@Profile('shared-dlt')
class SharedDeadLetterFirstConsumer {
  @KafkaListener({ topics: 'shared-dlt-a', groupID: 'sd-1' })
  onEvent(): void {}
}

@KafkaHandler()
@Profile('shared-dlt')
class SharedDeadLetterSecondConsumer {
  @KafkaListener({ topics: 'shared-dlt-b', groupID: 'sd-2' })
  onEvent(): void {}
}

// A dead-letter topic named like the first retry tier, which keeps its own partition count.
@KafkaHandler()
@Profile('dlt-is-retry')
class DeadLetterIsRetryConsumer {
  @KafkaListener({ topics: 'dltr' })
  @KafkaRetry(
    retryTopics(
      { attempts: 2, backoff: { type: 'fixed', delay: 5 } },
      { partitions: 4, deadLetterNamer: (source, groupID) => `${source}-${groupID}-retry-0` },
    ),
  )
  onEvent(): void {}
}

// A strategy written by the application, whose retry topic asks for a partition count no topic can have.
@KafkaHandler()
@Profile('custom-partitions')
class CustomPartitionsConsumer {
  @KafkaListener({ topics: 'custom' })
  @KafkaRetry({
    topics: (source: string, groupID: string) => [{ topic: `${source}-${groupID}-custom`, delay: 0, partitions: 1.5 }],
    dispatch: async delivery => {
      await delivery.invoke()
    },
  })
  onEvent(): void {}
}

// A strategy written by the application that names its dead-letter topic.
@KafkaHandler()
@Profile('own-dlt')
class OwnDeadLetterConsumer {
  @KafkaListener({ topics: 'own' })
  @KafkaRetry({
    topics: () => [],
    deadLetterTopic: (source: string, groupID: string) => `${source}-${groupID}.dead`,
    dispatch: async delivery => {
      await delivery.invoke()
    },
  })
  onEvent(): void {}
}

// A strategy written by the application that names no dead-letter topic.
@KafkaHandler()
@Profile('unnamed-dlt')
class UnnamedDeadLetterConsumer {
  @KafkaListener({ topics: 'unnamed' })
  @KafkaRetry({
    topics: () => [],
    deadLetterTopic: () => undefined,
    dispatch: async delivery => {
      await delivery.invoke()
    },
  })
  onEvent(): void {}
}

// Two listeners of one group on one topic: both derive the same retry and dead-letter topics.
@KafkaHandler()
@Profile('same-source')
class SameSourceConsumer {
  @KafkaListener({ topics: 'ss-src', groupID: 'ss-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onFirst(): void {}

  @KafkaListener({ topics: 'ss-src', groupID: 'ss-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onSecond(): void {}
}

function partitionsOf(broker: FakeBroker, topic: string): number | undefined {
  return broker.createdTopics.find(spec => spec.topic === topic)?.partitions
}

describe('retry topic provisioning', () => {
  it('auto-creates the retry + dead-letter topics and opens an isolated retry consumer', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b').groupID('g').topicProvisioning({ partitions: 3, replicas: 1 }).deadLetter(),
      ),
    )
    const built = app
    await built.run()

    const created = broker.createdTopics.map(spec => spec.topic)
    expect(created).toContain('prov-g-retry-0')
    expect(created).toContain('prov-g-retry-1')
    expect(created).toContain('prov-g.DLT')
    expect(partitionsOf(broker, 'prov-g-retry-0')).toBe(3)

    // One consumer for the main topic, one for each retry topic (isolation), in group `<group>.<retry topic>`.
    const retryStreams = broker.streams.filter(stream => stream.groupID.startsWith('g.prov-g-retry-'))
    expect(retryStreams.map(stream => stream.groupID)).toEqual(['g.prov-g-retry-0', 'g.prov-g-retry-1'])
    expect(retryStreams.map(stream => [...stream.topics])).toEqual([['prov-g-retry-0'], ['prov-g-retry-1']])

    await built.close()
  })

  it('inherits the source topic partition count when none is configured', async () => {
    const broker = new FakeBroker({ partitions: { prov: 6 } })
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').deadLetter()),
    )
    const built = app
    await built.run()

    // Retry tiers AND the DLT match the source's 6 partitions.
    expect(partitionsOf(broker, 'prov-g-retry-0')).toBe(6)
    expect(partitionsOf(broker, 'prov-g-retry-1')).toBe(6)
    expect(partitionsOf(broker, 'prov-g.DLT')).toBe(6)

    await built.close()
  })

  it('lets an instance-configured partition count override inheritance', async () => {
    const broker = new FakeBroker({ partitions: { prov: 6 } })
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b').groupID('g').topicProvisioning({ partitions: 2 }).deadLetter(),
      ),
    )
    const built = app
    await built.run()

    expect(partitionsOf(broker, 'prov-g-retry-0')).toBe(2)
    expect(partitionsOf(broker, 'prov-g.DLT')).toBe(2)

    await built.close()
  })

  it('lets a strategy-explicit partition count win over the source and config', async () => {
    const broker = new FakeBroker({ partitions: { provx: 6 } })
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').topicProvisioning({ partitions: 2 })),
    )
    const built = app
    await built.run()

    // Strategy pinned 4; neither the source (6) nor the instance config (2) applies to its retry topics.
    expect(partitionsOf(broker, 'provx-g-retry-0')).toBe(4)

    await built.close()
  })

  it('falls back to a single partition when the source is unknown and nothing is configured', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g')))
    const built = app
    await built.run()

    expect(partitionsOf(broker, 'prov-g-retry-0')).toBe(1)

    await built.close()
  })

  it('skips provisioning when autoCreate is false', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').topicProvisioning({ autoCreate: false })),
    )
    const built = app
    await built.run()

    expect(broker.createdTopics).toHaveLength(0)

    await built.close()
  })

  it('fails start-up when creating a retry topic fails, and starts no consumer', async () => {
    const failure = new Error('cannot create')
    const broker = new FakeBroker({ adminError: operation => (operation === 'createTopics' ? failure : undefined) })
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g')))

    const error = await app.run().catch((reason: unknown) => reason)

    expect(error).toBe(failure)
    expect(broker.consumes).toEqual([])
    await app.close()
  })

  it('reads no partition count when the instance sets partitions', async () => {
    const broker = new FakeBroker({
      adminError: operation => (operation === 'partitionCounts' ? new Error('must not be read') : undefined),
    })
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').topicProvisioning({ partitions: 2 })),
    )

    await app.run()

    expect(partitionsOf(broker, 'prov-g-retry-0')).toBe(2)
    await app.close()
  })

  it('reads the partition count of each inheriting source once', async () => {
    const asked: string[][] = []
    const broker = new FakeBroker({
      adminError: (operation, topics) => {
        if (operation === 'partitionCounts') {
          asked.push([...topics].sort())
        }
        return undefined
      },
    })
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').deadLetter()),
    )

    await app.run()

    // Both handlers keep a dead-letter topic without a count of its own, so both sources are read, once.
    expect(asked).toEqual([['prov', 'provx']])
    await app.close()
  })

  it('falls back to one partition when the admin client cannot read partition counts', async () => {
    const broker = new FakeBroker({ partitions: { prov: 6 } })
    const clients = broker.clients()
    const createAdmin = clients.createAdmin!
    const withoutCounts: KafkaClients = {
      ...clients,
      createAdmin: (config, instance) => {
        const { partitionCounts: _counts, ...admin } = createAdmin(config, instance)
        return admin
      },
    }
    const app = createApplication({}).install(KafkaWithClients(withoutCounts, k => k.brokers('b').groupID('g')))

    await app.run()

    expect(partitionsOf(broker, 'prov-g-retry-0')).toBe(1)
    await app.close()
  })

  it('creates the admin client with the name of its instance', async () => {
    const clients = new FakeBroker().clients()
    const createAdmin = clients.createAdmin!
    const recorded: string[] = []
    const recording: KafkaClients = {
      ...clients,
      createAdmin: (config, instance) => {
        recorded.push(instance)
        return createAdmin(config, instance)
      },
    }
    const app = createApplication({ profiles: ['prov-named'] })
      .install(KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b').groupID('g')))
      .install(KafkaWithClients(recording, 'orders', k => k.brokers('b').groupID('g')))

    await app.run()

    expect(recorded).toEqual(['orders'])
    await app.close()
  })

  it('starts without creating a topic when the clients have no admin client', async () => {
    const broker = new FakeBroker()
    const { createAdmin: _admin, ...withoutAdmin } = broker.clients()
    const app = createApplication({}).install(KafkaWithClients(withoutAdmin, k => k.brokers('b').groupID('g')))

    await app.run()

    expect(broker.createdTopics).toEqual([])
    expect(broker.consumes.map(call => call.groupID)).toContain('g.prov-g-retry-0')
    await app.close()
  })

  it.each<[string, (k: KafkaBuilder) => KafkaBuilder]>([
    ['without dead-lettering', k => k],
    ['when deadLetter names its own topic', k => k.deadLetter({ topic: () => 'elsewhere' })],
    ['under a recoverer of the application', k => k.recoverer(() => undefined)],
  ])('creates no dead-letter topic %s', async (_case, configure) => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => configure(k.brokers('b').groupID('g'))),
    )

    await app.run()

    // Only the retry topics of the two listeners: no dead-letter topic, under the default name or another.
    const created = broker.createdTopics.map(spec => spec.topic)
    expect(created.toSorted()).toEqual(['prov-g-retry-0', 'prov-g-retry-1', 'provx-g-retry-0'])
    await app.close()
  })

  it('creates the dead-letter topic a strategy of the application names under deadLetter', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['own-dlt'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').deadLetter()),
    )

    await app.run()

    const created = broker.createdTopics.map(spec => spec.topic)
    expect(created.filter(topic => topic.startsWith('own-'))).toEqual(['own-g.dead'])
    await app.close()
  })

  it('creates no topic for a strategy of the application that names a dead-letter topic without deadLetter', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['own-dlt'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g')),
    )

    await app.run()

    const created = broker.createdTopics.map(spec => spec.topic)
    expect(created.filter(topic => topic.startsWith('own-'))).toEqual([])
    await app.close()
  })

  it('creates no dead-letter topic under deadLetter when the strategy names none', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['unnamed-dlt'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').deadLetter()),
    )

    await app.run()

    const created = broker.createdTopics.map(spec => spec.topic)
    expect(created.filter(topic => topic.startsWith('unnamed-'))).toEqual([])
    await app.close()
  })

  it("creates a dead-letter topic named like a retry topic once, with the retry topic's partition count", async () => {
    const broker = new FakeBroker({ partitions: { dltr: 6 } })
    const app = createApplication({ profiles: ['dlt-is-retry'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').deadLetter()),
    )

    await app.run()

    expect(broker.createdTopics.filter(spec => spec.topic === 'dltr-g-retry-0')).toEqual([
      { topic: 'dltr-g-retry-0', partitions: 4, replicas: undefined },
    ])
    await app.close()
  })

  it("refuses a strategy's partition count no topic can have, before any topic is created", async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['custom-partitions'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g')),
    )

    const error = await app.run().catch((reason: unknown) => reason)

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
    expect(broker.createdTopics).toEqual([])
    await app.close()
  })

  it('leaves replicas to the broker by default', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g')))

    await app.run()

    expect(broker.createdTopics.length).toBeGreaterThan(0)
    expect(broker.createdTopics.every(spec => spec.replicas === undefined)).toBe(true)
    await app.close()
  })

  it('creates topics with the configured replicas', async () => {
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').topicProvisioning({ replicas: 3 })),
    )

    await app.run()

    expect(broker.createdTopics.length).toBeGreaterThan(0)
    expect(broker.createdTopics.every(spec => spec.replicas === 3)).toBe(true)
    await app.close()
  })

  it('closes the admin client and keeps the provisioning error when closing fails too', async () => {
    const failure = new Error('cannot create')
    let closes = 0
    const broker = new FakeBroker({
      adminError: operation => (operation === 'createTopics' ? failure : undefined),
      adminCloseError: () => {
        closes++
        return new Error('cannot close')
      },
    })
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g')))

    const error = await app.run().catch((reason: unknown) => reason)

    expect(error).toBe(failure)
    expect(closes).toBe(1)
    await app.close()
  })
})

describe('topic names', () => {
  async function bootFailing(profile: string, configure: KafkaConfigurer) {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: [profile] }).install(KafkaWithClients(broker.clients(), configure))
    const failure = await app.run().then(
      () => undefined,
      (error: unknown) => error as { code?: string; message: string },
    )
    await app.close()
    return failure
  }

  it('refuses a retry topic name Kafka rejects', async () => {
    const failure = await bootFailing('bad-group', k => k.brokers('b').groupID('g'))

    expect(failure?.code).toBe('ERR_KAFKA_INVALID_TOPIC_NAME')
    expect(failure?.message).toContain(
      'Cannot use Kafka topic "bad-group-orders-bad group-retry-0" for group "bad group"',
    )
  })

  it('refuses a built-in dead-letter topic name Kafka rejects', async () => {
    const failure = await bootFailing('bad-dlt', k => k.brokers('b').groupID('g').deadLetter())

    expect(failure?.code).toBe('ERR_KAFKA_INVALID_TOPIC_NAME')
    expect(failure?.message).toContain('Cannot use Kafka topic "bad-dlt-orders-bad group.DLT" for group "bad group"')
  })

  it('refuses two (source, group) pairs that map to one retry topic', async () => {
    const failure = await bootFailing('clash', k => k.brokers('b').groupID('g'))

    expect(failure?.code).toBe('ERR_KAFKA_INVALID_TOPIC_NAME')
    expect(failure?.message).toContain('Cannot use Kafka topic "a-b-c-retry-0"')
    expect(failure?.message).toContain('source "a-b" in group "c"')
    expect(failure?.message).toContain('source "a" in group "b-c"')
  })

  it('starts two groups that share one dead-letter topic', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['shared-dlt'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID('g')
          .deadLetter({ topic: () => 'all.DLT' }),
      ),
    )

    try {
      await app.run()

      expect(broker.consumes.filter(call => call.groupID.startsWith('sd-')).map(call => call.groupID)).toEqual([
        'sd-1',
        'sd-2',
      ])
    } finally {
      await app.close()
    }
  })

  it('starts two listeners of one group on one topic, which share their retry and dead-letter topics', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['same-source'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('g').deadLetter()),
    )

    try {
      await app.run()

      expect(broker.createdTopics.map(spec => spec.topic).filter(topic => topic.startsWith('ss-src'))).toEqual([
        'ss-src-ss-g-retry-0',
        'ss-src-ss-g.DLT',
      ])
      expect(broker.consumes.filter(c => c.groupID === 'ss-g.ss-src-ss-g-retry-0')).toHaveLength(2)
    } finally {
      await app.close()
    }
  })
})
