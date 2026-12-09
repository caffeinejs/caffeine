import { randomUUID } from 'node:crypto'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import {
  type DeserializationErrorRecord,
  Kafka,
  type KafkaBuilder,
  type KafkaContext,
  KafkaHandler,
  KafkaListener,
  KafkaListenerContainer,
  type KafkaOutboundMessage,
  KafkaParams,
  KafkaRetry,
  KafkaTemplate,
  kafkaTemplate,
  retryTopics,
} from '@caffeinejs/kafka'
import {
  Admin,
  Consumer,
  jsonDeserializer,
  ListOffsetTimestamps,
  type Message,
  MessagesStreamModes,
  stringDeserializer,
} from '@platformatic/kafka'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

import {
  committedOffset,
  createTopics,
  deleteTopics,
  groupAssignment,
  KAFKA_BROKER,
  produceRaw,
  reachable,
  readRecords,
  restartBroker,
  upBroker,
} from './internal/kafka/index.js'
import { required } from './internal/strict.js'

// Unique per run, so a rerun never meets what a previous one left behind; every topic name carries it, for cleanup.
const RUN = randomUUID()
const SENT = `caffeine-e2e-sent-${RUN}`
const SOURCE = `caffeine-e2e-source-${RUN}`
const ROUNDTRIP = `caffeine-e2e-delivery-roundtrip-${RUN}`
const RESTART = `caffeine-e2e-delivery-restart-${RUN}`
const MIDBATCH = `caffeine-e2e-delivery-midbatch-${RUN}`
const START = `caffeine-e2e-delivery-start-${RUN}`
const DRAIN = `caffeine-e2e-delivery-drain-${RUN}`
const DESER = `caffeine-e2e-deser-${RUN}`
const PARTS = `caffeine-e2e-concurrency-parts-${RUN}`
const KEYS = `caffeine-e2e-concurrency-keys-${RUN}`
const SPLIT = `caffeine-e2e-concurrency-split-${RUN}`
const INPLACE = `caffeine-e2e-retry-inplace-${RUN}`
const TIERS = `caffeine-e2e-retry-tiers-${RUN}`
const BYTES = `caffeine-e2e-retry-bytes-${RUN}`
const FATAL = `caffeine-e2e-retry-fatal-${RUN}`
const RECOVER = `caffeine-e2e-resilience-recover-${RUN}`
const ISOLATION = `caffeine-e2e-isolation-${RUN}`

// Profiles keep each application to its own handlers: the suite app runs `SourceConsumer`, the delivery apps
// `DeliveryConsumer`, and the start-position app that must fail `StartFailConsumer` alone.
@KafkaHandler()
@Profile('kafka-suite')
class SourceConsumer {
  @KafkaListener({ topic: SOURCE })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 200 } }))
  onEvent(): void {}
}

interface Hold {
  readonly started: Promise<void>
  release(): void
}

/**
 * What each application's `DeliveryConsumer` handled, keyed by that handler instance: two applications of one group
 * are told apart by which instance handled a record, not by when it arrived.
 */
class Recorder {
  readonly #values = new Map<object, Map<string, Array<{ value: string; partition: number | undefined }>>>()
  #waits: Array<() => boolean> = []
  readonly #holds = new Map<string, { started: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> }>()

  async record(handler: object, topic: string, value: string, partition?: number): Promise<void> {
    let topics = this.#values.get(handler)
    if (topics === undefined) {
      topics = new Map()
      this.#values.set(handler, topics)
    }
    topics.set(topic, [...(topics.get(topic) ?? []), { value, partition }])
    this.#waits = this.#waits.filter(wait => !wait())

    const hold = this.#holds.get(value)
    if (hold !== undefined) {
      hold.started.resolve()
      await hold.held.promise
    }
  }

  values(handler: object, topic: string): string[] {
    return (this.#values.get(handler)?.get(topic) ?? []).map(entry => entry.value)
  }

  /** The partitions, ascending and without repeats, of the records `handler` handled on `topic` whose value is in `values`. */
  partitions(handler: object, topic: string, values: readonly string[]): number[] {
    const entries = this.#values.get(handler)?.get(topic) ?? []
    const found = entries.filter(entry => values.includes(entry.value)).map(entry => entry.partition!)
    return [...new Set(found)].sort((a, b) => a - b)
  }

  /** Resolves with what `handler` handled on `topic` once it holds `count` records. */
  received(handler: object, topic: string, count: number): Promise<string[]> {
    const { promise, resolve } = Promise.withResolvers<string[]>()
    const check = (): boolean => {
      const values = this.values(handler, topic)
      if (values.length < count) {
        return false
      }
      resolve(values)
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }

  /** Resolves with the distinct values the `handlers` handled on `topic` between them once there are `count`. */
  receivedDistinct(handlers: readonly object[], topic: string, count: number): Promise<Set<string>> {
    const { promise, resolve } = Promise.withResolvers<Set<string>>()
    const check = (): boolean => {
      const values = new Set(handlers.flatMap(handler => this.values(handler, topic)))
      if (values.size < count) {
        return false
      }
      resolve(values)
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }

  /** Holds the handler that receives `value` until `release()`; `started` resolves once it has it. */
  hold(value: string, { onTestFinished }: TestContext): Hold {
    const entry = { started: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() }
    this.#holds.set(value, entry)
    const release = (): void => {
      this.#holds.delete(value)
      entry.held.resolve()
    }
    // Released on a failure or a timeout too, so a held handler never blocks the close that follows.
    onTestFinished(release)
    return { started: entry.started.promise, release }
  }
}

const recorder = new Recorder()

@KafkaHandler()
@Profile('kafka-delivery')
class DeliveryConsumer {
  @KafkaListener({ topics: [ROUNDTRIP, RESTART, MIDBATCH, START, DRAIN] })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string)
  }
}

@KafkaHandler()
@Profile('kafka-start-fail')
class StartFailConsumer {
  @KafkaListener({ topic: START })
  onRecord(): void {}
}

// Counts what its listener ran for: a record the deserializer rejects must never reach it.
let deserListenerRuns = 0

@KafkaHandler()
@Profile('kafka-deser')
class DeserConsumer {
  @KafkaListener({ topic: DESER })
  onRecord(): void {
    deserListenerRuns++
  }
}

@KafkaHandler()
@Profile('kafka-parts')
class PartsConsumer {
  @KafkaListener({ topic: PARTS })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-keys')
class KeysConsumer {
  @KafkaListener({ topic: KEYS })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-split')
class SplitConsumer {
  @KafkaListener({ topic: SPLIT })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

// Fails its first two attempts of every record, retrying in place.
@KafkaHandler()
@Profile('kafka-inplace')
class InPlaceConsumer {
  @KafkaListener({ topic: INPLACE })
  @KafkaRetry({ attempts: 3, backoff: { type: 'fixed', delay: 100 } })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.sourceTopic, `${ctx.value}#${ctx.attempt}`, ctx.partition)
    if (ctx.attempt < 3) {
      throw new Error('not yet')
    }
  }
}

// `slow` fails its first two attempts, `fast` its first; each handled attempt is recorded as `<value>#<attempt>`.
@KafkaHandler()
@Profile('kafka-tiers')
class TiersConsumer {
  @KafkaListener({ topic: TIERS })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.sourceTopic, `${ctx.value}#${ctx.attempt}`, ctx.partition)
    if (ctx.attempt < (ctx.value === 'slow' ? 3 : 2)) {
      throw new Error('not yet')
    }
  }
}

class ErrBoom extends Error {
  override readonly name = 'ErrBoom'
}

class ErrFatal extends Error {
  override readonly name = 'ErrFatal'
}

// The record `{ "v" :  "bad" }` always fails; every other record is handled.
@KafkaHandler()
@Profile('kafka-bytes')
class BytesConsumer {
  @KafkaListener({ topic: BYTES })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    const bad = (ctx.value as { v?: string }).v === 'bad'
    await recorder.record(this, ctx.sourceTopic, bad ? 'bad' : (ctx.value as string), ctx.partition)
    if (bad) {
      throw new ErrBoom('bad record')
    }
  }
}

@KafkaHandler()
@Profile('kafka-fatal')
class FatalConsumer {
  @KafkaListener({ topic: FATAL })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.sourceTopic, ctx.value as string, ctx.partition)
    throw new ErrFatal('never retried')
  }
}

@KafkaHandler()
@Profile('kafka-recover')
class RecoverConsumer {
  @KafkaListener({ topic: RECOVER })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

// Two named instances on one topic, each in its own group; only the audit one dead-letters what it fails on. Each
// records the key with the value, and the audit producer writes its keys with a prefix, so a send through the wrong
// instance's producer shows.
@KafkaHandler({ instance: 'orders' })
@Profile('kafka-isolation')
class OrdersConsumer {
  @KafkaListener({ topic: ISOLATION })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, `${ctx.key}/${ctx.value as string}`)
  }
}

@KafkaHandler({ instance: 'audit' })
@Profile('kafka-isolation')
class AuditConsumer {
  @KafkaListener({ topic: ISOLATION })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.topic, `${ctx.key}/${ctx.value as string}`)
    if (ctx.value === 'poison') {
      throw new Error('poison')
    }
  }
}

const up = required('kafka', await reachable(KAFKA_BROKER))

describe.skipIf(!up)('kafka', () => {
  const app = createApplication({ profiles: ['kafka-suite'] }).install(
    Kafka(k => k.brokers(KAFKA_BROKER).clientId('caffeine-e2e').groupId(`caffeine-e2e-${RUN}`)),
  )

  beforeAll(async () => {
    await createTopics([SENT], 1)
    await createTopics([SOURCE], 3)
    await createTopics([ROUNDTRIP, RESTART, MIDBATCH, START, DRAIN, DESER], 1)
    await createTopics([PARTS], 2)
    await createTopics([SPLIT], 4)
    await createTopics([KEYS, INPLACE, TIERS, BYTES, FATAL, RECOVER, ISOLATION], 1)
    await app.run()
  })

  afterAll(async () => {
    try {
      await app.close()
    } finally {
      await deleteTopics(RUN)
    }
  })

  const send = (topic: string, ...values: string[]): Promise<void> =>
    app.container.get<KafkaTemplate>(KafkaTemplate).sendBatch(values.map(value => ({ topic, value })))

  const sendMessages = (messages: KafkaOutboundMessage[]): Promise<void> =>
    app.container.get<KafkaTemplate>(KafkaTemplate).sendBatch(messages)

  // A delivery application in its own group, closed when the test finishes.
  async function startDelivery(
    { onTestFinished }: TestContext,
    group: string,
    configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
    profile = 'kafka-delivery',
  ) {
    const delivery = createApplication({ profiles: [profile] }).install(
      Kafka(k => configure(k.brokers(KAFKA_BROKER).clientId('caffeine-e2e').groupId(group))),
    )
    onTestFinished(() => delivery.close())
    await delivery.run()
    return {
      app: delivery,
      handler: profile === 'kafka-delivery' ? delivery.container.get(DeliveryConsumer) : undefined,
      engine: delivery.container.get(KafkaListenerContainer),
    }
  }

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
      const { topics } = await admin.metadata({
        topics: [`${SOURCE}-caffeine-e2e-${RUN}-retry-0`, `${SOURCE}-caffeine-e2e-${RUN}-retry-1`],
      })

      expect(topics.get(`${SOURCE}-caffeine-e2e-${RUN}-retry-0`)?.partitionsCount).toBe(3)
      expect(topics.get(`${SOURCE}-caffeine-e2e-${RUN}-retry-1`)?.partitionsCount).toBe(3)
    } finally {
      await admin.close()
    }
  })

  describe('delivery', () => {
    it('hands a listener what was produced', async context => {
      const { handler } = await startDelivery(context, `caffeine-e2e-roundtrip-${RUN}`)

      await send(ROUNDTRIP, 'r1', 'r2', 'r3')

      expect(await recorder.received(handler!, ROUNDTRIP, 3)).toEqual(['r1', 'r2', 'r3'])
    })

    it('resumes from the committed offset after a restart', async context => {
      const group = `caffeine-e2e-restart-${RUN}`
      const first = await startDelivery(context, group)
      await send(RESTART, 'b1', 'b2')
      await recorder.received(first.handler!, RESTART, 2)
      await first.app.close()

      expect(await committedOffset(group, RESTART)).toBe(2n)

      await send(RESTART, 'b3', 'b4')
      const second = await startDelivery(context, group)

      expect(await recorder.received(second.handler!, RESTART, 2)).toEqual(['b3', 'b4'])
      expect(recorder.values(first.handler!, RESTART)).toEqual(['b1', 'b2'])
    })

    it('loses nothing when a consumer stops in the middle of a batch', async context => {
      const group = `caffeine-e2e-midbatch-${RUN}`
      const first = await startDelivery(context, group)
      const hold = recorder.hold('c2', context)

      await send(MIDBATCH, 'c1', 'c2', 'c3', 'c4')
      await hold.started
      const stopping = first.engine.stop()
      hold.release()
      await stopping

      expect(recorder.values(first.handler!, MIDBATCH)).toEqual(['c1', 'c2'])
      expect(await committedOffset(group, MIDBATCH)).toBe(2n)

      const second = await startDelivery(context, group)
      expect(await recorder.received(second.handler!, MIDBATCH, 2)).toEqual(['c3', 'c4'])
    })

    it("honours a new group's configured start position", async context => {
      await send(START, 'f1', 'f2')

      const earliest = await startDelivery(context, `caffeine-e2e-start-${RUN}`)
      expect(await recorder.received(earliest.handler!, START, 2)).toEqual(['f1', 'f2'])

      const failGroup = `caffeine-e2e-start-fail-${RUN}`
      const failing = await startDelivery(context, failGroup, k => k.fallbackMode('fail'), 'kafka-start-fail')
      // The error recurs on every backoff, so waiting for the next one cannot miss it.
      const { promise: failed, resolve } = Promise.withResolvers<unknown>()
      failing.engine.on('error', payload => resolve(payload.error))

      expect(((await failed) as Error).message).toBe(
        `Topic ${START} has no committed offset on partition 0 for group ${failGroup}.`,
      )
      expect(failing.engine.status()).toBe('failed')
    })

    it('drains an in-flight record when the application closes, and commits it', async context => {
      const group = `caffeine-e2e-drain-${RUN}`
      const { app: delivery, handler, engine } = await startDelivery(context, group)
      const hold = recorder.hold('d1', context)

      await send(DRAIN, 'd1')
      await hold.started
      // Held in the handler: nothing is committed yet, so the commit below is the drain's.
      expect(await committedOffset(group, DRAIN)).toBe(-1n)

      // Released only once the application's shutdown has reached the engine, so the drain is what lets it finish.
      const reached = Promise.withResolvers<void>()
      const stop = engine.stop.bind(engine)
      engine.stop = () => {
        const stopping = stop()
        reached.resolve()
        return stopping
      }
      const closing = delivery.close()
      await reached.promise
      hold.release()
      await closing

      expect(recorder.values(handler!, DRAIN)).toEqual(['d1'])
      expect(await committedOffset(group, DRAIN)).toBe(1n)
    })
  })

  describe('concurrency', () => {
    it('runs records of different partitions at once', async context => {
      await startDelivery(context, `caffeine-e2e-parts-${RUN}`, k => k, 'kafka-parts')
      const p0 = recorder.hold('p0', context)
      const p1 = recorder.hold('p1', context)

      await sendMessages([
        { topic: PARTS, value: 'p0', partition: 0 },
        { topic: PARTS, value: 'p1', partition: 1 },
      ])
      await Promise.all([p0.started, p1.started])

      p0.release()
      p1.release()
    })

    it('keeps one key in order at concurrency 4', async context => {
      const { app: keyed } = await startDelivery(
        context,
        `caffeine-e2e-keys-${RUN}`,
        k => k.concurrency(4),
        'kafka-keys',
      )
      const held = recorder.hold('k1-0', context)
      const handler = keyed.container.get(KeysConsumer)
      const byKey = (key: string): string[] => recorder.values(handler, KEYS).filter(value => value.startsWith(key))

      await sendMessages([
        { topic: KEYS, key: 'k1', value: 'k1-0' },
        { topic: KEYS, key: 'k2', value: 'k2-0' },
        { topic: KEYS, key: 'k1', value: 'k1-1' },
        { topic: KEYS, key: 'k2', value: 'k2-1' },
      ])
      await recorder.received(handler, KEYS, 3)

      expect(byKey('k2')).toEqual(['k2-0', 'k2-1'])
      expect(byKey('k1')).toEqual(['k1-0'])

      held.release()
      await recorder.received(handler, KEYS, 4)

      expect(byKey('k1')).toEqual(['k1-0', 'k1-1'])
    })

    it('splits partitions with a second instance and loses nothing', { timeout: 90_000 }, async context => {
      const group = `caffeine-e2e-split-${RUN}`
      const batch = (prefix: string): KafkaOutboundMessage[] =>
        [0, 1, 2, 3].flatMap(partition =>
          [0, 1].map(index => ({ topic: SPLIT, value: `${prefix}${partition}-${index}`, partition })),
        )
      const first = await startDelivery(context, group, k => k, 'kafka-split')
      const firstHandler = first.app.container.get(SplitConsumer)

      await sendMessages(batch('a'))
      await recorder.received(firstHandler, SPLIT, 8)

      // One promise per join: a join between two checks resolves the promise the next check already holds.
      let joined = Promise.withResolvers<void>()
      first.engine.on('join', () => {
        const { resolve } = joined
        joined = Promise.withResolvers<void>()
        resolve()
      })
      const second = await startDelivery(context, group, k => k, 'kafka-split')
      const secondHandler = second.app.container.get(SplitConsumer)

      const deadline = AbortSignal.timeout(60_000)
      for (;;) {
        const event = joined.promise
        const owned = await groupAssignment(group)
        const partitions = [...owned.values()].flat().sort((a, b) => a - b)
        if (owned.size === 2 && [...owned.values()].every(own => own.length > 0) && partitions.join() === '0,1,2,3') {
          break
        }
        // Fails the test past the deadline; each wait removes its own listener when the join comes first.
        deadline.throwIfAborted()
        const expired = Promise.withResolvers<void>()
        const onExpired = (): void => expired.resolve()
        deadline.addEventListener('abort', onExpired, { once: true })
        try {
          await Promise.race([event, expired.promise])
        } finally {
          deadline.removeEventListener('abort', onExpired)
        }
      }

      const later = batch('b')
      await sendMessages(later)
      const everything = [...batch('a'), ...later].map(message => message.value as string)
      const handled = await recorder.receivedDistinct([firstHandler, secondHandler], SPLIT, 16)
      const secondValues = later.map(message => message.value as string)
      const byFirst = recorder.partitions(firstHandler, SPLIT, secondValues)
      const bySecond = recorder.partitions(secondHandler, SPLIT, secondValues)

      expect([...handled].sort()).toEqual([...everything].sort())
      expect(byFirst).not.toEqual([])
      expect(bySecond).not.toEqual([])
      expect(byFirst.filter(partition => bySecond.includes(partition))).toEqual([])
    })
  })

  describe('retry', () => {
    it('retries in place and commits only after the last attempt', async context => {
      const group = `caffeine-e2e-inplace-${RUN}`
      const { app: retrying } = await startDelivery(context, group, k => k, 'kafka-inplace')
      const handler = retrying.container.get(InPlaceConsumer)
      const last = recorder.hold('x#3', context)

      await send(INPLACE, 'x')
      await last.started
      // The last attempt is held after two failed ones: nothing may be committed before it succeeds.
      expect(await committedOffset(group, INPLACE)).toBe(-1n)
      last.release()
      expect(await recorder.received(handler, INPLACE, 3)).toEqual(['x#1', 'x#2', 'x#3'])
      await retrying.close()

      expect(recorder.values(handler, INPLACE)).toEqual(['x#1', 'x#2', 'x#3'])
      expect(await committedOffset(group, INPLACE)).toBe(1n)

      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        expect((await admin.listTopics()).filter(topic => topic.includes(`-${group}-retry-`))).toEqual([])
      } finally {
        await admin.close()
      }
    })

    it('does not hold a short retry tier behind a long one', async context => {
      const group = `caffeine-e2e-tiers-${RUN}`
      const { app: tiered } = await startDelivery(
        context,
        group,
        k => k.retryTopics({ attempts: 3, backoff: { type: 'exponential', delay: 100, multiplier: 36000 } }),
        'kafka-tiers',
      )
      const handler = tiered.container.get(TiersConsumer)

      await send(TIERS, 'slow')
      // Its second attempt failed, so `slow` waits in the one-hour tier.
      await readRecords(`${TIERS}-${group}-retry-1`, 1, context)
      await send(TIERS, 'fast')

      expect(await recorder.received(handler, TIERS, 4)).toEqual(['slow#1', 'slow#2', 'fast#1', 'fast#2'])
    })

    it('dead-letters the original bytes with the source coordinates', async context => {
      const group = `caffeine-e2e-bytes-${RUN}`
      const bytes = Buffer.from('{ "v" :  "bad" }')
      await startDelivery(
        context,
        group,
        k => k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 } }).deadLetter(),
        'kafka-bytes',
      )

      await send(BYTES, 'ok', 'ok', 'ok')
      await produceRaw(BYTES, [bytes])
      const [record] = await readRecords(`${BYTES}-${group}.DLT`, 1, context)

      expect(Buffer.compare(record!.value, bytes)).toBe(0)
      expect(Object.fromEntries(record!.headers)).toMatchObject({
        'x-exception-class': 'ErrBoom',
        'x-original-topic': BYTES,
        'x-original-partition': '0',
        'x-original-offset': '3',
        'x-attempts': '2',
      })
    })

    it('sends a not-retryable error straight to the dead-letter topic', async context => {
      const group = `caffeine-e2e-fatal-${RUN}`
      await startDelivery(
        context,
        group,
        k =>
          k
            .retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 } })
            .deadLetter()
            .notRetryable(ErrFatal),
        'kafka-fatal',
      )

      await send(FATAL, 'fatal')
      const [record] = await readRecords(`${FATAL}-${group}.DLT`, 1, context)

      expect(record!.headers.get('x-attempts')).toBe('1')

      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        const [listed] = await admin.listOffsets({
          topics: [
            {
              name: `${FATAL}-${group}-retry-0`,
              partitions: [{ partitionIndex: 0, timestamp: ListOffsetTimestamps.LATEST }],
            },
          ],
        })
        expect(listed?.partitions[0]?.offset).toBe(0n)
      } finally {
        await admin.close()
      }
    })
  })

  describe('deserialization', () => {
    it('routes a bad payload to onDeserializationError', async context => {
      const group = `caffeine-e2e-deser-${RUN}`
      const bytes = Buffer.from('{not json')
      const failed = Promise.withResolvers<{ error: unknown; record: DeserializationErrorRecord }>()
      const { app: delivery } = await startDelivery(
        context,
        group,
        k => k.onDeserializationError((error, record) => failed.resolve({ error, record })),
        'kafka-deser',
      )

      await produceRaw(DESER, [bytes])
      const { record } = await failed.promise
      await delivery.close()

      expect(Buffer.compare(record.rawValue!, bytes)).toBe(0)
      expect(deserListenerRuns).toBe(0)
      expect(await committedOffset(group, DESER)).toBe(1n)
    })
  })

  describe('named instances', () => {
    it('keeps two named instances isolated', async context => {
      const a = `caffeine-e2e-isolation-a-${RUN}`
      const b = `caffeine-e2e-isolation-b-${RUN}`
      // `retryTopics({ attempts: 1 })` has no retry tier and names the group's dead-letter topic, so the engine creates
      // it at start: the client never auto-creates the topic a send names.
      const isolated = createApplication({ profiles: ['kafka-isolation'] })
        .install(Kafka('orders', k => k.brokers(KAFKA_BROKER).clientId('caffeine-e2e').groupId(a)))
        .install(
          Kafka('audit', k =>
            k
              .brokers(KAFKA_BROKER)
              .clientId('caffeine-e2e')
              .groupId(b)
              .serializers({ key: key => (key === undefined ? undefined : Buffer.from(`audit:${key}`)) })
              .retryTopics({ attempts: 1 })
              .deadLetter(),
          ),
        )
      context.onTestFinished(() => isolated.close())
      await isolated.run()

      const orders = isolated.container.get(OrdersConsumer)
      const audit = isolated.container.get(AuditConsumer)
      const ordersTemplate = isolated.container.get(kafkaTemplate('orders'))
      const auditTemplate = isolated.container.get(kafkaTemplate('audit'))
      expect(ordersTemplate).not.toBe(auditTemplate)

      await ordersTemplate.send(ISOLATION, 'ok', { key: 'k' })
      await auditTemplate.send(ISOLATION, 'poison', { key: 'k' })

      expect(await recorder.received(orders, ISOLATION, 2)).toEqual(['k/ok', 'audit:k/poison'])
      expect(await recorder.received(audit, ISOLATION, 2)).toEqual(['k/ok', 'audit:k/poison'])

      const [dead] = await readRecords(`${ISOLATION}-${b}.DLT`, 1, context)
      expect(Buffer.compare(dead!.value, Buffer.from(JSON.stringify('poison')))).toBe(0)

      await isolated.close()

      expect(await committedOffset(a, ISOLATION)).toBe(2n)
      expect(await committedOffset(b, ISOLATION)).toBe(2n)

      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        expect(await admin.listTopics()).not.toContain(`${ISOLATION}-${a}.DLT`)
      } finally {
        await admin.close()
      }
    })
  })

  describe('resilience', { timeout: 120_000 }, () => {
    // It restarts the compose broker, which a custom KAFKA_BROKER may not be.
    it.skipIf(process.env.KAFKA_BROKER !== undefined)(
      'recovers after a broker restart and loses nothing',
      async context => {
        const group = `caffeine-e2e-recover-${RUN}`
        const { app: recovering } = await startDelivery(context, group, k => k, 'kafka-recover')
        const handler = recovering.container.get(RecoverConsumer)
        // Registered after the application's close, so it runs before it: the close needs the broker. The teardown
        // outlives the test's signal, so it has its own deadline.
        context.onTestFinished(() => upBroker(AbortSignal.timeout(60_000)))

        // The handler holds r3, so r4 and r5 are still pending behind it when the broker restarts.
        const hold = recorder.hold('r3', context)
        await send(RECOVER, 'r1', 'r2', 'r3', 'r4', 'r5')
        await hold.started
        await restartBroker(context.signal)
        hold.release()
        await send(RECOVER, 'r6', 'r7', 'r8', 'r9', 'r10')

        const handled = await recorder.receivedDistinct([handler], RECOVER, 10)
        await recovering.close()

        expect([...handled].sort()).toEqual(['r1', 'r10', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'])
        expect(await committedOffset(group, RECOVER)).toBe(10n)
      },
    )
  })
})
