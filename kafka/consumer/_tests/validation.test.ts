import { createApplication } from '@caffeinejs/application'
import { $t, type AnySchema } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { KafkaDeadLetter } from '../../decorators/kafka_dead_letter.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { ErrKafkaDeserialization, ErrKafkaInvalidValue } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import type { KafkaFailure } from '../../observability/observability.js'
import type { RecoverContext } from '../../retry/error_handling.js'
import type { KafkaContext } from '../context.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

type StandardSchema = Extract<AnySchema, { readonly '~standard': unknown }>

const standard = (validate: StandardSchema['~standard']['validate']): StandardSchema => ({
  '~standard': { version: 1, vendor: 'test', validate },
})

// What the listeners of this file received, in order. A record is committed once its listener returned.
let received: unknown[] = []
// Makes `v-typed` throw on its first attempt.
let failFirst = false
// How many values the `v-standard` schema checked.
let standardChecks = 0
// How many values the `v-counted` schema checked.
let countedChecks = 0
// How many values the `v-tombstones` schema checked.
let tombstoneChecks = 0
// What the `v-throws` and `v-rejects` schemas fail with.
const schemaDown = new ErrBoom('schema down')

function record(entry: unknown): void {
  received.push(entry)
}

beforeEach(() => {
  received = []
  failFirst = false
  standardChecks = 0
  countedChecks = 0
  tombstoneChecks = 0
})

@KafkaHandler()
@Profile('v-typed')
class TypedConsumer {
  @KafkaListener({
    topics: 'v-typed',
    groupID: 'v-typed-g',
    schema: { value: $t.Object({ qty: $t.Integer(), note: $t.String({ default: 'none' }) }) },
  })
  @KafkaParams(k => [k.value(), k.context()])
  onOrder(value: unknown, ctx: KafkaContext): void {
    if (failFirst && ctx.attempt === 1) {
      throw new ErrBoom('first attempt')
    }
    record(value)
  }
}

@KafkaHandler()
@Profile('v-picks')
class PicksConsumer {
  @KafkaListener({
    topics: 'v-picks',
    groupID: 'v-picks-g',
    schema: { value: standard(v => ({ value: { wrapped: v } })) },
    deserializers: { value: String as never },
  })
  @KafkaParams(k => [k.message(), k.value(), k.pick(m => m.value), k.context()])
  onOrder(message: KafkaMessage, value: unknown, picked: unknown, ctx: KafkaContext): void {
    record([message.value, value, picked, ctx.message.value])
  }
}

@KafkaHandler()
@Profile('v-standard')
class StandardConsumer {
  @KafkaListener({
    topics: 'v-standard',
    groupID: 'v-standard-g',
    schema: {
      value: standard(v => {
        standardChecks++
        return v === 'bad'
          ? { issues: [{ message: 'no', path: ['qty'] }] }
          : { value: { upper: String(v).toUpperCase() } }
      }),
    },
    deserializers: { value: String as never },
  })
  onOrder(message: KafkaMessage): void {
    record(message.value)
  }
}

@KafkaHandler()
@Profile('v-counted')
class CountedConsumer {
  @KafkaListener({
    topics: 'v-counted',
    groupID: 'v-counted-g',
    schema: {
      value: standard(v => {
        countedChecks++
        return { value: v }
      }),
    },
  })
  onOrder(message: KafkaMessage): void {
    record(message.value)
  }
}

@KafkaHandler()
@Profile('v-tombstones')
class TombstonesConsumer {
  @KafkaListener({
    topics: 'v-tombstones',
    groupID: 'v-tombstones-g',
    schema: {
      // Refuses every value it is handed.
      value: standard(() => {
        tombstoneChecks++
        return { issues: [{ message: 'no' }] }
      }),
      tombstones: true,
    },
  })
  onOrder(message: KafkaMessage): void {
    record(message.value)
  }
}

@KafkaHandler()
@Profile('v-async')
class AsyncConsumer {
  @KafkaListener({
    topics: 'v-async',
    groupID: 'v-async-g',
    schema: { value: standard(v => Promise.resolve({ value: Number(v) })) },
    deserializers: { value: String as never },
  })
  onOrder(message: KafkaMessage): void {
    record(message.value)
  }
}

@KafkaHandler()
@Profile('v-throws')
class ThrowsConsumer {
  @KafkaListener({
    topics: 'v-throws',
    groupID: 'v-throws-g',
    schema: {
      value: standard(() => {
        throw schemaDown
      }),
    },
  })
  onOrder(message: KafkaMessage): void {
    record(message.value)
  }
}

@KafkaHandler()
@Profile('v-rejects')
class RejectsConsumer {
  @KafkaListener({
    topics: 'v-rejects',
    groupID: 'v-rejects-g',
    schema: { value: standard(() => Promise.reject(schemaDown)) },
  })
  onOrder(message: KafkaMessage): void {
    record(message.value)
  }
}

@KafkaHandler()
@Profile('v-shared')
class SharedConsumer {
  @KafkaListener({
    topics: 'v-shared',
    groupID: 'v-shared-g',
    schema: {
      value: standard(v =>
        (v as { n: number }).n === 0 ? { issues: [{ message: 'zero' }] } : { value: { n: (v as { n: number }).n + 1 } },
      ),
    },
  })
  @KafkaDeadLetter({ topic: () => 'v-shared-a.DLT' })
  onA(message: KafkaMessage): void {
    record(['a', message.value])
  }

  @KafkaListener({ topics: 'v-shared', groupID: 'v-shared-b-g' })
  onB(message: KafkaMessage): void {
    record(['b', message.value])
  }
}

let apps: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close()
  }
})

async function boot(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  logger?: RecordingLogger,
): Promise<FakeBroker> {
  const broker = new FakeBroker({ applyDeserializers: true })
  const app = createApplication({ profiles: [profile], logger }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  apps.push(app)
  await app.run()
  return broker
}

const committedCount = (broker: FakeBroker, topic: string): number =>
  broker.committed.filter(m => m.topic === topic).length

describe('a listener schema', () => {
  it('converts and fills a value with its $t schema', async () => {
    const broker = await boot('v-typed')

    broker.produce({ topic: 'v-typed', value: Buffer.from(JSON.stringify({ qty: '3' })) })

    await broker.committedOn('v-typed', 1)
    expect(received).toStrictEqual([{ qty: 3, note: 'none' }])
  })

  it('never hands its schema a value holding a __proto__ key: the default JSON deserializer refuses it', async () => {
    const errors: unknown[] = []
    const broker = await boot('v-counted', k => k.recoverer((_record, error) => void errors.push(error)))

    broker.produce({ topic: 'v-counted', value: Buffer.from('{"qty":1,"__proto__":{"admin":true}}') })
    broker.produce({ topic: 'v-counted', value: Buffer.from('{"qty":2}') })

    await broker.committedOn('v-counted', 2)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(ErrKafkaDeserialization)
    expect((errors[0] as ErrKafkaDeserialization).cause).toBeInstanceOf(SyntaxError)
    expect(countedChecks).toBe(1)
    expect(received).toStrictEqual([{ qty: 2 }])
  })

  it('hands every picker and the context the schema output', async () => {
    const broker = await boot('v-picks')

    broker.produce({ topic: 'v-picks', value: 'x' })

    await broker.committedOn('v-picks', 1)
    expect(received[0]).toStrictEqual([{ wrapped: 'x' }, { wrapped: 'x' }, { wrapped: 'x' }, { wrapped: 'x' }])
  })

  it('hands the listener the output of a Standard Schema, in its own copy of the record', async () => {
    const broker = await boot('v-standard')

    broker.produce({ topic: 'v-standard', value: 'a' })

    expect((await broker.committedOn('v-standard', 1))[0]!.value).toBe('a')
    expect(received).toStrictEqual([{ upper: 'A' }])
  })

  it('refuses a record without a value, as any value its schema does not accept', async () => {
    const errors: unknown[] = []
    const broker = await boot('v-typed', k => k.recoverer((_record, error) => void errors.push(error)))

    broker.produce({ topic: 'v-typed', value: undefined })

    await broker.committedOn('v-typed', 1)
    expect(received).toStrictEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(ErrKafkaInvalidValue)
  })

  it('hands the listener a record without a value, unchecked, under tombstones', async () => {
    const broker = await boot('v-tombstones')

    broker.produce({ topic: 'v-tombstones', value: undefined })

    await broker.committedOn('v-tombstones', 1)
    expect(received).toStrictEqual([undefined])
    expect(tombstoneChecks).toBe(0)
    expect(committedCount(broker, 'v-tombstones')).toBe(1)
  })

  it('still checks a record that has a value under tombstones', async () => {
    const errors: unknown[] = []
    const broker = await boot('v-tombstones', k => k.recoverer((_record, error) => void errors.push(error)))

    broker.produce({ topic: 'v-tombstones', value: Buffer.from('{"qty":"x"}') })

    await broker.committedOn('v-tombstones', 1)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(ErrKafkaInvalidValue)
    expect(tombstoneChecks).toBe(1)
    expect(received).toStrictEqual([])
  })

  it('awaits a Standard Schema that answers with a promise', async () => {
    const broker = await boot('v-async')

    broker.produce({ topic: 'v-async', value: '7' })

    await broker.committedOn('v-async', 1)
    expect(received).toStrictEqual([7])
  })

  it('recovers a refused value at attempt 0, once, without running the listener, under a retry policy', async () => {
    const calls: Array<{ error: unknown; ctx: RecoverContext }> = []
    const broker = await boot('v-standard', k =>
      k.retry({ attempts: 3 }).recoverer((_record, error, ctx) => void calls.push({ error, ctx })),
    )

    broker.produce({ topic: 'v-standard', value: 'bad' })

    await broker.committedOn('v-standard', 1)
    expect(calls).toHaveLength(1)
    const { error, ctx } = calls[0]!
    expect(error).toBeInstanceOf(ErrKafkaInvalidValue)
    expect((error as ErrKafkaInvalidValue).issues).toStrictEqual([{ path: 'qty', message: 'no' }])
    expect(ctx.attempt).toBe(0)
    expect(received).toStrictEqual([])
    expect(committedCount(broker, 'v-standard')).toBe(1)
  })

  it('does not retry a refused value even when the classifier retries everything', async () => {
    const failures: KafkaFailure[] = []
    let calls = 0
    const broker = await boot('v-standard', k =>
      k
        .retry({ attempts: 3 })
        .classifier(() => true)
        .onFailure(failure => void failures.push(failure))
        .recoverer(() => void calls++),
    )

    broker.produce({ topic: 'v-standard', value: 'bad' })

    await broker.committedOn('v-standard', 1)
    expect(calls).toBe(1)
    expect(standardChecks).toBe(1)
    expect(failures.map(failure => [failure.stage, failure.attempt])).toStrictEqual([['recover', 0]])
    expect(received).toStrictEqual([])
  })

  it.each(['v-throws', 'v-rejects'])(
    'refuses the record when its schema fails (%s), with the error as cause',
    async profile => {
      const errors: unknown[] = []
      const broker = await boot(profile, k => k.recoverer((_record, error) => void errors.push(error)))

      broker.produce({ topic: profile, value: Buffer.from('{}') })

      await broker.committedOn(profile, 1)
      expect(errors).toHaveLength(1)
      const [error] = errors
      expect(error).toBeInstanceOf(ErrKafkaInvalidValue)
      expect((error as ErrKafkaInvalidValue).issues).toStrictEqual([])
      expect((error as ErrKafkaInvalidValue).cause).toBe(schemaDown)
      expect(received).toStrictEqual([])
      expect(committedCount(broker, profile)).toBe(1)
    },
  )

  it('sends a refused value to the dead-letter topic with the bytes the broker sent', async () => {
    const broker = await boot('v-standard', k => k.deadLetter())

    broker.produce({ topic: 'v-standard', value: 'bad' })

    const [sent] = await broker.sentTo('v-standard-v-standard-g.DLT', 1)
    expect(sent!.value).toStrictEqual(Buffer.from('bad'))
    expect(sent).toMatchObject({ headers: { 'x-exception-class': 'ErrKafkaInvalidValue' } })
  })

  it('reports a refused value once to onFailure as recover at attempt 0', async () => {
    const failures: KafkaFailure[] = []
    const broker = await boot('v-standard', k => k.onFailure(failure => void failures.push(failure)))

    broker.produce({ topic: 'v-standard', value: 'bad' })

    await broker.committedOn('v-standard', 1)
    expect(failures).toHaveLength(1)
    expect(failures[0]!.stage).toBe('recover')
    expect(failures[0]!.attempt).toBe(0)
    expect(failures[0]!.error).toBeInstanceOf(ErrKafkaInvalidValue)
  })

  it('logs and commits a refused value when nothing recovers it', async () => {
    const log = new RecordingLogger()
    const broker = await boot('v-standard', k => k, log)

    broker.produce({ topic: 'v-standard', value: 'bad' })

    await broker.committedOn('v-standard', 1)
    expect(committedCount(broker, 'v-standard')).toBe(1)
    expect(received).toStrictEqual([])
    const failed = log.records.filter(entry => entry.fields.stage !== undefined)
    expect(failed).toHaveLength(1)
    expect(failed[0]!.level).toBe('error')
    expect(failed[0]!.fields).toMatchObject({ stage: 'recover', attempt: 0, topic: 'v-standard', offset: '0' })
  })

  it('forwards the bytes the broker sent, not the converted value, when the listener then fails', async () => {
    failFirst = true
    const broker = await boot('v-typed', k => k.retryTopics({ attempts: 2 }))
    const bytes = Buffer.from(JSON.stringify({ qty: '3' }))

    broker.produce({ topic: 'v-typed', value: bytes })

    const [forwarded] = await broker.sentTo('v-typed-v-typed-g-retry-0', 1)
    expect(forwarded!.value).toStrictEqual(bytes)
    await broker.committedOn('v-typed-v-typed-g-retry-0', 1)
    expect(received).toStrictEqual([{ qty: 3, note: 'none' }])
  })

  it('recovers a refused value for its own listener only', async () => {
    const broker = await boot('v-shared')

    broker.produce({ topic: 'v-shared', value: Buffer.from('{"n":0}') })

    await broker.sentTo('v-shared-a.DLT', 1)
    await broker.committedOn('v-shared', 2)
    expect(received).toStrictEqual([['b', { n: 0 }]])
  })
})
