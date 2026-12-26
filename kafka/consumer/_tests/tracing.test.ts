import { AsyncLocalStorage } from 'node:async_hooks'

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
import type { KafkaRecordEvent } from '../../observability/observability.js'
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

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close()
  }
})

async function boot(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  seed?: (broker: FakeBroker) => void,
) {
  // The topics each send went to, and the context it was made in.
  const sends: Array<{ topics: string[]; store: string | undefined }> = []
  trCalls = 0
  trSeen = []
  trSend = false
  trStarted = deferred()
  trHeld = Promise.resolve()
  trThrown = []
  const broker = new FakeBroker({
    sendError: message => {
      sends.push({ topics: [message.topic], store: correlation.getStore() })
      return undefined
    },
  })
  seed?.(broker)
  const rec = new RecordingLogger()
  const app = createApplication({ profiles: [profile], logger: rec }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  apps.push(app)
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
  // The fields of each warning this instance wrote, not of the application's own; of an error, its type.
  const warns = () =>
    rec
      .at('warn')
      .filter(record => record.bindings.name === 'kafka')
      .map(({ fields }) => ('err' in fields ? { ...fields, err: (fields.err as { type: string }).type } : fields))
  return { broker, engine, warns, sends }
}

// Runs every pending microtask chain, and the unhandled-rejection check that follows them.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

type Wrapper = Parameters<KafkaBuilder['wrap']>[0]

const committedOffsets = (broker: FakeBroker, topic: string) =>
  broker.committed.filter(m => m.topic === topic).map(m => m.offset)

// --- tests -----------------------------------------------------------------------------------------------------

describe('builder wrap', () => {
  it('runs the listener and its sends inside the context the wrap enters', async () => {
    const wrapper: Wrapper = (event, fn) => correlation.run(`id-${event.offset}`, fn)
    const { broker, sends } = await boot('tr-basic', k => k.wrap(wrapper))
    trSend = true

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    await broker.committedOn('tr-basic', 1)

    expect(trSeen).toEqual(['id-0'])
    expect(sends).toEqual([{ topics: ['tr-out'], store: 'id-0' }])
    expect(correlation.getStore()).toBe(undefined)
  })

  it('runs a retry-topic forward inside the context the wrap enters', async () => {
    const wrapper: Wrapper = (event, fn) => correlation.run(`${event.topic}@${event.offset}`, fn)
    const { broker, sends } = await boot('tr-retry', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-retry', value: 'r0' })
    await broker.committedOn('tr-retry-tr-rg-retry-0', 1)

    expect(sends).toEqual([{ topics: ['tr-retry-tr-rg-retry-0'], store: 'tr-retry@0' }])
    expect(trSeen).toEqual(['tr-retry@0', 'tr-retry-tr-rg-retry-0@0'])
  })

  it('does not call the wrap for a record a join revoked before it was dispatched', async () => {
    const wrapped: Array<[number, bigint]> = []
    const last = deferred<void>()
    const wrapper: Wrapper = (event, fn) => {
      wrapped.push([event.partition, event.offset])
      if (event.partition === 1) {
        last.resolve()
      }
      return fn()
    }
    const { broker } = await boot('tr-basic', k => k.wrap(wrapper))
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
    await last.promise

    expect(wrapped).toEqual([
      [0, 0n],
      [1, 0n],
    ])
  })

  it("hands the wrap the delivery's rejection when a strategy lets the listener's error escape", async () => {
    const outcomes: unknown[] = []
    const wrapper: Wrapper = (_event, fn) => {
      const delivery = fn()
      Promise.resolve(delivery).catch(error => outcomes.push(error))
      return delivery
    }
    const { broker, engine } = await boot('tr-throw', k =>
      k.wrap(wrapper).retryStrategy({ topics: () => [], dispatch: delivery => delivery.invoke() }),
    )
    const failed = deferred<unknown>()
    engine.on('error', payload => failed.resolve(payload.error))

    broker.produce({ topic: 'tr-throw', value: 'r0' })
    const error = await failed.promise

    expect(trThrown).toHaveLength(1)
    expect(error).toBe(trThrown[0])
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toBe(trThrown[0])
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

  it('reports a faulty wrap once, whether it throws or does not call fn', async () => {
    let calls = 0
    const wrapper: Wrapper = () => {
      calls++
      if (calls === 1) {
        throw new ErrRunner('first record')
      }
      return undefined as never
    }
    const { broker, warns } = await boot('tr-basic', k => k.wrap(wrapper))

    broker.produce({ topic: 'tr-basic', value: 'r0' })
    broker.produce({ topic: 'tr-basic', value: 'r1' })
    await broker.committedOn('tr-basic', 2)

    expect(trCalls).toBe(2)
    expect(committedOffsets(broker, 'tr-basic')).toEqual([0n, 1n])
    expect(warns()).toEqual([{ err: 'ErrRunner' }])
  })

  const misbehavingWraps: Array<{ name: string; wrapper: Wrapper; logged?: Record<string, unknown> }> = [
    {
      name: 'throws synchronously',
      wrapper: (() => {
        throw new ErrRunner('before')
      }) as never,
      logged: { err: 'ErrRunner' },
    },
    { name: 'returns without calling fn', wrapper: (() => undefined) as never, logged: {} },
    {
      name: 'is async and rejects before calling fn',
      wrapper: (async () => {
        throw new ErrRunner('async before')
      }) as never,
      logged: {},
    },
    {
      name: 'calls fn twice',
      wrapper: (_event, fn) => {
        void fn()
        return fn()
      },
    },
    {
      name: 'is async and rejects after calling fn',
      wrapper: (async (_event: unknown, fn: () => unknown) => {
        await fn()
        throw new ErrRunner('async after')
      }) as never,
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
      expect(booted.warns()).toEqual(logged === undefined ? [] : [logged])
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
