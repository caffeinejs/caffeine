import { AsyncLocalStorage } from 'node:async_hooks'
import { tracingChannel } from 'node:diagnostics_channel'

import { createApplication } from '@caffeinejs/application'
import type { AnySchema } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener, type KafkaListenerOptions } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import {
  ErrKafkaBatchRecord,
  ErrKafkaGroupConflict,
  ErrKafkaInvalidOption,
  ErrKafkaInvalidValue,
} from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import { KAFKA_CHANNELS, type KafkaFailure, type KafkaHandleContext } from '../../observability/observability.js'
import type { RetryPolicy } from '../../retry/error_handling.js'
import { blockingRetry, type RetryStrategy, retryTopics } from '../../retry/retry.js'
import { kafkaListenerContainer } from '../../symbols.js'
import type { KafkaBatchContext } from '../batch.js'
import type { KafkaListenerContainer } from '../consumer.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

interface Call {
  readonly values: string[]
  readonly partition: number
  readonly ctx: KafkaBatchContext
  readonly messages: KafkaMessage[]
}

/** What the listeners of this file received, and what the running test has them do. */
class Script {
  readonly calls: Call[] = []
  /** Runs inside each call of a batch listener, after the call is recorded. */
  listener: (call: Call, index: number) => unknown = () => undefined
  /** The async pick of the `b-pick` listener, run for each record before the call. */
  pick: (message: KafkaMessage) => unknown = () => undefined
  readonly #gates: Array<PromiseWithResolvers<void>> = []
  #waits: Array<() => boolean> = []

  /** A gate the test opens; `releaseAll` opens it too, so a failed test never leaves a listener blocking the close. */
  gate(): PromiseWithResolvers<void> {
    const gate = Promise.withResolvers<void>()
    this.#gates.push(gate)
    return gate
  }

  releaseAll(): void {
    for (const gate of this.#gates) {
      gate.resolve()
    }
  }

  async receive(messages: KafkaMessage[], ctx: KafkaBatchContext): Promise<void> {
    const call = { values: messages.map(m => String(m.value)), partition: messages[0]!.partition, ctx, messages }
    const index = this.calls.push(call) - 1
    this.#waits = this.#waits.filter(wait => !wait())
    await this.listener(call, index)
  }

  /** Resolves once the listeners were called `count` times, with the values of every call so far. */
  async called(count: number): Promise<string[][]> {
    if (this.calls.length < count) {
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#waits.push(() => {
        if (this.calls.length < count) {
          return false
        }
        resolve()
        return true
      })
      await promise
    }
    return this.calls.map(call => call.values)
  }
}

let script = new Script()

// One profile per scenario: its topic is the profile's name, its group `${name}-g`, and only its own listener.
function scenario(name: string, options: Partial<KafkaListenerOptions>, retry?: RetryPolicy | RetryStrategy) {
  @KafkaHandler()
  @Profile(name)
  class Scenario {
    @KafkaListener({ topic: name, groupId: `${name}-g`, ...options })
    @KafkaParams(k => [k.message(), k.context()])
    onBatch(messages: KafkaMessage[], ctx: KafkaBatchContext): Promise<void> {
      return script.receive(messages, ctx)
    }
  }
  if (retry !== undefined) {
    const strategy = retry

    @KafkaHandler()
    @Profile(`${name}-retry`)
    class RetryScenario {
      @KafkaListener({ topic: name, groupId: `${name}-g`, ...options })
      @KafkaRetry(strategy)
      @KafkaParams(k => [k.message(), k.context()])
      onBatch(messages: KafkaMessage[], ctx: KafkaBatchContext): Promise<void> {
        return script.receive(messages, ctx)
      }
    }
    return RetryScenario
  }
  return Scenario
}

type StandardSchema = Extract<AnySchema, { readonly '~standard': unknown }>

const standard = (validate: StandardSchema['~standard']['validate']): StandardSchema => ({
  '~standard': { version: 1, vendor: 'test', validate },
})

const asText = { value: ((data: Buffer) => readText(data)) as never }

function readText(data: Buffer): string {
  const text = data.toString()
  if (text === 'bad') {
    throw new ErrBoom('cannot read')
  }
  return text
}

scenario('b-ten', { batch: 10 })
scenario('b-true', { batch: true })
scenario('b-full', { batch: 4, maxBuffered: 4 })
scenario('b-twice', { topic: undefined, topics: ['b-twice', 'b-twice'], batch: 10 })
scenario('b-retry', { batch: 10 }, { attempts: 2 })
scenario('b-slow', { batch: 10 }, { attempts: 2, backoff: { type: 'fixed', delay: 10 * Second } })
scenario('b-deser', { batch: 10, deserializers: asText })
// Every value the `b-schema` schema was handed, in order.
let checked: unknown[] = []

scenario('b-schema', {
  batch: 10,
  schema: {
    value: standard(v => {
      checked.push(v)
      return v === 'bad' ? { issues: [{ message: 'no' }] } : { value: String(v).toUpperCase() }
    }),
  },
})
scenario('b-auto', { batch: 10, autocommit: false })
scenario('b-bad-zero', { batch: 0 })
scenario('b-bad-fraction', { batch: 1.5 })
scenario('b-bad-buffered', { batch: 11, maxBuffered: 10 })
scenario('b-bad-concurrency', { batch: 10, concurrency: 2 })
scenario('b-bad-strategy', { batch: 10 }, retryTopics({ attempts: 2 }))
scenario(
  'b-bad-tiers',
  { batch: 10 },
  {
    ...blockingRetry({ attempts: 1 }),
    topics: () => [{ topic: 'b-bad-tiers-retry-0', delay: 0 }],
  },
)
scenario(
  'b-bad-composed',
  { batch: 10 },
  {
    ...blockingRetry({ attempts: 1 }),
    dispatch: delivery => delivery.forward('elsewhere'),
  },
)

@KafkaHandler()
@Profile('b-pick')
class AsyncPick {
  @KafkaListener({ topic: 'b-pick', groupId: 'b-pick-g', batch: 10 })
  @KafkaParams(k => [k.message(), k.context(), k.pick(async m => script.pick(m), { async: true })])
  onBatch(messages: KafkaMessage[], ctx: KafkaBatchContext): Promise<void> {
    return script.receive(messages, ctx)
  }
}

// What the record listener beside a batch one received.
let single: unknown[] = []
let singles = Promise.withResolvers<void>()

@KafkaHandler()
@Profile('b-mixed')
class Mixed {
  @KafkaListener({ topic: 'b-mixed', groupId: 'b-mixed-g', batch: 10 })
  @KafkaParams(k => [k.message(), k.context()])
  onBatch(messages: KafkaMessage[], ctx: KafkaBatchContext): Promise<void> {
    return script.receive(messages, ctx)
  }

  @KafkaListener({ topic: 'b-mixed-one', groupId: 'b-mixed-g' })
  onRecord(message: KafkaMessage): void {
    single.push(message.value)
    if (single.length === 2) {
      singles.resolve()
    }
  }
}

@KafkaHandler()
@Profile('b-record-off')
class BatchOff {
  @KafkaListener({ topic: 'b-record-off', groupId: 'b-record-off-g', batch: false })
  onRecord(message: KafkaMessage): void {
    single.push(message.value)
    if (single.length === 2) {
      singles.resolve()
    }
  }
}

@KafkaHandler()
@Profile('b-shared-first')
class SharedBatchFirst {
  @KafkaListener({ topic: 'b-shared', groupId: 'b-shared-g', batch: 10 })
  onBatch(): void {}

  @KafkaListener({ topic: 'b-shared', groupId: 'b-shared-g' })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('b-shared-last')
class SharedBatchLast {
  @KafkaListener({ topic: 'b-shared', groupId: 'b-shared-g' })
  onRecord(): void {}

  @KafkaListener({ topic: 'b-shared', groupId: 'b-shared-g', batch: 10 })
  onBatch(): void {}
}

@KafkaHandler()
@Profile('b-shared-deser')
class SharedDeserializers {
  @KafkaListener({ topic: 'b-shared', groupId: 'b-shared-g', deserializers: asText })
  onRecord(): void {}

  @KafkaListener({ topic: 'b-shared', groupId: 'b-shared-g', batch: 10 })
  onBatch(): void {}
}

@KafkaHandler()
@Profile('b-tier-first')
class TierBatchFirst {
  @KafkaListener({ topic: 'b-tier-b-tier-g-retry-0', groupId: 'b-tier-g', batch: 10 })
  onBatch(): void {}

  @KafkaListener({ topic: 'b-tier', groupId: 'b-tier-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onRecord(): void {}
}

@KafkaHandler()
@Profile('b-tier-last')
class TierBatchLast {
  @KafkaListener({ topic: 'b-tier', groupId: 'b-tier-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onRecord(): void {}

  @KafkaListener({ topic: 'b-tier-b-tier-g-retry-0', groupId: 'b-tier-g', batch: 10 })
  onBatch(): void {}
}

const keep = [
  AsyncPick,
  Mixed,
  BatchOff,
  SharedBatchFirst,
  SharedBatchLast,
  SharedDeserializers,
  TierBatchFirst,
  TierBatchLast,
]
void keep

let apps: Array<{ close(): Promise<void> }> = []

beforeEach(() => {
  script = new Script()
  checked = []
  single = []
  singles = Promise.withResolvers<void>()
})

afterEach(async () => {
  script.releaseAll()
  vi.useRealTimers()
  for (const app of apps.splice(0)) {
    await app.close()
  }
  apps = []
})

interface Boot {
  readonly configure?: (k: KafkaBuilder) => KafkaBuilder
  readonly broker?: FakeBrokerOptions
  /** Values of `topic`, partition 0, in the log before the application starts. */
  readonly backlog?: readonly string[]
  /** Skips the trailing `-retry` of the profile when the topic is named after the scenario. */
  readonly topic?: string
}

async function boot(profile: string, { configure = k => k, broker: options, backlog = [], topic }: Boot = {}) {
  const broker = new FakeBroker(options)
  const name = topic ?? profile.replace(/-retry$/, '')
  produce(broker, name, backlog)
  const log = new RecordingLogger()
  const app = createApplication({ profiles: [profile], logger: log }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  apps.push(app)
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(kafkaListenerContainer('default'))
  return { broker, engine, log, topic: name, group: `${name}-g`, dlt: `${name}-${name}-g.DLT` }
}

function produce(broker: FakeBroker, topic: string, values: readonly string[], partition = 0): void {
  for (const value of values) {
    broker.produce({ topic, value, partition })
  }
}

const numbered = (count: number, from = 0): string[] => Array.from({ length: count }, (_, i) => `v${from + i}`)

/** The highest offset `topic` was committed at, whether or not its stream was still open. */
function lastCommit(broker: FakeBroker, topic: string): bigint | undefined {
  return [...broker.committed, ...broker.lateCommits].filter(m => m.topic === topic).at(-1)?.offset
}

/** Resolves once a commit of `topic` landed at `offset`. */
async function committedTo(broker: FakeBroker, topic: string, offset: bigint): Promise<void> {
  for (let count = 1; ; count++) {
    const committed = await broker.committedOn(topic, count)
    if (committed.some(m => m.offset === offset)) {
      return
    }
  }
}

describe('batch listeners', () => {
  describe('what a call receives', () => {
    it('hands over a backlog in batches of at most the size, in order, and commits to its end', async () => {
      const { broker, topic } = await boot('b-ten', { backlog: numbered(25) })

      expect(await script.called(3)).toEqual([numbered(10), numbered(10, 10), numbered(5, 20)])
      await committedTo(broker, topic, 24n)
    })

    it('hands over at most 100 records with batch: true', async () => {
      await boot('b-true', { backlog: numbered(130) })

      const calls = await script.called(2)

      expect(calls.map(values => values.length)).toEqual([100, 30])
    })

    it('hands over together what arrived while a call was running', async () => {
      const held = script.gate()
      script.listener = (_call, index) => (index === 0 ? held.promise : undefined)
      const { broker, topic } = await boot('b-ten')

      produce(broker, topic, ['a'])
      await script.called(1)
      produce(broker, topic, ['b', 'c', 'd'])
      held.resolve()

      expect(await script.called(2)).toEqual([['a'], ['b', 'c', 'd']])
    })

    it('never mixes partitions, and runs them in parallel', async () => {
      const held = script.gate()
      script.listener = () => held.promise
      const { broker, topic } = await boot('b-ten', { broker: { partitions: { 'b-ten': 2 } } })

      for (const value of ['1', '2', '3']) {
        produce(broker, topic, [`p0-${value}`], 0)
        produce(broker, topic, [`p1-${value}`], 1)
      }
      await script.called(2)

      const byPartition = new Map(script.calls.map(call => [call.partition, call.values]))
      expect(byPartition).toEqual(
        new Map([
          [0, ['p0-1', 'p0-2', 'p0-3']],
          [1, ['p1-1', 'p1-2', 'p1-3']],
        ]),
      )
    })

    it('reads on when a batch takes everything maxBuffered allows', async () => {
      const { broker, topic } = await boot('b-full', { backlog: numbered(12) })

      expect(await script.called(3)).toEqual([numbered(4), numbered(4, 4), numbered(4, 8)])
      await committedTo(broker, topic, 11n)
    })

    it('reads another partition while a batch that took everything maxBuffered allows still runs', async () => {
      const held = script.gate()
      script.listener = ({ partition }) => (partition === 0 ? held.promise : undefined)
      const { broker, topic } = await boot('b-full', { broker: { partitions: { 'b-full': 2 } } })

      produce(broker, topic, numbered(4), 0)
      produce(broker, topic, ['other'], 1)

      expect(await script.called(2)).toEqual([numbered(4), ['other']])
    })

    it('reads a topic the listener names twice once', async () => {
      const { broker } = await boot('b-twice', { topic: 'b-twice', backlog: ['a', 'b'] })
      await committedTo(broker, 'b-twice', 1n)

      expect(script.calls.map(call => call.values)).toEqual([['a', 'b']])
    })

    it('commits the whole batch whatever the listener does to its array', async () => {
      script.listener = ({ messages }) => void messages.splice(0)
      const { broker, topic } = await boot('b-ten', { backlog: numbered(3) })

      await committedTo(broker, topic, 2n)
    })

    it('leaves a record listener of the same group its single records', async () => {
      const { broker } = await boot('b-mixed')

      produce(broker, 'b-mixed-one', ['x', 'y'])
      produce(broker, 'b-mixed', ['a', 'b'])
      await singles.promise

      expect(single).toEqual(['x', 'y'])
      expect(await script.called(1)).toEqual([['a', 'b']])
    })

    it('hands single records to a listener with batch: false', async () => {
      await boot('b-record-off', { backlog: ['a', 'b'] })
      await singles.promise

      expect(single).toEqual(['a', 'b'])
    })
  })

  describe('a failed record the listener names', () => {
    it('commits the records before it while it is retried, then dead-letters it alone and goes on', async () => {
      const held = script.gate()
      script.listener = async ({ values }, index) => {
        if (index === 1) {
          await held.promise
        }
        if (values.includes('v2')) {
          throw new ErrKafkaBatchRecord(values.indexOf('v2'), new ErrBoom('v2'))
        }
      }
      const { broker, topic, dlt } = await boot('b-retry-retry', {
        topic: 'b-retry',
        configure: k => k.deadLetter(),
        backlog: numbered(6),
      })

      await script.called(2)
      await committedTo(broker, topic, 1n)
      held.resolve()

      expect(await script.called(3)).toEqual([numbered(6), numbered(4, 2), numbered(3, 3)])
      expect(script.calls.map(call => call.ctx.attempt)).toEqual([1, 2, 1])
      await committedTo(broker, topic, 5n)
      const dead = broker.sent.filter(m => m.topic === dlt)
      expect(dead.map(m => m.value)).toEqual(['v2'])
      expect(dead.map(m => m.headers)).toMatchObject([{ 'x-exception-class': 'ErrBoom', 'x-attempts': '2' }])
    })

    it('treats an index the batch does not hold as a failure of the whole batch, and warns', async () => {
      script.listener = () => {
        throw new ErrKafkaBatchRecord(3, new ErrBoom('misnamed'))
      }
      const { broker, log, dlt } = await boot('b-ten', { configure: k => k.deadLetter(), backlog: numbered(3) })

      expect((await broker.sentTo(dlt, 3)).map(m => m.value)).toEqual(numbered(3))
      expect(log.at('warn').filter(entry => entry.fields.index === 3)).toHaveLength(1)
    })
  })

  describe('a failure of the whole batch', () => {
    it('retries the whole batch, then dead-letters every record of it', async () => {
      script.listener = () => {
        throw new ErrBoom('all')
      }
      const { broker, topic, dlt } = await boot('b-retry-retry', {
        topic: 'b-retry',
        configure: k => k.deadLetter(),
        backlog: numbered(3),
      })

      const dead = await broker.sentTo(dlt, 3)
      await committedTo(broker, topic, 2n)

      expect(script.calls.map(call => call.values)).toEqual([numbered(3), numbered(3)])
      expect(dead.map(m => m.value)).toEqual(numbered(3))
      expect(dead.map(m => m.headers)).toMatchObject([
        { 'x-attempts': '2', 'x-original-offset': '0' },
        { 'x-attempts': '2', 'x-original-offset': '1' },
        { 'x-attempts': '2', 'x-original-offset': '2' },
      ])
    })

    it('recovers every record with the error of a pick that throws, and never calls the listener', async () => {
      const boom = new ErrBoom('pick')
      const recovered: Array<[unknown, unknown]> = []
      script.pick = ({ value }) => {
        if (value === 'v1') {
          throw boom
        }
      }
      const { broker, topic } = await boot('b-pick', {
        configure: k => k.recoverer((record, error) => void recovered.push([record.value, error])),
        backlog: numbered(3),
      })

      await committedTo(broker, topic, 2n)

      expect(script.calls).toEqual([])
      expect(recovered.map(([value]) => value)).toEqual(numbered(3))
      expect(recovered.every(([, error]) => error === boom)).toBe(true)
    })

    it('waits the whole backoff before it calls the listener again', async () => {
      const retried = Promise.withResolvers<void>()
      script.listener = (_call, index) => {
        if (index === 0) {
          throw new ErrBoom('once')
        }
      }
      const { broker, topic } = await boot('b-slow-retry', {
        topic: 'b-slow',
        configure: k => k.onFailure(() => retried.resolve()),
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      produce(broker, topic, numbered(3))
      await retried.promise

      await vi.advanceTimersByTimeAsync(10 * Second - 1)
      expect(script.calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)

      expect(await script.called(2)).toEqual([numbered(3), numbered(3)])
      await committedTo(broker, topic, 2n)
    })

    it('skips the batch without a dead-letter topic, reported once with every record and its offset range', async () => {
      const failures: KafkaFailure[] = []
      script.listener = () => {
        throw new ErrBoom('all')
      }
      const { broker, topic, log } = await boot('b-ten', {
        configure: k => k.onFailure(failure => failures.push(failure)),
        backlog: numbered(3),
      })

      await committedTo(broker, topic, 2n)

      expect(broker.sent).toEqual([])
      expect(failures.map(f => [f.stage, f.offset, f.records.map(m => m.value)])).toEqual([
        ['recover', 0n, numbered(3)],
      ])
      expect(
        log.at('error').map(entry => [entry.fields.offset, entry.fields.lastOffset, entry.fields.records]),
      ).toEqual([['0', '2', 3]])
    })

    it('recovers and commits every record whatever the subscribers do to the records they get', async () => {
      const empty = (event: { records: readonly KafkaMessage[] }): void => {
        ;(event.records as KafkaMessage[]).splice(0)
      }
      const subscribers = {
        start: (ctx: KafkaHandleContext) => {
          expect(() => empty(ctx)).toThrow(TypeError)
        },
      }
      tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).subscribe(subscribers as never)
      script.listener = () => {
        throw new ErrBoom('all')
      }

      try {
        const { broker, topic, dlt } = await boot('b-ten', {
          configure: k => k.deadLetter().onFailure(empty),
          backlog: numbered(3),
        })

        expect((await broker.sentTo(dlt, 3)).map(m => m.value)).toEqual(numbered(3))
        await committedTo(broker, topic, 2n)
      } finally {
        tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).unsubscribe(subscribers as never)
      }
    })

    it('redelivers from the record whose recovery rejected', async () => {
      let down = true
      script.listener = (_call, index) => {
        if (index === 0) {
          throw new ErrBoom('all')
        }
      }
      const { broker, engine, topic, group } = await boot('b-ten', {
        configure: k =>
          k.recoverer(record => {
            if (down && record.value === 'v2') {
              throw new ErrBoom('recoverer down')
            }
          }),
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const failed = Promise.withResolvers<void>()
      engine.on('error', () => failed.resolve())
      produce(broker, topic, numbered(5))

      await failed.promise
      down = false
      // The restart backoff.
      await vi.advanceTimersByTimeAsync(1 * Second)
      await broker.consumesOf(group, 2)

      expect(await script.called(2)).toEqual([numbered(5), numbered(3, 2)])
      await committedTo(broker, topic, 4n)
    })

    it('commits a record whose recovery reached maxRecoveryFailures, and the rest of the batch', async () => {
      const failures: KafkaFailure[] = []
      script.listener = () => {
        throw new ErrBoom('all')
      }
      const { broker, topic } = await boot('b-ten', {
        configure: k =>
          k
            .maxRecoveryFailures(1)
            .onFailure(failure => failures.push(failure))
            .recoverer(record => {
              if (record.value === 'v1') {
                throw new ErrBoom('recoverer down')
              }
            }),
        backlog: numbered(3),
      })

      await committedTo(broker, topic, 2n)

      expect(failures.map(f => [f.stage, f.offset, f.capped])).toEqual([
        ['recover', 0n, false],
        ['recoverer', 1n, true],
      ])
    })
  })

  describe('a record that cannot be deserialized', () => {
    it('never reaches the listener, and cuts the batch in two around it', async () => {
      const rejected: unknown[] = []
      const { broker, topic } = await boot('b-deser', {
        broker: { applyDeserializers: true },
        configure: k => k.recoverer(record => void rejected.push(record.offset)),
        backlog: ['a', 'b', 'bad', 'c', 'd'],
      })

      expect(await script.called(2)).toEqual([
        ['a', 'b'],
        ['c', 'd'],
      ])
      await committedTo(broker, topic, 4n)
      expect(rejected).toEqual([2n])
    })

    it('holds back the records after it when its handler rejects', async () => {
      const down = new ErrBoom('handler down')
      const { broker, engine, topic } = await boot('b-deser', {
        broker: { applyDeserializers: true },
        configure: k => k.recoverer(() => Promise.reject(down)),
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const failed = Promise.withResolvers<unknown>()
      engine.on('error', payload => failed.resolve(payload.error))
      produce(broker, topic, ['a', 'bad', 'c'])

      expect(await failed.promise).toBe(down)

      expect(script.calls.map(call => call.values)).toEqual([['a']])
      await committedTo(broker, topic, 0n)
    })
  })

  describe('a value its schema refuses', () => {
    it('leaves it out of the batch and recovers it in its place, checking each value once', async () => {
      const events: unknown[] = []
      const errors: unknown[] = []
      script.listener = call => void events.push(['handle', ...call.values])
      const { broker, topic } = await boot('b-schema', {
        configure: k =>
          k.recoverer((record, error, ctx) => {
            events.push(['recover', record.offset, ctx.attempt])
            errors.push(error)
          }),
        backlog: ['a', 'b', 'bad', 'c', 'd'],
      })

      expect(await script.called(2)).toEqual([
        ['A', 'B'],
        ['C', 'D'],
      ])
      await committedTo(broker, topic, 4n)
      expect(events).toEqual([
        ['handle', 'A', 'B'],
        ['recover', 2n, 0],
        ['handle', 'C', 'D'],
      ])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(ErrKafkaInvalidValue)
      expect(checked).toEqual(['a', 'b', 'bad', 'c', 'd'])
    })
  })

  describe('acknowledgement', () => {
    it('commits nothing under manual without an ack', async () => {
      const { broker, engine, topic } = await boot('b-ten', {
        configure: k => k.ackMode('manual'),
        backlog: numbered(3),
      })
      await script.called(1)

      await engine.stop()

      expect(lastCommit(broker, topic)).toBeUndefined()
    })

    it('commits the batch under manual once it is acked', async () => {
      script.listener = ({ ctx }) => ctx.ack()
      const { broker, topic } = await boot('b-ten', { configure: k => k.ackMode('manual'), backlog: numbered(3) })

      await committedTo(broker, topic, 2n)
    })

    it('commits once a batch acked again after it was handled', async () => {
      script.listener = ({ ctx }, index) => (index === 0 ? ctx.ack() : undefined)
      const { broker, engine, topic } = await boot('b-ten', { configure: k => k.ackMode('manual') })
      produce(broker, topic, numbered(3))
      await committedTo(broker, topic, 2n)

      await script.calls[0]!.ctx.ack()
      await engine.stop()

      expect([...broker.committed, ...broker.lateCommits].map(m => m.offset)).toEqual([2n])
    })

    it('commits the records before a named one under manual without an ack', async () => {
      const held = script.gate()
      script.listener = (_call, index) => {
        if (index === 0) {
          throw new ErrKafkaBatchRecord(2, new ErrBoom('v2'))
        }
        return held.promise
      }
      const { broker, topic } = await boot('b-retry-retry', {
        topic: 'b-retry',
        configure: k => k.ackMode('manual'),
        backlog: numbered(4),
      })
      await script.called(2)

      await committedTo(broker, topic, 1n)
    })

    it('counts an ack kept from a failed call neither during nor after the next one', async () => {
      const held = script.gate()
      script.listener = (_call, index) => {
        if (index === 0) {
          throw new ErrBoom('first call')
        }
        return held.promise
      }
      const { broker, engine, topic } = await boot('b-retry-retry', {
        topic: 'b-retry',
        configure: k => k.ackMode('manual'),
        backlog: numbered(2),
      })
      await script.called(2)
      const [failed, succeeded] = script.calls

      await failed!.ctx.ack()
      held.resolve()
      // The next batch starts only once this one settled.
      produce(broker, topic, ['next'])
      await script.called(3)
      await failed!.ctx.ack()
      await Promise.resolve()
      expect(lastCommit(broker, topic)).toBeUndefined()

      await succeeded!.ctx.ack()
      await committedTo(broker, topic, 1n)
      await engine.stop()
      expect(lastCommit(broker, topic)).toBe(1n)
    })

    it('commits nothing itself under auto when part of the batch fails', async () => {
      const recovered: unknown[] = []
      script.listener = (_call, index) => {
        if (index === 0) {
          throw new ErrKafkaBatchRecord(1, new ErrBoom('v1'))
        }
      }
      const { broker, engine, topic } = await boot('b-auto', {
        configure: k => k.ackMode('auto').recoverer(record => void recovered.push(record.value)),
        backlog: numbered(3),
      })

      expect(await script.called(2)).toEqual([numbered(3), ['v2']])
      await engine.stop()

      expect(recovered).toEqual(['v1'])
      expect(lastCommit(broker, topic)).toBeUndefined()
    })

    it("calls the library's commit for the last record under auto with autocommit off", async () => {
      script.listener = ({ ctx }) => ctx.ack()
      const { broker, topic } = await boot('b-auto', { configure: k => k.ackMode('auto'), backlog: numbered(3) })

      await committedTo(broker, topic, 2n)

      expect(broker.committed.map(m => m.offset)).toEqual([2n])
    })
  })

  describe('a stop or a rebalance', () => {
    it('reports no retry of a batch revoked during a call that then fails with attempts left', async () => {
      const held = script.gate()
      const failures: KafkaFailure[] = []
      script.listener = async (_call, index) => {
        if (index === 0) {
          await held.promise
          throw new ErrBoom('all')
        }
      }
      const { broker, engine, topic, group } = await boot('b-retry-retry', {
        topic: 'b-retry',
        configure: k => k.onFailure(failure => failures.push(failure)),
      })
      produce(broker, topic, numbered(3))
      await script.called(1)

      broker.rejoin(group, { generationId: 2, assignments: [{ topic, partitions: [1] }] })
      held.resolve()
      produce(broker, topic, ['other'], 1)
      await script.called(2)
      await committedTo(broker, topic, 0n)

      expect(script.calls.map(call => call.values)).toEqual([numbered(3), ['other']])
      expect(failures).toEqual([])
      expect(broker.committed.map(m => m.partition)).toEqual([1])
      expect(engine.status()).toBe('running')
    })

    it('leaves a batch uncommitted when a stop ends its backoff', async () => {
      const retried = Promise.withResolvers<void>()
      script.listener = () => {
        throw new ErrBoom('all')
      }
      const { broker, engine, topic } = await boot('b-slow-retry', {
        topic: 'b-slow',
        configure: k => k.onFailure(() => retried.resolve()),
        backlog: numbered(3),
      })
      await retried.promise

      await engine.stop()

      expect(script.calls).toHaveLength(1)
      expect(lastCommit(broker, topic)).toBeUndefined()
    })

    it('waits for the running batch and commits it, and starts no other', async () => {
      const held = script.gate()
      script.listener = () => held.promise
      const { broker, engine, topic } = await boot('b-ten', { backlog: numbered(15) })
      await script.called(1)

      const stopping = engine.stop()
      held.resolve()
      await stopping

      expect(script.calls.map(call => call.values)).toEqual([numbered(10)])
      expect(broker.committed.filter(m => m.topic === topic).map(m => m.offset)).toEqual([9n])
    })

    it('reports a batch that fails while the stop waits for it, and leaves it uncommitted', async () => {
      const held = script.gate()
      const failures: KafkaFailure[] = []
      const boom = new ErrBoom('all')
      script.listener = async () => {
        await held.promise
        throw boom
      }
      const { broker, engine, topic } = await boot('b-retry-retry', {
        topic: 'b-retry',
        configure: k => k.onFailure(failure => failures.push(failure)),
        backlog: numbered(3),
      })
      await script.called(1)

      const stopping = engine.stop()
      held.resolve()
      await stopping

      expect(script.calls).toHaveLength(1)
      expect(failures).toHaveLength(1)
      expect(failures[0]!.error).toBe(boom)
      expect(failures[0]!.records.map(m => m.value)).toEqual(numbered(3))
      expect(lastCommit(broker, topic)).toBeUndefined()
    })

    it('starts no batch that was still to start when the engine stopped', async () => {
      const { broker, engine, topic } = await boot('b-ten')
      // Queued before the records are read, so it runs before the turn the batch would start on.
      const stopped = new Promise<void>((resolve, reject) => {
        setImmediate(() => engine.stop().then(resolve, reject))
      })
      produce(broker, topic, numbered(3))

      await stopped

      expect(broker.delivered.map(m => m.value)).toEqual(numbered(3))
      expect(script.calls).toEqual([])
      expect(lastCommit(broker, topic)).toBeUndefined()
    })

    it.each<[string, (call: Call) => unknown]>([
      ['succeeds', () => undefined],
      ['acks', ({ ctx }) => ctx.ack()],
      ['fails', () => Promise.reject(new ErrBoom('all'))],
      ['names a record', () => Promise.reject(new ErrKafkaBatchRecord(1, new ErrBoom('v1')))],
    ])('commits and recovers nothing of a batch that outlives the drain and then %s', async (_name, end) => {
      const held = script.gate()
      const ended = Promise.withResolvers<void>()
      script.listener = async call => {
        await held.promise
        ended.resolve()
        await end(call)
      }
      const failures: KafkaFailure[] = []
      const { broker, engine, topic, dlt } = await boot('b-ten', {
        configure: k =>
          k
            .ackMode('manual')
            .drainTimeout(1 * Second)
            .deadLetter()
            .onFailure(failure => failures.push(failure)),
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      produce(broker, topic, numbered(3))
      await script.called(1)

      const stopping = engine.stop()
      await vi.advanceTimersByTimeAsync(1 * Second)
      await stopping
      held.resolve()
      await ended.promise
      // What the batch still does runs in microtasks, all before the next turn of the event loop.
      await new Promise(resolve => setImmediate(resolve))

      expect(lastCommit(broker, topic)).toBeUndefined()
      expect(broker.sent.filter(m => m.topic === dlt)).toEqual([])
      expect(failures).toEqual([])
      expect(engine.status()).toBe('stopped')
    })

    it('never calls the listener for a batch revoked while its arguments resolve', async () => {
      const held = script.gate()
      const picking = Promise.withResolvers<void>()
      script.pick = ({ partition }) => {
        if (partition === 0) {
          picking.resolve()
          return held.promise
        }
        return undefined
      }
      const { broker, engine, topic, group } = await boot('b-pick')
      produce(broker, topic, numbered(3))
      await picking.promise

      broker.rejoin(group, { generationId: 2, assignments: [{ topic, partitions: [1] }] })
      held.resolve()
      produce(broker, topic, ['other'], 1)
      await committedTo(broker, topic, 0n)

      expect(script.calls.map(call => call.values)).toEqual([['other']])
      expect(broker.committed.map(m => m.partition)).toEqual([1])
      expect(engine.status()).toBe('running')
    })

    it('recovers no more records of a batch revoked while one of them is recovered', async () => {
      const held = script.gate()
      const recovering = Promise.withResolvers<void>()
      const recovered: unknown[] = []
      script.listener = ({ partition }) => {
        if (partition === 0) {
          throw new ErrBoom('all')
        }
      }
      const { broker, engine, topic, group } = await boot('b-ten', {
        configure: k =>
          k.recoverer(record => {
            recovered.push(record.value)
            if (record.value === 'v1') {
              recovering.resolve()
              return held.promise
            }
            return undefined
          }),
      })
      produce(broker, topic, numbered(3))
      await recovering.promise
      await committedTo(broker, topic, 0n)

      broker.rejoin(group, { generationId: 2, assignments: [{ topic, partitions: [1] }] })
      held.resolve()
      produce(broker, topic, ['other'], 1)
      await script.called(2)
      await engine.stop()

      expect(recovered).toEqual(['v0', 'v1'])
      expect(broker.committed.map(m => [m.partition, m.offset])).toEqual([
        [0, 0n],
        [1, 0n],
      ])
    })

    it.each([
      ['succeeds', undefined],
      ['fails its last attempt', new ErrBoom('all')],
    ])('commits and recovers nothing of a batch revoked during a call that then %s', async (_name, error) => {
      const held = script.gate()
      script.listener = async (_call, index) => {
        if (index === 0) {
          await held.promise
          if (error !== undefined) {
            throw error
          }
        }
      }
      const failures: KafkaFailure[] = []
      const { broker, engine, topic, group, dlt } = await boot('b-ten', {
        configure: k => k.deadLetter().onFailure(failure => failures.push(failure)),
      })
      produce(broker, topic, numbered(3))
      await script.called(1)

      broker.rejoin(group, { generationId: 2, assignments: [{ topic, partitions: [1] }] })
      held.resolve()
      // A batch of the partition it owns now: by its end, the revoked one settled.
      produce(broker, topic, ['other'], 1)
      await script.called(2)
      await committedTo(broker, topic, 0n)

      expect(broker.committed.map(m => m.partition)).toEqual([1])
      expect(broker.sent.filter(m => m.topic === dlt)).toEqual([])
      expect(failures).toEqual([])
      expect(engine.status()).toBe('running')
    })
  })

  it('drops a batch revoked during its backoff without failing the consumer', async () => {
    const retried = Promise.withResolvers<void>()
    script.listener = ({ partition }) => {
      if (partition === 0) {
        throw new ErrBoom('all')
      }
    }
    const { broker, engine, topic, group } = await boot('b-slow-retry', {
      topic: 'b-slow',
      configure: k => k.onFailure(() => retried.resolve()),
    })
    const errors: unknown[] = []
    engine.on('error', payload => errors.push(payload.error))
    produce(broker, topic, numbered(3))
    await retried.promise

    broker.rejoin(group, { generationId: 2, assignments: [{ topic, partitions: [1] }] })
    produce(broker, topic, ['other'], 1)
    await script.called(2)
    await committedTo(broker, topic, 0n)

    expect(broker.committed.map(m => m.partition)).toEqual([1])
    expect(errors).toEqual([])
    expect(engine.status()).toBe('running')
  })

  it('starts a batch outside the context a subscriber ran the one before it in', async () => {
    const store = new AsyncLocalStorage<string>()
    const seen: Array<string | undefined> = []
    const inside: Array<string | undefined> = []
    const subscribers = {
      start: (ctx: KafkaHandleContext) => {
        seen.push(store.getStore())
        ctx.wrap(fn => store.run('batch', fn))
      },
    }
    script.listener = () => void inside.push(store.getStore())
    tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).subscribe(subscribers as never)

    try {
      await boot('b-ten', { backlog: numbered(25) })
      await script.called(3)
    } finally {
      tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).unsubscribe(subscribers as never)
    }

    expect(seen).toEqual([undefined, undefined, undefined])
    expect(inside).toEqual(['batch', 'batch', 'batch'])
  })

  describe('start', () => {
    const startError = async (profile: string, configure?: Boot['configure']): Promise<unknown> =>
      boot(profile, { configure }).then(
        () => undefined,
        (error: unknown) => error,
      )

    it.each([
      ['a size of 0', 'b-bad-zero'],
      ['a size that is not whole', 'b-bad-fraction'],
      ['a size above maxBuffered', 'b-bad-buffered'],
      ['concurrency above 1', 'b-bad-concurrency'],
      ['retry topics', 'b-bad-strategy-retry'],
      ['a strategy that copied blocking retry and dispatches itself', 'b-bad-composed-retry'],
      ['a strategy that copied blocking retry and declares retry topics', 'b-bad-tiers-retry'],
    ])('refuses a batch listener with %s', async (_name, profile) => {
      const error = await startError(profile)

      expect(error).toBeInstanceOf(ErrKafkaInvalidOption)
      expect((error as ErrKafkaInvalidOption).code).toBe('ERR_KAFKA_INVALID_OPTION')
    })

    it.each([
      ['shares its topic with a later listener of its group', 'b-shared-first'],
      ['shares its topic with an earlier listener of its group', 'b-shared-last'],
      ['shares its topic with a listener that has other deserializers', 'b-shared-deser'],
      ['reads a retry topic of a later listener of its group', 'b-tier-first'],
      ['reads a retry topic of an earlier listener of its group', 'b-tier-last'],
    ])('refuses a batch listener that %s', async (_name, profile) => {
      const error = await startError(profile)

      expect(error).toBeInstanceOf(ErrKafkaGroupConflict)
      expect((error as ErrKafkaGroupConflict).code).toBe('ERR_KAFKA_GROUP_CONFLICT')
    })

    it('refuses the instance default of retry topics, unless the listener sets a policy', async () => {
      const tiers = (k: KafkaBuilder): KafkaBuilder => k.retryTopics({ attempts: 2 })

      expect(await startError('b-ten', tiers)).toBeInstanceOf(ErrKafkaInvalidOption)
      expect(await startError('b-retry-retry', tiers)).toBeUndefined()
    })
  })
})
