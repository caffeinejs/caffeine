import { randomUUID } from 'node:crypto'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import {
  IKafkaProducer,
  Kafka,
  type KafkaCompression,
  type KafkaContext,
  KafkaHandler,
  type KafkaHeaderMapper,
  KafkaListener,
  KafkaParams,
  KafkaRetry,
  retryTopics,
} from '@caffeinejs/kafka'
import { traceDelivery } from '@caffeinejs/kafka/otel'
import { Millisecond } from '@caffeinejs/std/duration'
import { context as otelContext, propagation } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { type ReadableSpan, TracerProvider } from '@opentelemetry/sdk-trace'
import { KafkaInstrumentation } from '@platformatic/kafka-opentelemetry'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

import {
  CODEC_BITS,
  createTopics,
  deleteTopics,
  KAFKA_BROKER,
  reachable,
  readRecords,
  recordBatches,
} from './internal/kafka/index.js'
import {
  type Order,
  springReachable,
  springReceived,
  springRequest,
  springSend,
  springSendAborted,
  springSendCompressed,
} from './internal/kafkaspring/index.js'
import { required } from './internal/strict.js'

// Unique per run. The Spring application reads every topic `toSpring` names, and the dead letters of those of `fromSpring`.
const RUN = randomUUID()
const GROUP = `caffeine-e2e-with-spring-${RUN}`
const toSpring = (name: string): string => `caffeine-e2e-to-spring-${name}-${RUN}`
const fromSpring = (name: string): string => `caffeine-e2e-from-spring-${name}-${RUN}`

const TO_HEADERS = toSpring('headers')
const TO_TOMBSTONE = toSpring('tombstone')
const TO_REFUSED = toSpring('refused')
const TO_TRACED = toSpring('traced')
const FROM_HEADERS = fromSpring('headers')
const FROM_TOMBSTONE = fromSpring('tombstone')
const FROM_REFUSED = fromSpring('refused')
const FROM_ABORTED = fromSpring('aborted')
const FROM_TRACED = fromSpring('traced')
// Both sides write it, and no listener reads it: the Spring application would keep every record.
const FROM_KEYS = fromSpring('keys')
const REQUESTS = fromSpring('requests')
const REPLIES = fromSpring('replies')
// Each side's own default name for its dead letters.
const SPRING_DEAD = `${TO_REFUSED}-dlt`
const CAFFEINE_DEAD = `${FROM_REFUSED}-${GROUP}.DLT`

const CODECS = Object.keys(CODEC_BITS) as KafkaCompression[]

type HeaderValue = string | number | object

// Spring names the Java class of each header it did not write as bytes in a header of its own.
const HEADER_TYPES = 'spring_json_header_types'

function javaType(value: HeaderValue): string {
  switch (typeof value) {
    case 'string':
      return 'java.lang.String'
    case 'number':
      return 'java.lang.Integer'
    default:
      return Array.isArray(value) ? 'java.util.ArrayList' : 'java.util.LinkedHashMap'
  }
}

const springHeaders: KafkaHeaderMapper<HeaderValue> = {
  read: headers => {
    const types = JSON.parse(headers.get(HEADER_TYPES)?.toString() ?? '{}') as Record<string, string>
    const mapped = new Map<string, HeaderValue | undefined>()
    for (const [name, bytes] of headers) {
      if (name === HEADER_TYPES) {
        continue
      }
      const type = types[name]
      if (bytes === undefined || type === undefined) {
        mapped.set(name, bytes)
      } else {
        const text = bytes.toString()
        mapped.set(name, type === 'java.lang.String' ? text : (JSON.parse(text) as HeaderValue))
      }
    }
    return mapped
  },
  write: headers => {
    const types: Record<string, string> = {}
    const written = new Map<string, string | Buffer | undefined>()
    for (const [name, value] of headers) {
      if (value === undefined || Buffer.isBuffer(value)) {
        written.set(name, value)
      } else {
        types[name] = javaType(value)
        written.set(name, typeof value === 'string' ? value : JSON.stringify(value))
      }
    }
    return written.set(HEADER_TYPES, JSON.stringify(types))
  },
}

const ORDER: Order = { id: 'o-1', note: 'Grüße ☕', quantity: 2 }
// The headers `springSend` sets, and those sent to Spring.
const HEADERS = {
  tenant: { id: 't1' },
  source: 'Café Zürich',
  priority: 3,
  tags: ['gift', 'express'],
  signature: Buffer.from([0xff, 0x00]),
}

type Seen = KafkaContext<unknown, HeaderValue>

/** What the listeners were given, by the topic each record was first read from. */
class Recorder {
  readonly #seen = new Map<string, Seen[]>()
  #waits: Array<() => boolean> = []

  record(ctx: Seen): void {
    this.#seen.set(ctx.sourceTopic, [...(this.#seen.get(ctx.sourceTopic) ?? []), ctx])
    this.#waits = this.#waits.filter(wait => !wait())
  }

  /** Resolves with what was read from `topic` once that is `count` records. */
  arrived(topic: string, count: number): Promise<Seen[]> {
    const { promise, resolve } = Promise.withResolvers<Seen[]>()
    const check = (): boolean => {
      const seen = this.#seen.get(topic) ?? []
      if (seen.length < count) {
        return false
      }
      resolve(seen)
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }
}

const recorder = new Recorder()

class ErrRejected extends Error {
  override readonly name = 'ErrRejected'
}

@KafkaHandler()
@Profile('kafka-spring')
class OrdersConsumer {
  @KafkaListener({ topics: [FROM_TOMBSTONE, FROM_ABORTED, SPRING_DEAD, ...CODECS.map(fromSpring)] })
  @KafkaParams(k => [k.context()])
  onOrder(ctx: Seen): void {
    recorder.record(ctx)
  }

  // Fails the first attempt, so the record is read again from the retry topic it was forwarded to.
  @KafkaListener({ topics: FROM_HEADERS })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }))
  @KafkaParams(k => [k.context()])
  onRetried(ctx: Seen): void {
    recorder.record(ctx)
    if (ctx.attempt === 1) {
      throw new Error('read the record again from the retry topic')
    }
  }

  @KafkaListener({ topics: FROM_REFUSED })
  onRefused(): void {
    throw new ErrRejected('never accepted')
  }

  // Answers as `ReplyingKafkaTemplate` expects: on the topic the request names, with its correlation id.
  @KafkaListener({ topics: REQUESTS })
  @KafkaParams(k => [k.context(), k.headerBytes('kafka_replyTopic'), k.headerBytes('kafka_correlationId')])
  async onRequest(ctx: KafkaContext<Order>, replyTopic: Buffer, correlationID: Buffer): Promise<void> {
    const reply = { ...ctx.value, quantity: ctx.value.quantity + 1 }
    await ctx.send(replyTopic.toString(), reply, { headers: { kafka_correlationId: correlationID } })
  }
}

@KafkaHandler()
@Profile('kafka-spring-traced')
class TracedConsumer {
  @KafkaListener({ topics: FROM_TRACED })
  @KafkaParams(k => [k.context()])
  onOrder(ctx: Seen): void {
    recorder.record(ctx)
  }
}

// The Spring application reads the compose broker, which a custom one is not.
const up =
  process.env.KAFKA_BROKER === undefined &&
  required('kafka', await reachable(KAFKA_BROKER)) &&
  required('spring kafka application', await springReachable())

describe.skipIf(!up)('kafka with a Spring application', { timeout: 60_000 }, () => {
  const newApp = (profile: string, group: string) =>
    createApplication({ profiles: [profile] }).install(
      Kafka(k => {
        k.brokers(KAFKA_BROKER).clientID('caffeine-e2e-spring').groupID(group).headerMapper(springHeaders).deadLetter()
        return profile === 'kafka-spring-traced' ? k.wrap(traceDelivery) : k
      }),
    )
  const app = newApp('kafka-spring', GROUP)
  const producer = (): IKafkaProducer<HeaderValue> => app.container.get(IKafkaProducer<HeaderValue>())

  beforeAll(async () => {
    await createTopics([FROM_KEYS], 6)
    await createTopics(
      [
        TO_HEADERS,
        TO_TOMBSTONE,
        TO_REFUSED,
        TO_TRACED,
        FROM_HEADERS,
        FROM_TOMBSTONE,
        FROM_REFUSED,
        FROM_ABORTED,
        FROM_TRACED,
        REQUESTS,
        REPLIES,
        SPRING_DEAD,
        CAFFEINE_DEAD,
        ...CODECS.flatMap(codec => [toSpring(codec), fromSpring(codec)]),
      ],
      1,
    )
    await app.run()
  })

  afterAll(async () => {
    try {
      await app.close()
    } finally {
      await deleteTopics(RUN)
    }
  })

  describe('records', () => {
    it('gives a Spring listener the key, the value and each header in its Java type', async () => {
      await producer().send(TO_HEADERS, ORDER, { key: 'o-1', headers: HEADERS })

      const [received] = await springReceived(TO_HEADERS, 1)
      expect(received?.key).toBe('o-1')
      expect(received?.value).toEqual(ORDER)
      expect(received?.headers).toEqual({
        tenant: { type: 'java.util.LinkedHashMap', value: { id: 't1' } },
        source: { type: 'java.lang.String', value: 'Café Zürich' },
        priority: { type: 'java.lang.Integer', value: 3 },
        tags: { type: 'java.util.ArrayList', value: ['gift', 'express'] },
        signature: { type: '[B', value: HEADERS.signature.toString('base64') },
      })
    })

    it('reads the key, the value and each header Spring wrote, also from a retry topic', async () => {
      await springSend(FROM_HEADERS, 'o-1', ORDER)

      const attempts = await recorder.arrived(FROM_HEADERS, 2)
      expect(attempts.map(({ attempt, topic }) => [attempt, topic])).toEqual([
        [1, FROM_HEADERS],
        [2, `${FROM_HEADERS}-${GROUP}-retry-0`],
      ])
      for (const record of attempts) {
        expect(record.key).toBe('o-1')
        expect(record.value).toEqual(ORDER)
        expect(Object.fromEntries(record.headers)).toMatchObject({
          ...HEADERS,
          // Written with no type of its own, so the mapper leaves the bytes.
          __TypeId__: Buffer.from('io.caffeinejs.kafkaspring.Order'),
        })
      }
    })

    it('exchanges tombstones, which a compacted topic deletes a key for', async context => {
      await producer().send(TO_TOMBSTONE, null, { key: 'o-1' })
      await springSend(FROM_TOMBSTONE, 'o-1')

      const [received] = await springReceived(TO_TOMBSTONE, 1)
      const [record] = await recorder.arrived(FROM_TOMBSTONE, 1)
      expect(received).toMatchObject({ key: 'o-1', value: null })
      expect(record?.key).toBe('o-1')
      expect(record?.value).toBeUndefined()

      // The JSON text `null` reads as null too, and deletes nothing: the record has no value at all.
      const [written] = await readRecords(TO_TOMBSTONE, 1, context)
      expect(written?.value).toBeUndefined()
    })

    it.for(CODECS)('exchanges records with %s compression', async codec => {
      // Larger than one block of the codecs that split a batch into blocks.
      const note = Array.from({ length: 6000 }, (_, line) => `line ${line}: ${ORDER.note}`).join('\n')
      const order = { ...ORDER, note }

      await producer().send(toSpring(codec), order, { compression: codec })
      await springSendCompressed(fromSpring(codec), codec, order)

      const [received] = await springReceived(toSpring(codec), 1)
      const [record] = await recorder.arrived(fromSpring(codec), 1)
      expect(received?.value).toEqual(order)
      expect(record?.value).toEqual(order)
      for (const topic of [toSpring(codec), fromSpring(codec)]) {
        const batches = await recordBatches(topic)
        expect(batches.map(batch => batch.attributes & 0x07)).toEqual([CODEC_BITS[codec]])
      }
    })

    it('puts a key on the partition Spring puts it on', async () => {
      const keys = [...Array.from({ length: 20 }, (_, index) => `order-${index}`), 'Grüße ☕', '21']

      const ours: number[] = []
      const theirs: number[] = []
      for (const key of keys) {
        const { offsets } = await producer().send(FROM_KEYS, ORDER, { key })
        ours.push(offsets![0]!.partition)
        theirs.push((await springSend(FROM_KEYS, key, ORDER)).partition)
      }

      expect(ours).toEqual(theirs)
      // The keys reach every partition: one partition for all of them would agree by accident.
      expect(new Set(ours).size).toBe(6)
    })

    it('does not read a record of a transaction Spring aborted', async () => {
      await springSendAborted(FROM_ABORTED, { ...ORDER, id: 'aborted' })
      await springSend(FROM_ABORTED, 'o-1', ORDER)

      const records = await recorder.arrived(FROM_ABORTED, 1)
      expect(records.map(record => record.value)).toEqual([ORDER])
      // The aborted record is before it in the log. The marker that aborts it can come after: Kafka writes it later.
      expect(records[0]?.offset).toBeGreaterThan(0n)
    })
  })

  describe('dead letters', () => {
    it('gives a Spring listener a dead letter with the headers Spring wrote', async () => {
      await springSend(FROM_REFUSED, 'o-1', ORDER)

      const [dead] = await springReceived(CAFFEINE_DEAD, 1)
      expect(dead?.key).toBe('o-1')
      expect(dead?.value).toEqual(ORDER)
      expect(dead?.headers).toMatchObject({
        tenant: { type: 'io.caffeinejs.kafkaspring.Tenant', value: { id: 't1' } },
        source: { type: 'java.lang.String', value: 'Café Zürich' },
        priority: { type: 'java.lang.Integer', value: 3 },
        tags: { type: 'java.util.ArrayList', value: ['gift', 'express'] },
        signature: { type: '[B', value: HEADERS.signature.toString('base64') },
        'x-exception-class': { type: '[B', value: Buffer.from('ErrRejected').toString('base64') },
        'x-original-topic': { type: '[B', value: Buffer.from(FROM_REFUSED).toString('base64') },
      })
    })

    it('reads a dead letter Spring wrote, with the headers of the record it refused', async () => {
      const refused = { ...ORDER, quantity: 0 }
      await producer().send(TO_REFUSED, refused, { key: 'o-1', headers: HEADERS })

      const [dead] = await recorder.arrived(SPRING_DEAD, 1)
      expect(dead?.key).toBe('o-1')
      expect(dead?.value).toEqual(refused)
      expect(Object.fromEntries(dead!.headers)).toMatchObject({
        ...HEADERS,
        // Spring writes the coordinates as Java numbers: an int and a long.
        'kafka_dlt-original-topic': Buffer.from(TO_REFUSED),
        'kafka_dlt-original-partition': Buffer.alloc(4),
        'kafka_dlt-original-offset': Buffer.alloc(8),
      })
    })
  })

  it('answers a request of a ReplyingKafkaTemplate', async () => {
    expect(await springRequest(REQUESTS, REPLIES, ORDER)).toEqual({ ...ORDER, quantity: 3 })
  })

  describe('traces', () => {
    // An application whose sends and deliveries are traced while the test runs. `ended` resolves with the span named so.
    async function startTraced({ onTestFinished }: TestContext) {
      const spans = new Map<string, PromiseWithResolvers<ReadableSpan>>()
      const span = (name: string): PromiseWithResolvers<ReadableSpan> => {
        const known = spans.get(name) ?? Promise.withResolvers<ReadableSpan>()
        spans.set(name, known)
        return known
      }
      propagation.setGlobalPropagator(new W3CTraceContextPropagator())
      otelContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
      const instrumentation = new KafkaInstrumentation()
      instrumentation.setTracerProvider(
        new TracerProvider({
          spanProcessors: [
            {
              onStart: () => undefined,
              onEnd: ended => span(ended.name).resolve(ended),
              forceFlush: async () => undefined,
              shutdown: async () => undefined,
            },
          ],
        }),
      )
      const traced = newApp('kafka-spring-traced', `${GROUP}-traced`)
      onTestFinished(async () => {
        await traced.close()
        instrumentation.disable()
        propagation.disable()
        otelContext.disable()
      })
      await traced.run()
      return { traced, ended: (name: string): Promise<ReadableSpan> => span(name).promise }
    }

    it('continues in Spring the trace of a send', async context => {
      const { traced, ended } = await startTraced(context)

      await traced.container.get(IKafkaProducer<HeaderValue>()).send(TO_TRACED, ORDER, { headers: HEADERS })

      const [received] = await springReceived(TO_TRACED, 1)
      expect(received?.traceID).toBe((await ended(`send to ${TO_TRACED}`)).spanContext().traceId)
    })

    it('continues the trace of a record Spring sent', async context => {
      const { ended } = await startTraced(context)

      const { traceID } = await springSend(FROM_TRACED, 'o-1', ORDER)

      expect((await ended(`process message from ${FROM_TRACED}`)).spanContext().traceId).toBe(traceID)
      // The mapper made these headers, since `source` is text, and was given the trace header too, which it leaves as bytes.
      const [record] = await recorder.arrived(FROM_TRACED, 1)
      expect(record!.headers.get('source')).toBe(HEADERS.source)
      expect(String(record!.headers.get('traceparent'))).toContain(traceID)
    })
  })
})
