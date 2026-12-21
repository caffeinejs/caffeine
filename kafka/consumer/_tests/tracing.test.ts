import { AsyncLocalStorage } from 'node:async_hooks'
import { tracingChannel, type TracingChannelSubscribers } from 'node:diagnostics_channel'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import {
  KAFKA_CHANNELS,
  type KafkaDeliveryRunner,
  type KafkaHandleContext,
  type KafkaRecordEvent,
  type KafkaSendContext,
} from '../../observability/observability.js'
import { retryTopics } from '../../retry/retry.js'
import { IKafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'
import type { KafkaContext } from '../context.js'

class ErrListener extends Error {
  override name = 'ErrListener'
}
class ErrRunner extends Error {
  override name = 'ErrRunner'
}

const handleChannel = tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle)
const sendChannel = tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send)
const correlation = new AsyncLocalStorage<string>()

// --- handlers (module scope; each test resets the state it uses) -----------------------------------------------

let trCalls = 0
let trSeen: Array<string | undefined> = []
let trSend = false
let trStarted = deferred<void>()
let trHeld: Promise<void> = Promise.resolve()

@KafkaHandler()
@Profile('tr-basic')
class BasicConsumer {
  @KafkaListener({ topics: 'tr-basic', groupID: 'tr-g' })
  @KafkaParams(k => [k.context()])
  async on(ctx: KafkaContext): Promise<void> {
    trCalls++
    trSeen.push(correlation.getStore())
    if (trSend) {
      await ctx.send('tr-out', 'x')
    }
    trStarted.resolve()
    await trHeld
  }
}

@KafkaHandler()
@Profile('tr-retry')
class RetryConsumer {
  @KafkaListener({ topics: 'tr-retry', groupID: 'tr-rg' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  @KafkaParams(k => [k.context()])
  on(ctx: KafkaContext): void {
    trSeen.push(correlation.getStore())
    if (ctx.attempt === 1) {
      throw new ErrListener('first attempt fails')
    }
  }
}

let trThrown: unknown[] = []

// One listener of three records a batch.
@KafkaHandler()
@Profile('tr-batch')
class BatchConsumer {
  @KafkaListener({ topics: 'tr-batch', groupID: 'tr-bg', batch: 3 })
  on(): void {
    trSeen.push(correlation.getStore())
    trStarted.resolve()
  }
}

@KafkaHandler()
@Profile('tr-throw')
class ThrowingConsumer {
  @KafkaListener({ topics: 'tr-throw', groupID: 'tr-tg' })
  on(): void {
    const error = new ErrListener('always fails')
    trThrown.push(error)
    throw error
  }
}

// --- helpers ---------------------------------------------------------------------------------------------------

const apps: Array<{ close(): Promise<void> }> = []
const unsubscribes: Array<() => void> = []

afterEach(async () => {
  for (const unsubscribe of unsubscribes.splice(0)) {
    unsubscribe()
  }
  for (const app of apps.splice(0)) {
    await app.close()
  }
})

function subscribe<C extends object>(
  channel: ReturnType<typeof tracingChannel<C>>,
  handlers: Partial<TracingChannelSubscribers<C>>,
): void {
  channel.subscribe(handlers as TracingChannelSubscribers<C>)
  unsubscribes.push(() => channel.unsubscribe(handlers as TracingChannelSubscribers<C>))
}

async function boot(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  seed?: (broker: FakeBroker) => void,
) {
  trCalls = 0
  trSeen = []
  trSend = false
  trStarted = deferred()
  trHeld = Promise.resolve()
  trThrown = []
  const broker = new FakeBroker()
  seed?.(broker)
  const rec = new RecordingLogger()
  const app = createApplication({ profiles: [profile], logger: rec }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  apps.push(app)
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
  // The warnings this instance wrote, not the application's own.
  const warns = () => rec.at('warn').filter(record => record.bindings.name === 'kafka')
  return { broker, engine, warns }
}

// Runs every pending microtask chain, and the unhandled-rejection check that follows them.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

type Wrapper = Parameters<KafkaBuilder['wrap']>[0]

const committedOffsets = (broker: FakeBroker, topic: string) =>
  broker.committed.filter(m => m.topic === topic).map(m => m.offset)

// --- tests -----------------------------------------------------------------------------------------------------

describe('handle channel', () => {
  it('publishes one handle per delivery, with the record coordinates enumerable and the record itself not', async () => {
    const started: KafkaHandleContext[] = []
    const keys: string[][] = []
    subscribe(handleChannel, {
      start: ctx => {
        started.push(ctx)
        keys.push(Object.keys(ctx))
      },
    })
    const { broker } = await boot('tr-basic')

    broker.produce({ topic: 'tr-basic', key: 'k0', value: 'v0' })
    broker.produce({ topic: 'tr-basic', key: 'k1', value: 'v1' })
    await broker.committedOn('tr-basic', 2)

    expect(started).toHaveLength(2)
    expect(keys).toEqual([
      ['instance', 'groupID', 'topic', 'partition', 'offset', 'wrap'],
      ['instance', 'groupID', 'topic', 'partition', 'offset', 'wrap'],
    ])
    const { instance, groupID, topic, partition, offset } = started[0]!
    expect({ instance, groupID, topic, partition, offset }).toStrictEqual({
      instance: 'default',
      groupID: 'tr-g',
      topic: 'tr-basic',
      partition: 0,
      offset: 0n,
    })
    expect(started.map(ctx => ctx.offset)).toEqual([0n, 1n])
    expect(started.map(ctx => ctx.record.value)).toEqual(['v0', 'v1'])
    expect(trCalls).toBe(2)
  })

  it('publishes no handle for a record a join revoked before it was dispatched', async () => {
    const started: KafkaHandleContext[] = []
    const ended = { count: 0, latch: deferred<void>() }
    subscribe(handleChannel, {
      start: ctx => started.push(ctx),
      asyncEnd: () => {
        ended.count++
        if (ended.count === 2) {
          ended.latch.resolve()
        }
      },
    })
    const { broker } = await boot('tr-basic')
    const held = deferred<void>()
    trHeld = held.promise

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await trStarted.promise
    // Queued behind r0 on partition 0, then revoked with it.
    broker.produce({ topic: 'tr-basic', value: 'r1' })
    await broker.deliveredTo('tr-basic', 2)
    broker.rejoin('tr-g', { generationId: 2, assignments: [{ topic: 'tr-basic', partitions: [1] }] })
    held.resolve()
    broker.produce({ topic: 'tr-basic', partition: 1, value: 'r2' })
    await ended.latch.promise

    expect(started.map(ctx => [ctx.partition, ctx.offset])).toEqual([
      [0, 0n],
      [1, 0n],
    ])
    expect(trCalls).toBe(2)
  })

  it('runs the listener and its sends inside the context a wrap runner enters', async () => {
    const sendStarts: Array<{ topics: string[]; store: string | undefined }> = []
    subscribe(handleChannel, { start: ctx => ctx.wrap(fn => correlation.run(`id-${ctx.offset}`, fn)) })
    subscribe(sendChannel, {
      start: ctx => sendStarts.push({ topics: ctx.records.map(r => r.topic), store: correlation.getStore() }),
    })
    const { broker } = await boot('tr-basic')
    trSend = true

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(trSeen).toEqual(['id-0'])
    expect(sendStarts).toEqual([{ topics: ['tr-out'], store: 'id-0' }])
    expect(correlation.getStore()).toBe(undefined)
  })

  it('runs a retry-topic forward inside the context a wrap runner enters', async () => {
    const sendStarts: Array<{ topics: string[]; store: string | undefined }> = []
    subscribe(handleChannel, { start: ctx => ctx.wrap(fn => correlation.run(`${ctx.topic}@${ctx.offset}`, fn)) })
    subscribe(sendChannel, {
      start: ctx => sendStarts.push({ topics: ctx.records.map(r => r.topic), store: correlation.getStore() }),
    })
    const { broker } = await boot('tr-retry')

    broker.produce({ topic: 'tr-retry', value: 'r0' })
    await broker.committedOn('tr-retry-tr-rg-retry-0', 1)

    expect(sendStarts).toEqual([{ topics: ['tr-retry-tr-rg-retry-0'], store: 'tr-retry@0' }])
    expect(trSeen).toEqual(['tr-retry@0', 'tr-retry-tr-rg-retry-0@0'])
  })

  it('nests the runners of several subscribers, the first subscribed outermost', async () => {
    const outer = new AsyncLocalStorage<string>()
    const entered: string[] = []
    subscribe(handleChannel, {
      start: ctx =>
        ctx.wrap(fn => {
          entered.push('first')
          return outer.run('first', fn)
        }),
    })
    subscribe(handleChannel, {
      start: ctx =>
        ctx.wrap(fn => {
          entered.push(`second inside ${outer.getStore()}`)
          return correlation.run('second', fn)
        }),
    })
    const { broker } = await boot('tr-basic')

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(entered).toEqual(['first', 'second inside first'])
    expect(trSeen).toEqual(['second'])
  })

  const misbehaving: Array<{ name: string; runners: () => KafkaDeliveryRunner[]; warns: number }> = [
    {
      name: 'throws before calling fn',
      runners: () => [
        () => {
          throw new ErrRunner('before')
        },
      ],
      warns: 1,
    },
    { name: 'never calls fn', runners: () => [() => undefined as never], warns: 1 },
    {
      name: 'calls fn twice',
      runners: () => [
        fn => {
          void fn()
          return fn()
        },
      ],
      warns: 0,
    },
    {
      name: 'is async and rejects before calling fn',
      runners: () => [
        (async () => {
          throw new ErrRunner('async before')
        }) as never,
      ],
      warns: 1,
    },
    {
      name: 'is async and rejects after calling fn',
      runners: () => [
        (async (fn: () => unknown) => {
          await fn()
          throw new ErrRunner('async after')
        }) as never,
      ],
      warns: 0,
    },
    {
      name: 'is an inner runner whose rejected promise its outer runner drops',
      runners: () => [
        fn => {
          void fn()
          return undefined as never
        },
        fn => {
          void fn()
          return Promise.reject(new ErrRunner('dropped')) as never
        },
      ],
      warns: 0,
    },
  ]

  it.each(misbehaving)('delivers the record exactly once when a runner $name', async ({ runners, warns }) => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      subscribe(handleChannel, {
        start: ctx => {
          for (const runner of runners()) {
            ctx.wrap(runner)
          }
        },
      })
      const booted = await boot('tr-basic')

      booted.broker.produce({ topic: 'tr-basic', value: 'r0' })
      await booted.broker.committedOn('tr-basic', 1)
      await flush()
      await flush()

      expect(trCalls).toBe(1)
      expect(committedOffsets(booted.broker, 'tr-basic')).toEqual([0n])
      expect(rejections).toEqual([])
      expect(booted.warns()).toHaveLength(warns)
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('runs an inner runner once when its outer runner calls next twice', async () => {
    let inner = 0
    subscribe(handleChannel, {
      start: ctx => {
        ctx.wrap(fn => {
          void fn()
          return fn()
        })
        ctx.wrap(fn => {
          inner++
          return fn()
        })
      },
    })
    const { broker, warns } = await boot('tr-basic')

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(inner).toBe(1)
    expect(trCalls).toBe(1)
    expect(warns()).toEqual([])
  })

  it('warns once per engine across runners that throw and runners that never call fn', async () => {
    let records = 0
    subscribe(handleChannel, {
      start: ctx =>
        ctx.wrap(() => {
          records++
          if (records === 1) {
            throw new ErrRunner('first record')
          }
          return undefined as never
        }),
    })
    const { broker, warns } = await boot('tr-basic')

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    broker.produce({ topic: 'tr-basic', value: 'r1' })
    await broker.committedOn('tr-basic', 2)

    expect(records).toBe(2)
    expect(trCalls).toBe(2)
    expect(warns()).toHaveLength(1)
    expect(warns()[0]!.fields).toStrictEqual({ err: { type: 'ErrRunner', message: 'first record' } })
  })

  it('ignores a wrap called after start', async () => {
    let calls = 0
    const runner: KafkaDeliveryRunner = fn => {
      calls++
      return fn()
    }
    subscribe(handleChannel, { asyncEnd: ctx => ctx.wrap(runner) })
    const { broker } = await boot('tr-basic')

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    broker.produce({ topic: 'tr-basic', value: 'r1' })
    await broker.committedOn('tr-basic', 2)

    expect(calls).toBe(0)
    expect(trCalls).toBe(2)
  })

  it('sets the listener error on the handle context when a strategy lets it escape the delivery', async () => {
    const ended: KafkaHandleContext[] = []
    subscribe(handleChannel, { asyncEnd: ctx => ended.push(ctx) })
    const { broker, engine } = await boot('tr-throw', k =>
      k.retryStrategy({ topics: () => [], dispatch: delivery => delivery.invoke() }),
    )
    const failed = deferred<unknown>()
    engine.on('error', payload => failed.resolve(payload.error))

    broker.produce({ topic: 'tr-throw', value: 'r0' })
    const error = await failed.promise

    expect(trThrown).toHaveLength(1)
    expect(error).toBe(trThrown[0])
    expect(ended).toHaveLength(1)
    expect(ended[0]!.error).toBe(trThrown[0])
  })
})

describe('builder wrap', () => {
  it('runs the listener and its sends inside the context the wrap enters, with no handle subscriber', async () => {
    const wrapper: Wrapper = (event, fn) => correlation.run(`id-${event.offset}`, fn)
    const sendStores: Array<string | undefined> = []
    subscribe(sendChannel, { start: () => sendStores.push(correlation.getStore()) })
    const { broker } = await boot('tr-basic', k => k.wrap(wrapper))
    trSend = true

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(trSeen).toEqual(['id-0'])
    expect(sendStores).toEqual(['id-0'])
    expect(correlation.getStore()).toBe(undefined)
  })

  it('hands the wrap the record event, with the record not enumerable', async () => {
    let event: KafkaRecordEvent | undefined
    const wrapper: Wrapper = (received, fn) => {
      event = received
      return fn()
    }
    const { broker } = await boot('tr-basic', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(event!.instance).toBe('default')
    expect(event!.groupID).toBe('tr-g')
    expect(event!.topic).toBe('tr-basic')
    expect(event!.partition).toBe(0)
    expect(event!.offset).toBe(0n)
    expect(event!.records).toHaveLength(1)
    expect(event!.records[0]).toBe(event!.record)
    expect(Object.keys(event!)).toEqual(['instance', 'groupID', 'topic', 'partition', 'offset'])
  })

  it('hands the wrap the same enumerable keys when a handle subscriber is present', async () => {
    let event: KafkaRecordEvent | undefined
    const wrapper: Wrapper = (received, fn) => {
      event = received
      return fn()
    }
    subscribe(handleChannel, { start: () => undefined })
    const { broker } = await boot('tr-basic', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(Object.keys(event!)).toEqual(['instance', 'groupID', 'topic', 'partition', 'offset'])
  })

  it('runs inside the runners of handle subscribers', async () => {
    const outer = new AsyncLocalStorage<string>()
    const outerSeen: Array<string | undefined> = []
    const wrapper: Wrapper = (_event, fn) => {
      outerSeen.push(outer.getStore())
      return correlation.run('app', fn)
    }
    subscribe(handleChannel, { start: ctx => ctx.wrap(fn => outer.run('span', fn)) })
    const { broker } = await boot('tr-basic', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(outerSeen).toEqual(['span'])
    expect(trSeen).toEqual(['app'])
  })

  it("still runs the wrap when a handle subscriber's runner throws, and reports each once", async () => {
    const wrapper: Wrapper = (_event, fn) => correlation.run('app', fn)
    subscribe(handleChannel, {
      start: ctx =>
        ctx.wrap(() => {
          throw new ErrRunner('subscriber')
        }),
    })
    const { broker, warns } = await boot('tr-basic', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(trSeen).toEqual(['app'])
    expect(trCalls).toBe(1)
    expect(warns()).toHaveLength(1)
  })

  it('reports a faulty wrap once, also after a faulty subscriber runner was reported', async () => {
    const wrapper: Wrapper = () => undefined as never
    subscribe(handleChannel, {
      start: ctx =>
        ctx.wrap(() => {
          throw new ErrRunner('subscriber')
        }),
    })
    const { broker, warns } = await boot('tr-basic', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    broker.produce({ topic: 'tr-basic', value: 'r1' })
    await broker.committedOn('tr-basic', 2)

    expect(trCalls).toBe(2)
    expect(committedOffsets(broker, 'tr-basic')).toEqual([0n, 1n])
    expect(warns()).toHaveLength(2)
  })

  const misbehavingWraps: Array<{ name: string; wrapper: Wrapper; logged: Record<string, unknown> }> = [
    {
      name: 'throws synchronously',
      wrapper: (() => {
        throw new ErrRunner('before')
      }) as never,
      logged: { err: { type: 'ErrRunner', message: 'before' } },
    },
    { name: 'returns without calling fn', wrapper: (() => undefined) as never, logged: {} },
    {
      name: 'is async and rejects before calling fn',
      wrapper: (async () => {
        throw new ErrRunner('async before')
      }) as never,
      logged: {},
    },
  ]

  it.each(misbehavingWraps)('delivers the record exactly once when the wrap $name', async ({ wrapper, logged }) => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const booted = await boot('tr-basic', k => k.wrap(wrapper))

      booted.broker.produce({ topic: 'tr-basic', value: 'r0' })
      await booted.broker.committedOn('tr-basic', 1)
      await flush()
      await flush()

      expect(trCalls).toBe(1)
      expect(committedOffsets(booted.broker, 'tr-basic')).toEqual([0n])
      expect(rejections).toEqual([])
      expect(booted.warns().map(record => record.fields)).toEqual([logged])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('runs one batch inside the wrap once, with every record of the batch', async () => {
    const events: KafkaRecordEvent[] = []
    const wrapper: Wrapper = (event, fn) => {
      events.push(event)
      return correlation.run('batch', fn)
    }
    await boot(
      'tr-batch',
      k => k.wrap(wrapper),
      broker => {
        for (const value of ['b0', 'b1', 'b2']) {
          broker.produce({ topic: 'tr-batch', value })
        }
      },
    )

    await trStarted.promise

    expect(events).toHaveLength(1)
    expect(events[0]!.records.map(record => record.value)).toEqual(['b0', 'b1', 'b2'])
    expect(trSeen).toEqual(['batch'])
  })
})
