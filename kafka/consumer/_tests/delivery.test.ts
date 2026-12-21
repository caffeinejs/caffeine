import { createApplication } from '@caffeinejs/application'
import { Hour } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { retryTopics } from '../../retry/retry.js'
import type { KafkaContext } from '../context.js'

// --- handlers (module scope: every app in this file runs all of them; each test resets what it uses) ---------

let plainHandled: unknown[] = []
let plainStarted = deferred<void>()
let plainHeld: Promise<void> = Promise.resolve()

@KafkaHandler()
class Plain {
  @KafkaListener({ topics: 'dl-plain' })
  @KafkaParams(k => [k.context()])
  async onPlain(ctx: KafkaContext): Promise<void> {
    plainHandled.push(ctx.value)
    plainStarted.resolve()
    await plainHeld
  }
}

@KafkaHandler()
class FanA {
  @KafkaListener({ topics: 'dl-fan' })
  onFan(): void {}
}

@KafkaHandler()
class FanB {
  @KafkaListener({ topics: 'dl-fan' })
  onFan(): void {}
}

let rtHandled: unknown[] = []

@KafkaHandler()
class RetryTier {
  @KafkaListener({ topics: 'dl-rt' })
  @KafkaRetry(retryTopics({ attempts: 3 }))
  @KafkaParams(k => [k.value()])
  onRecord(value: unknown): void {
    rtHandled.push(value)
  }
}

let watched: unknown[] = []
let watchedFirst = deferred<void>()

// Another listener of the group, reading a retry topic of `RetryTier`.
@KafkaHandler()
class RetryWatcher {
  @KafkaListener({ topics: 'dl-rt-dl-retry-0' })
  @KafkaParams(k => [k.context()])
  onRetry(ctx: KafkaContext): void {
    watched.push([ctx.topic, ctx.attempt])
    watchedFirst.resolve()
  }
}

let ownAttempts: number[] = []

// Reads its own retry topic on its main consumer too.
@KafkaHandler()
class RetryOwn {
  @KafkaListener({ topics: ['dl-own', 'dl-own-dl-own-retry-0'], groupID: 'dl-own' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  @KafkaParams(k => [k.context()])
  onOwn(ctx: KafkaContext): void {
    ownAttempts.push(ctx.attempt)
  }
}

// Names its topic twice.
let twiceRuns = 0

@KafkaHandler()
class Twice {
  @KafkaListener({ topics: ['dl-twice', 'dl-twice'] })
  onTwice(): void {
    twiceRuns++
  }
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

async function boot(broker: FakeBroker, configure: (k: KafkaBuilder) => KafkaBuilder = k => k) {
  const app = createApplication({}).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b').groupID('dl'))),
  )
  await app.run()
  return app
}

// Every commit the broker saw for `topic`, on time or after its stream closed, as offsets.
function committedOffsets(broker: FakeBroker, topic: string): bigint[] {
  return [...broker.committed, ...broker.lateCommits].filter(m => m.topic === topic).map(m => m.offset)
}

const consumesOf = (broker: FakeBroker, groupID: string) => broker.consumes.filter(c => c.groupID === groupID)

function resetPlain(): () => void {
  plainHandled = []
  plainStarted = deferred()
  const held = deferred<void>()
  plainHeld = held.promise
  return () => held.resolve()
}

describe('delivery', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts a new group at the earliest offset by default', async () => {
    const broker = new FakeBroker()
    const app = await boot(broker)

    expect(consumesOf(broker, 'dl').map(c => c.fallbackMode)).toEqual([
      'earliest',
      'earliest',
      'earliest',
      'earliest',
      'earliest',
      'earliest',
    ])

    await app.close()
  })

  it('passes a configured fallbackMode to the main consumer and keeps each retry consumer at earliest', async () => {
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.fallbackMode('latest'))

    // Sorted by group and topics: the consumers open together, in no promised order.
    const key = (c: { groupID: string; topics: readonly string[] }): string => `${c.groupID} ${c.topics.join()}`
    expect([...broker.consumes].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))).toEqual([
      { groupID: 'dl', topics: ['dl-fan'], fallbackMode: 'latest', autocommit: false },
      { groupID: 'dl', topics: ['dl-fan'], fallbackMode: 'latest', autocommit: false },
      { groupID: 'dl', topics: ['dl-plain'], fallbackMode: 'latest', autocommit: false },
      { groupID: 'dl', topics: ['dl-rt'], fallbackMode: 'latest', autocommit: false },
      { groupID: 'dl', topics: ['dl-rt-dl-retry-0'], fallbackMode: 'latest', autocommit: false },
      { groupID: 'dl', topics: ['dl-twice'], fallbackMode: 'latest', autocommit: false },
      { groupID: 'dl-own', topics: ['dl-own', 'dl-own-dl-own-retry-0'], fallbackMode: 'latest', autocommit: false },
      {
        groupID: 'dl-own.dl-own-dl-own-retry-0',
        topics: ['dl-own-dl-own-retry-0'],
        fallbackMode: 'earliest',
        autocommit: false,
      },
      {
        groupID: 'dl-own.dl-own-dl-own-retry-0-dl-own-retry-0',
        topics: ['dl-own-dl-own-retry-0-dl-own-retry-0'],
        fallbackMode: 'earliest',
        autocommit: false,
      },
      { groupID: 'dl.dl-rt-dl-retry-0', topics: ['dl-rt-dl-retry-0'], fallbackMode: 'earliest', autocommit: false },
      { groupID: 'dl.dl-rt-dl-retry-1', topics: ['dl-rt-dl-retry-1'], fallbackMode: 'earliest', autocommit: false },
    ])

    await app.close()
  })

  it("handles a record produced before the group's first start", async () => {
    const release = resetPlain()
    release()
    const broker = new FakeBroker()
    broker.produce({ topic: 'dl-plain', value: 'p0' })

    const app = await boot(broker)
    await flush()

    expect(plainHandled).toEqual(['p0'])

    await app.close()
  })

  it('commits by default only after the handler succeeds', async () => {
    const release = resetPlain()
    const broker = new FakeBroker()
    const app = await boot(broker)

    broker.produce({ topic: 'dl-plain', value: 'p1' })
    await plainStarted.promise

    expect(broker.committed).toEqual([])
    expect(consumesOf(broker, 'dl').map(c => c.autocommit)).toEqual([false, false, false, false, false, false])

    release()
    const committed: readonly KafkaMessage[] = await broker.committedOn('dl-plain', 1)
    expect(committed.map(m => m.offset)).toEqual([0n])

    await app.close()
  })

  it('calls a listener once for a record of a topic it names twice', async () => {
    twiceRuns = 0
    const broker = new FakeBroker()
    const app = await boot(broker)

    expect(
      consumesOf(broker, 'dl')
        .filter(c => c.topics.includes('dl-twice'))
        .map(c => c.topics),
    ).toEqual([['dl-twice']])

    broker.produce({ topic: 'dl-twice', value: 1 })
    await broker.committedOn('dl-twice', 1)
    await app.close()

    expect(twiceRuns).toBe(1)
  })

  it('leaves commits to the library under ackMode auto', async () => {
    const release = resetPlain()
    release()
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.ackMode('auto'))

    broker.produce({ topic: 'dl-plain', value: 'p2' })
    await plainStarted.promise
    await flush()
    await app.close()

    expect(committedOffsets(broker, 'dl-plain')).toEqual([])
    expect(consumesOf(broker, 'dl').map(c => c.autocommit)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })
  it('ignores a retry not-before header on a source topic, so a producer cannot stall its consumer', async () => {
    rtHandled = []
    const broker = new FakeBroker()
    const app = await boot(broker)

    broker.produce({
      topic: 'dl-rt',
      value: 'early',
      headers: { 'x-retry-not-before': String(Date.now() + 1 * Hour), 'x-retry-attempt': '2' },
    })
    await flush()

    expect(rtHandled).toEqual(['early'])

    await app.close()
  })

  it('stops taking records while 1024 of its commits are still landing', async () => {
    const release = resetPlain()
    release()
    const broker = new FakeBroker({ holdCommits: true })
    const app = await boot(broker)

    for (let i = 0; i < 1100; i++) {
      broker.produce({ topic: 'dl-plain', value: i })
    }
    await flush()
    expect(plainHandled).toHaveLength(1024)

    broker.releaseCommits()
    await flush()
    expect(plainHandled).toHaveLength(1100)

    broker.releaseCommits()
    await app.close()
    expect(committedOffsets(broker, 'dl-plain')).toHaveLength(1100)
  })
  it("hands a retry topic's record to another listener of the group that reads it, as its own", async () => {
    rtHandled = []
    watched = []
    watchedFirst = deferred()
    const broker = new FakeBroker()
    const app = await boot(broker)

    broker.produce({
      topic: 'dl-rt-dl-retry-0',
      value: 'retried',
      headers: {
        'x-original-topic': 'dl-rt',
        'x-retry-attempt': '2',
        'x-retry-not-before': String(Date.now() + 1 * Hour),
      },
    })
    await watchedFirst.promise

    expect(watched).toEqual([['dl-rt-dl-retry-0', 1]])
    expect(rtHandled).toEqual([])

    await app.close()
  })

  it("hands a record of a listener's own retry topic to its main consumer at once, and to its retry consumer after the delay", async () => {
    ownAttempts = []
    const broker = new FakeBroker()
    const app = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    broker.produce({
      topic: 'dl-own-dl-own-retry-0',
      value: 'retried',
      headers: {
        'x-original-topic': 'dl-own',
        'x-retry-attempt': '2',
        'x-retry-not-before': String(Date.now() + 1 * Hour),
      },
    })
    await flush()
    expect(ownAttempts).toEqual([2])

    await vi.advanceTimersByTimeAsync(1 * Hour)
    await flush()
    expect(ownAttempts).toEqual([2, 2])

    await app.close()
  })
})
