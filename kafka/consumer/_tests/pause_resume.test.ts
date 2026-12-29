import { AsyncLocalStorage } from 'node:async_hooks'

import { createApplication } from '@caffeinejs/application'
import { $i, Profile, type Provider } from '@caffeinejs/di'
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import { ErrKafkaUnknownGroup } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import { retryTopics } from '../../retry/retry.js'
import { RetryHeaders } from '../../symbols.js'
import { KafkaListenerContainer } from '../consumer.js'
import type { KafkaContext } from '../context.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

/** What the listeners of this file were handed, and the records a test holds inside them. */
class Journal {
  readonly #values: unknown[] = []
  readonly #holds = new Map<unknown, Record<'started' | 'held', ReturnType<typeof deferred<void>>>>()
  #waits: Array<() => void> = []

  get values(): readonly unknown[] {
    return [...this.#values]
  }

  /** Keeps the listener busy with `value` until `release()`, or until the test finishes. */
  hold(value: unknown, { onTestFinished }: TestContext) {
    const hold = { started: deferred<void>(), held: deferred<void>() }
    this.#holds.set(value, hold)
    onTestFinished(() => hold.held.resolve())
    return { started: hold.started.promise, release: () => hold.held.resolve() }
  }

  async handle(value: unknown): Promise<void> {
    this.#values.push(value)
    for (const check of this.#waits) {
      check()
    }
    const hold = this.#holds.get(value)
    hold?.started.resolve()
    await hold?.held.promise
  }

  /** Resolves once the listeners were handed `count` values. */
  async received(count: number): Promise<readonly unknown[]> {
    const { promise, resolve } = deferred<void>()
    const check = (): void => {
      if (this.#values.length >= count) {
        resolve()
      }
    }
    this.#waits.push(check)
    check()
    await promise
    return this.values
  }
}

let journal: Journal
const store = new AsyncLocalStorage<string>()
let stores: Array<string | undefined>

@KafkaHandler()
@Profile('pr-main')
class MainConsumer {
  @KafkaListener({ topics: 'pr-main', groupID: 'pr-main' })
  async onMain(message: KafkaMessage): Promise<void> {
    stores.push(store.getStore())
    await journal.handle(message.value)
  }

  @KafkaListener({ topics: 'pr-other', groupID: 'pr-other' })
  async onOther(message: KafkaMessage): Promise<void> {
    await journal.handle(message.value)
  }
}

@KafkaHandler()
@Profile('pr-default')
class DefaultGroupConsumer {
  @KafkaListener({ topics: 'pr-default' })
  async on(message: KafkaMessage): Promise<void> {
    await journal.handle(message.value)
  }
}

@KafkaHandler([KafkaListenerContainer])
@Profile('pr-constructor')
class PausedFromConstructorConsumer {
  constructor(engine: KafkaListenerContainer) {
    engine.pause('pr-constructor')
  }

  @KafkaListener({ topics: 'pr-constructor', groupID: 'pr-constructor' })
  async on(message: KafkaMessage): Promise<void> {
    await journal.handle(message.value)
  }
}

@KafkaHandler()
@Profile('pr-batch')
class BatchConsumer {
  @KafkaListener({ topics: 'pr-batch', groupID: 'pr-batch', batch: 2 })
  async on(messages: KafkaMessage[]): Promise<void> {
    await journal.handle(messages.map(message => message.value).join('+'))
  }
}

// Pauses its own group from inside a delivery, as a listener that finds its dependency down would.
let pauseWhen: (ctx: KafkaContext) => boolean

@KafkaHandler([$i.provide(KafkaListenerContainer)])
@Profile('pr-retry')
class RetryConsumer {
  readonly #container: Provider<KafkaListenerContainer>

  constructor(container: Provider<KafkaListenerContainer>) {
    this.#container = container
  }

  @KafkaListener({ topics: 'pr-retry', groupID: 'pr-retry' })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }))
  @KafkaParams(k => [k.context()])
  on(ctx: KafkaContext): Promise<void> {
    if (pauseWhen(ctx)) {
      this.#container.get().pause(ctx.groupID)
    }
    if (ctx.value === 'fails' && ctx.attempt === 1) {
      throw new ErrBoom('first attempt')
    }
    return journal.handle(`${ctx.value as string}#${ctx.attempt}`)
  }
}

const RETRY_TOPIC = 'pr-retry-pr-retry-retry-0'

// Both run before the next record starts, when a record cannot be deserialized.
const failureHooks = ['onFailure', 'recoverer'] as const

/** A value deserializer that fails on `bad`. */
function refuseBad(data?: Buffer): string {
  if (String(data) === 'bad') {
    throw new ErrBoom('not a value')
  }
  return String(data)
}

// Runs every pending microtask chain and batch start; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

async function boot(
  { onTestFinished }: TestContext,
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  options: FakeBrokerOptions = {},
) {
  const broker = new FakeBroker(options)
  const log = new RecordingLogger()
  const app = createApplication({ profiles: [profile], logger: log }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b:9092').groupID('pr-instance'))),
  )
  onTestFinished(() => app.close())
  await app.bootstrap()
  const engine = app.container.get(KafkaListenerContainer)
  const produce = (topic: string, ...values: string[]): void => {
    for (const value of values) {
      broker.produce({ topic, value })
    }
  }
  /** The values the streams handed to the engine from `topic`, handled or not. */
  const fetched = (topic: string): unknown[] => broker.delivered.filter(m => m.topic === topic).map(m => m.value)
  return { app, broker, engine, log, produce, fetched }
}

async function run(...args: Parameters<typeof boot>) {
  const booted = await boot(...args)
  await booted.app.run()
  return booted
}

describe('pausing a consumer group', () => {
  beforeEach(() => {
    journal = new Journal()
    stores = []
    pauseWhen = () => false
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts none of the records it already read, and commits the one that was running', async context => {
    const { broker, engine, produce } = await run(context, 'pr-main')
    const a = journal.hold('a', context)
    produce('pr-main', 'a', 'b', 'c')
    await a.started
    await broker.deliveredTo('pr-main', 3)

    engine.pause('pr-main')
    a.release()
    await broker.committedOn('pr-main', 1)
    await flush()

    expect(journal.values).toEqual(['a'])

    engine.resume('pr-main')

    expect(await journal.received(3)).toEqual(['a', 'b', 'c'])
  })

  it('fetches nothing while paused, and takes what was produced meanwhile once resumed', async context => {
    const { engine, produce, fetched } = await run(context, 'pr-main')
    engine.pause('pr-main')

    produce('pr-main', 'a', 'b')
    await flush()

    expect(fetched('pr-main')).toEqual([])

    engine.resume('pr-main')

    expect(await journal.received(2)).toEqual(['a', 'b'])
  })

  it('leaves the other groups of the instance consuming', async context => {
    const { engine, produce } = await run(context, 'pr-main')
    engine.pause('pr-main')

    produce('pr-main', 'a')
    produce('pr-other', 'o')

    expect(await journal.received(1)).toEqual(['o'])
  })

  it('starts no further batch of a batch listener', async context => {
    const { broker, engine, produce } = await run(context, 'pr-batch')
    const first = journal.hold('a+b', context)
    produce('pr-batch', 'a', 'b', 'c', 'd')
    await first.started
    await broker.deliveredTo('pr-batch', 4)

    engine.pause('pr-batch')
    first.release()
    await broker.committedOn('pr-batch', 1)
    await flush()

    expect(journal.values).toEqual(['a+b'])

    engine.resume('pr-batch')

    expect(await journal.received(2)).toEqual(['a+b', 'c+d'])
  })

  it('holds back a batch that was about to start', async context => {
    const { broker, engine, produce } = await run(context, 'pr-batch')
    produce('pr-batch', 'a', 'b')
    // The engine read both and starts their batch on the next turn of the event loop.
    await broker.deliveredTo('pr-batch', 2)

    engine.pause('pr-batch')
    await flush()
    await flush()

    expect(journal.values).toEqual([])

    engine.resume('pr-batch')

    expect(await journal.received(1)).toEqual(['a+b'])
  })

  it('starts none of the retry records it already read', async context => {
    const { broker, engine } = await run(context, 'pr-retry')
    const first = journal.hold('r1#2', context)
    for (const value of ['r1', 'r2']) {
      broker.produce({ topic: RETRY_TOPIC, value, headers: { [RetryHeaders.ATTEMPT]: '2' } })
    }
    await first.started
    await broker.deliveredTo(RETRY_TOPIC, 2)

    engine.pause('pr-retry')
    first.release()
    await broker.committedOn(RETRY_TOPIC, 1)
    await flush()

    expect(journal.values).toEqual(['r1#2'])

    engine.resume('pr-retry')

    expect(await journal.received(2)).toEqual(['r1#2', 'r2#2'])
  })

  it("pauses the group's retry topics too, since they call the same listener", async context => {
    const { broker, produce, engine, fetched } = await run(context, 'pr-retry')
    pauseWhen = ctx => ctx.attempt === 1

    produce('pr-retry', 'fails')
    await broker.sentTo(RETRY_TOPIC, 1)
    await flush()

    expect(fetched(RETRY_TOPIC)).toEqual([])

    engine.resume('pr-retry')

    expect(await journal.received(1)).toEqual(['fails#2'])
  })

  it('holds when the first record of a resumed group pauses it again', async context => {
    const { broker, produce, engine, fetched } = await run(context, 'pr-retry')
    const a = journal.hold('a#1', context)
    produce('pr-retry', 'a', 'b')
    await a.started
    await broker.deliveredTo('pr-retry', 2)
    engine.pause('pr-retry')
    a.release()
    await broker.committedOn('pr-retry', 1)
    await flush()

    pauseWhen = ctx => ctx.value === 'b'
    engine.resume('pr-retry')
    await journal.received(2)
    produce(RETRY_TOPIC, 'r')
    await flush()

    expect(fetched(RETRY_TOPIC)).toEqual([])
  })

  it('holds for every topic of the group when a failure hook pauses it again during the resume', async context => {
    let paused = false
    const { broker, produce, engine, fetched } = await run(
      context,
      'pr-retry',
      k =>
        k.deserializers({ value: refuseBad }).onFailure(() => {
          paused = true
          engine.pause('pr-retry')
        }),
      { applyDeserializers: true },
    )
    const a = journal.hold('a#1', context)
    produce('pr-retry', 'a', 'bad')
    await a.started
    await broker.deliveredTo('pr-retry', 2)
    engine.pause('pr-retry')
    a.release()
    await broker.committedOn('pr-retry', 1)
    await flush()

    engine.resume('pr-retry')
    await broker.committedOn('pr-retry', 2)
    produce(RETRY_TOPIC, 'r')
    await flush()

    expect(paused).toBe(true)
    expect(fetched(RETRY_TOPIC)).toEqual([])
  })

  it.for(failureHooks)('starts no record of another partition once %s pauses the group', async (hook, context) => {
    const { broker, engine } = await run(
      context,
      'pr-main',
      k => k.deserializers({ value: refuseBad })[hook](() => engine.pause('pr-main')),
      { applyDeserializers: true },
    )
    const a = journal.hold('a', context)
    const b = journal.hold('b', context)
    broker.produce({ topic: 'pr-main', value: 'a', partition: 0 })
    broker.produce({ topic: 'pr-main', value: 'b', partition: 1 })
    await Promise.all([a.started, b.started])
    broker.produce({ topic: 'pr-main', value: 'bad', partition: 0 })
    broker.produce({ topic: 'pr-main', value: 'c', partition: 1 })
    await broker.deliveredTo('pr-main', 4)
    engine.pause('pr-main')
    a.release()
    b.release()
    await broker.committedOn('pr-main', 2)
    await flush()

    // Both partitions have a record ready: the hook of the first one pauses the group again.
    engine.resume('pr-main')
    await broker.committedOn('pr-main', 3)
    await flush()

    expect(journal.values).toEqual(['a', 'b'])

    engine.resume('pr-main')

    expect(await journal.received(3)).toEqual(['a', 'b', 'c'])
  })

  it.for(failureHooks)('starts no batch of another partition once %s pauses the group', async (hook, context) => {
    const { broker, engine } = await run(
      context,
      'pr-batch',
      k => k.deserializers({ value: refuseBad })[hook](() => engine.pause('pr-batch')),
      { applyDeserializers: true },
    )
    const produce = (partition: number, ...values: string[]): void => {
      for (const value of values) {
        broker.produce({ topic: 'pr-batch', value, partition })
      }
    }
    const first = journal.hold('a+b', context)
    const second = journal.hold('c+d', context)
    produce(0, 'a', 'b')
    produce(1, 'c', 'd')
    await Promise.all([first.started, second.started])
    produce(0, 'bad', 'e')
    produce(1, 'f', 'g')
    await broker.deliveredTo('pr-batch', 8)
    engine.pause('pr-batch')
    first.release()
    second.release()
    await broker.committedOn('pr-batch', 2)
    await flush()

    engine.resume('pr-batch')
    await journal.received(3)
    await flush()
    await flush()

    // The batch of the bad record had started, so the rest of it is handed over.
    expect(journal.values).toEqual(['a+b', 'c+d', 'e'])

    engine.resume('pr-batch')

    expect(await journal.received(4)).toEqual(['a+b', 'c+d', 'e', 'f+g'])
  })

  it('may be asked for before the application runs', async context => {
    const { app, engine, produce, fetched } = await boot(context, 'pr-main')
    engine.pause('pr-main')
    produce('pr-main', 'a')
    await app.run()
    await flush()
    produce('pr-main', 'b')
    await flush()

    expect(journal.values).toEqual([])
    expect(fetched('pr-main')).not.toContain('b')

    engine.resume('pr-main')

    expect(await journal.received(2)).toEqual(['a', 'b'])
  })

  it('may be asked for by a handler as it is constructed', async context => {
    const { app, engine, produce } = await boot(context, 'pr-constructor')
    await app.run()
    produce('pr-constructor', 'a')
    await flush()
    expect(journal.values).toEqual([])

    engine.resume('pr-constructor')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('may be ended while the consumer is still opening', async context => {
    const gate = deferred<void>()
    const { app, broker, engine, produce } = await boot(context, 'pr-main', k => k, {
      consumeGate: () => gate.promise,
    })
    engine.pause('pr-main')
    const running = app.run()
    await broker.consumesOf('pr-main', 1)

    engine.resume('pr-main')
    gate.resolve()
    await running
    produce('pr-main', 'a')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('holds when the consumer reopens after a failure', async context => {
    const { broker, engine, produce, fetched } = await run(context, 'pr-main')
    engine.pause('pr-main')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.failStream('pr-main', new ErrBoom('the stream broke'))
    await flush()
    await vi.advanceTimersByTimeAsync(1_000)
    await broker.consumesOf('pr-main', 2)
    await flush()
    vi.useRealTimers()
    produce('pr-main', 'a')
    await flush()

    expect(engine.status()).toBe('running')
    expect(fetched('pr-main')).toEqual([])

    engine.resume('pr-main')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('holds when the container stops and starts again', async context => {
    const { engine, produce, fetched } = await run(context, 'pr-main')
    engine.pause('pr-main')
    await engine.stop()
    await engine.start()

    produce('pr-main', 'a')
    await flush()

    expect(fetched('pr-main')).toEqual([])

    engine.resume('pr-main')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('holds through a rebalance in which the library resumed the stream', async context => {
    const { broker, engine, produce, fetched } = await run(context, 'pr-main')
    engine.pause('pr-main')

    // A cooperative rebalance resumes the streams of the topics it revokes, then reports it, in one tick.
    broker.streams.find(s => s.groupID === 'pr-main')!.resume()
    broker.fireEvent('consumer:group:rebalance', 'pr-main')
    produce('pr-main', 'a')
    await flush()

    expect(fetched('pr-main')).toEqual([])

    engine.resume('pr-main')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('holds through a rebalance of the consumer protocol, which resumed the stream before the new assignment', async context => {
    const { broker, engine, produce, fetched } = await run(context, 'pr-main', k =>
      k.consumer({ groupProtocol: 'consumer' }),
    )
    engine.pause('pr-main')

    broker.streams.find(s => s.groupID === 'pr-main')!.resume()
    // 0 is what the fake stream stamps on its records.
    broker.fireEvent('assignments', 'pr-main', {
      generationId: 0,
      assignments: [{ topic: 'pr-main', partitions: [0] }],
    })
    produce('pr-main', 'a')
    await flush()

    expect(fetched('pr-main')).toEqual([])

    engine.resume('pr-main')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('keeps the retry topics of a paused group paused through a rebalance of theirs', async context => {
    const { broker, engine, fetched } = await run(context, 'pr-retry')
    const retryGroup = `pr-retry.${RETRY_TOPIC}`
    engine.pause('pr-retry')

    broker.streams.find(s => s.groupID === retryGroup)!.resume()
    broker.fireEvent('consumer:group:rebalance', retryGroup)
    broker.produce({ topic: RETRY_TOPIC, value: 'r1', headers: { [RetryHeaders.ATTEMPT]: '2' } })
    await flush()

    expect(fetched(RETRY_TOPIC)).toEqual([])

    engine.resume('pr-retry')

    expect(await journal.received(1)).toEqual(['r1#2'])
  })

  it('keeps the retry topics of a paused group paused through a rebalance of the consumer protocol', async context => {
    const { broker, engine, fetched } = await run(context, 'pr-retry', k => k.consumer({ groupProtocol: 'consumer' }))
    const retryGroup = `pr-retry.${RETRY_TOPIC}`
    engine.pause('pr-retry')

    broker.streams.find(s => s.groupID === retryGroup)!.resume()
    broker.fireEvent('assignments', retryGroup, {
      generationId: 0,
      assignments: [{ topic: RETRY_TOPIC, partitions: [0] }],
    })
    broker.produce({ topic: RETRY_TOPIC, value: 'r1', headers: { [RetryHeaders.ATTEMPT]: '2' } })
    await flush()

    expect(fetched(RETRY_TOPIC)).toEqual([])

    engine.resume('pr-retry')

    expect(await journal.received(1)).toEqual(['r1#2'])
  })

  it('leaves a group that is not paused reading through a rebalance', async context => {
    const { broker, produce } = await run(context, 'pr-main')

    broker.fireEvent('consumer:group:rebalance', 'pr-main')
    produce('pr-main', 'a')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('reads nothing more while the container stops, though a rebalance resumed the stream', async context => {
    const { broker, engine, produce } = await run(context, 'pr-main')
    const a = journal.hold('a', context)
    produce('pr-main', 'a')
    await a.started
    const stream = broker.streams.find(s => s.groupID === 'pr-main')!

    const stopping = engine.stop()
    stream.resume()
    broker.fireEvent('consumer:group:rebalance', 'pr-main')

    expect(stream.isPaused).toBe(true)
    a.release()
    await stopping
  })

  it('reads nothing more while the container stops, though the consumer protocol resumed the stream', async context => {
    const { broker, engine, produce } = await run(context, 'pr-main', k => k.consumer({ groupProtocol: 'consumer' }))
    const a = journal.hold('a', context)
    produce('pr-main', 'a')
    await a.started
    const stream = broker.streams.find(s => s.groupID === 'pr-main')!

    const stopping = engine.stop()
    stream.resume()
    broker.fireEvent('assignments', 'pr-main', {
      generationId: 0,
      assignments: [{ topic: 'pr-main', partitions: [0] }],
    })

    expect(stream.isPaused).toBe(true)
    a.release()
    await stopping
  })

  it('keeps reporting running: a pause is not a failure', async context => {
    const { engine } = await run(context, 'pr-main')

    engine.pause('pr-main')

    expect(engine.status()).toBe('running')
  })

  it('drains the running record when the container stops, and a late resume starts nothing', async context => {
    const { broker, engine, produce } = await run(context, 'pr-main')
    const a = journal.hold('a', context)
    produce('pr-main', 'a', 'b')
    await a.started
    await broker.deliveredTo('pr-main', 2)
    engine.pause('pr-main')

    const stopping = engine.stop()
    engine.resume('pr-main')
    a.release()
    await stopping

    expect(journal.values).toEqual(['a'])
    expect(broker.committed.map(m => m.value)).toEqual(['a'])
    expect(broker.streams.filter(s => s.groupID === 'pr-main').map(s => s.isPaused)).toEqual([true])
  })

  it('reads on at once when resuming makes room in a full buffer', async context => {
    const { broker, engine } = await run(context, 'pr-main', k => k.maxBuffered(1))
    const a = journal.hold('a', context)
    const b = journal.hold('b', context)
    broker.produce({ topic: 'pr-main', value: 'a', partition: 0 })
    broker.produce({ topic: 'pr-main', value: 'b', partition: 0 })
    await a.started
    await broker.deliveredTo('pr-main', 2)
    engine.pause('pr-main')
    broker.produce({ topic: 'pr-main', value: 'c', partition: 1 })
    a.release()
    await broker.committedOn('pr-main', 1)
    await flush()

    engine.resume('pr-main')
    await b.started

    // `b` is still held, so its end cannot be what let the engine read `c`.
    expect(await journal.received(3)).toEqual(['a', 'b', 'c'])
  })

  it('changes, and logs, its state once however often it is asked', async context => {
    const { engine, log, produce } = await run(context, 'pr-main')
    const before = log.at('info').length
    const logged = (): object[] =>
      log
        .at('info')
        .slice(before)
        .map(record => record.fields)
    const entry = { groupId: 'pr-main' }

    engine.pause('pr-main')
    expect(logged()).toEqual([entry])
    engine.pause('pr-main')
    expect(logged()).toEqual([entry])
    engine.resume('pr-main')
    expect(logged()).toEqual([entry, entry])
    engine.resume('pr-main')
    expect(logged()).toEqual([entry, entry])

    produce('pr-main', 'a')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('refuses a group no listener consumes in, rather than pause nothing', async context => {
    const { engine, produce } = await run(context, 'pr-main')

    expect(() => engine.pause('pr-mian')).toThrow(ErrKafkaUnknownGroup)
    expect(() => engine.resume('pr-mian')).toThrow(ErrKafkaUnknownGroup)

    produce('pr-main', 'a')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('refuses every group when no listener names one and the instance has none', async ({ onTestFinished }) => {
    const app = createApplication({ profiles: ['pr-default'] }).install(
      KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b:9092')),
    )
    onTestFinished(() => app.close())
    await app.bootstrap()
    const engine = app.container.get(KafkaListenerContainer)

    expect(() => engine.pause('pr-default')).toThrow(ErrKafkaUnknownGroup)
  })

  it("refuses a retry consumer's own group id, which its events and failures carry", async context => {
    const { broker, engine } = await run(context, 'pr-retry')
    const own = broker.consumes.map(call => call.groupID).find(id => id !== 'pr-retry')!

    expect(own).toBe(`pr-retry.${RETRY_TOPIC}`)
    expect(() => engine.pause(own)).toThrow(ErrKafkaUnknownGroup)
    expect(() => engine.resume(own)).toThrow(ErrKafkaUnknownGroup)
  })

  it("takes the instance's group id for a listener that names none", async context => {
    const { engine, produce, fetched } = await run(context, 'pr-default')
    engine.pause('pr-instance')

    produce('pr-default', 'a')
    await flush()

    expect(fetched('pr-default')).toEqual([])

    engine.resume('pr-instance')

    expect(await journal.received(1)).toEqual(['a'])
  })

  it('resumes outside the context of the caller, so its trace and stores do not own the records', async context => {
    const { broker, engine, produce } = await run(context, 'pr-main')
    const a = journal.hold('a', context)
    produce('pr-main', 'a', 'b', 'c')
    await a.started
    await broker.deliveredTo('pr-main', 3)
    engine.pause('pr-main')
    a.release()
    await broker.committedOn('pr-main', 1)
    await flush()

    store.run('caller', () => engine.resume('pr-main'))
    await journal.received(3)

    expect(stores).toEqual([undefined, undefined, undefined])
  })
})
