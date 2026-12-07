import { randomUUID } from 'node:crypto'

import { createApplication } from '@caffeinejs/application'
import { Kafka, KafkaHandler, KafkaListener, KafkaRetry, KafkaTemplate, retryTopics } from '@caffeinejs/kafka'
import {
  Admin,
  Consumer,
  jsonDeserializer,
  type Message,
  MessagesStreamModes,
  stringDeserializer,
} from '@platformatic/kafka'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createTopics, deleteTopics, KAFKA_BROKER, reachable } from './internal/kafka/index.js'
import { required } from './internal/strict.js'

// Unique per run, so a rerun never meets what a previous one left behind; every topic name carries it, for cleanup.
const RUN = randomUUID()
const SENT = `caffeine-e2e-sent-${RUN}`
const SOURCE = `caffeine-e2e-source-${RUN}`

@KafkaHandler()
class SourceConsumer {
  @KafkaListener({ topic: SOURCE })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 200 } }))
  onEvent(): void {}
}

const up = required('kafka', await reachable(KAFKA_BROKER))

describe.skipIf(!up)('kafka', () => {
  const app = createApplication({}).install(
    Kafka(k => k.brokers(KAFKA_BROKER).clientId('caffeine-e2e').groupId(`caffeine-e2e-${RUN}`)),
  )

  beforeAll(async () => {
    await createTopics([SENT], 1)
    await createTopics([SOURCE], 3)
    await app.run()
  })

  afterAll(async () => {
    try {
      await app.close()
    } finally {
      await deleteTopics(RUN)
    }
  })

  it('writes what KafkaTemplate sends with its key, value and headers', async ({ onTestFinished, signal }) => {
    await app.container
      .get<KafkaTemplate>(KafkaTemplate)
      .send(SENT, { order: 42 }, { key: 'k1', headers: { 'x-trace': 't1' } })
    // A send that outlives the timeout must not open a consumer the next test would inherit.
    signal.throwIfAborted()

    const consumer = new Consumer({
      clientId: 'caffeine-e2e-read',
      groupId: `caffeine-e2e-read-${RUN}`,
      bootstrapBrokers: [KAFKA_BROKER],
      deserializers: {
        key: stringDeserializer,
        value: jsonDeserializer,
        headerKey: stringDeserializer,
        headerValue: stringDeserializer,
      },
    })

    // Runs on a timeout too, which never unwinds a read still waiting for its first record.
    onTestFinished(() => consumer.close(true))

    let received: Message<string | undefined, unknown, string | undefined, string | undefined> | undefined
    const stream = await consumer.consume({ topics: [SENT], mode: MessagesStreamModes.EARLIEST, autocommit: false })
    for await (const message of stream) {
      received = message
      break
    }

    expect(received?.key).toBe('k1')
    expect(received?.value).toEqual({ order: 42 })
    expect(received?.headers.get('x-trace')).toBe('t1')
    expect(received?.partition).toBe(0)
  })

  it("creates retry topics with the source topic's partition count at startup", async () => {
    const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })

    try {
      const { topics } = await admin.metadata({ topics: [`${SOURCE}-retry-0`, `${SOURCE}-retry-1`] })

      expect(topics.get(`${SOURCE}-retry-0`)?.partitionsCount).toBe(3)
      expect(topics.get(`${SOURCE}-retry-1`)?.partitionsCount).toBe(3)
    } finally {
      await admin.close()
    }
  })
})
