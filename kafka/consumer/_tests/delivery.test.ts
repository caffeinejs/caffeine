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
import { type RetryStrategy, retryTopics } from '../../retry/retry.js'
import { kafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'
import type { KafkaContext } from '../context.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

const boom = new ErrBoom('route failed')

// --- handlers (module scope: every app in this file runs all of them; each test resets what it uses) ---------

let plainHandled: unknown[] = []
let plainStarted = deferred<void>()
let plainHeld: Promise<void> = Promise.resolve()

let fanA = deferred<void>()
let fanB = deferred<void>()
let bRan = deferred<void>()

// A strategy that rejects without recovering: the record fails beyond recovery on this route.
const rejecting: RetryStrategy = {
  topics: () => [],
  dispatch: () => {
    bRan.resolve()
    return Promise.reject(boom)
  },
}

@KafkaHandler()
class Plain {
  @KafkaListener({ topic: 'dl-plain' })
  @KafkaParams(k => [k.context()])
  async onPlain(ctx: KafkaContext): Promise<void> {
    plainHandled.push(ctx.value)
    plainStarted.resolve()
    await plainHeld
  }
}

@KafkaHandler()
class FanA {
  @KafkaListener({ topic: 'dl-fan' })
  onFan(): void {
    fanA.resolve()
  }
}

@KafkaHandler()
class FanB {
  @KafkaListener({ topic: 'dl-fan' })
  onFan(): void {
    fanB.resolve()
  }
}

@KafkaHandler()
class FailA {
  @KafkaListener({ topic: 'dl-fan-fail' })
  onFail(): void {}
}

@KafkaHandler()
class FailB {
  @KafkaListener({ topic: 'dl-fan-fail' })
  @KafkaRetry(rejecting)
  onFail(): void {}
}

@KafkaHandler()
class AckA {
  @KafkaListener({ topic: 'dl-fan-ack' })
  @KafkaParams(k => [k.context()])
  async onAck(ctx: KafkaContext): Promise<void> {
    await ctx.ack()
  }
}

@KafkaHandler()
class AckB {
  @KafkaListener({ topic: 'dl-fan-ack' })
  @KafkaRetry(rejecting)
  onAck(): void {}
}

let rtHandled: unknown[] = []

@KafkaHandler()
class RetryTier {
  @KafkaListener({ topic: 'dl-rt' })
  @KafkaRetry(retryTopics({ attempts: 3 }))
  @KafkaParams(k => [k.value()])
  onRecord(value: unknown): void {
    rtHandled.push(value)
  }
}

// Subscribes the main consumer to a retry topic the group declares, so a record there reaches the main consumer too.
@KafkaHandler()
class RetryWatcher {
  @KafkaListener({ topic: 'dl-rt-dl-retry-0' })
  onRetry(): void {}
}

// The second of three listeners on `dl-fan-once` fails beyond recovery the first time only.
let onceFails = 0
let onceA = 0
let onceC = 0
const rejectOnce: RetryStrategy = {
  topics: () => [],
  dispatch: async delivery => {
    if (onceFails > 0) {
      onceFails--
      throw boom
    }
    delivery.reset(1)
    await delivery.invoke()
    await delivery.commitSuccess()
  },
}

@KafkaHandler()
class OnceA {
  @KafkaListener({ topic: 'dl-fan-once' })
  onOnce(): void {
    onceA++
  }
}

@KafkaHandler()
class OnceB {
  @KafkaListener({ topic: 'dl-fan-once' })
  @KafkaRetry(rejectOnce)
  onOnce(): void {}
}

@KafkaHandler()
class OnceC {
  @KafkaListener({ topic: 'dl-fan-once' })
  onOnce(): void {
    onceC++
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
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b').groupId('dl'))),
  )
  await app.run()
  return app
}

// Every commit the broker saw for `topic`, on time or after its stream closed, as offsets.
function committedOffsets(broker: FakeBroker, topic: string): bigint[] {
  return [...broker.committed, ...broker.lateCommits].filter(m => m.topic === topic).map(m => m.offset)
}

const consumesOf = (broker: FakeBroker, groupId: string) => broker.consumes.filter(c => c.groupId === groupId)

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

    expect(consumesOf(broker, 'dl').map(c => c.fallbackMode)).toEqual(['earliest'])

    await app.close()
  })

  it('passes a configured fallbackMode to the main consumer and keeps each retry consumer at earliest', async () => {
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.fallbackMode('latest'))

    expect(broker.consumes).toEqual([
      {
        groupId: 'dl',
        topics: [
          'dl-plain',
          'dl-fan',
          'dl-fan-fail',
          'dl-fan-ack',
          'dl-rt',
          'dl-rt-dl-retry-0',
          'dl-fan-once',
          'dl-twice',
        ],
        fallbackMode: 'latest',
        autocommit: false,
      },
      {
        groupId: 'dl.dl-rt-dl-retry-0',
        topics: ['dl-rt-dl-retry-0'],
        fallbackMode: 'earliest',
        autocommit: false,
      },
      {
        groupId: 'dl.dl-rt-dl-retry-1',
        topics: ['dl-rt-dl-retry-1'],
        fallbackMode: 'earliest',
        autocommit: false,
      },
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
    expect(consumesOf(broker, 'dl').map(c => c.autocommit)).toEqual([false])

    release()
    const committed: readonly KafkaMessage[] = await broker.committedOn('dl-plain', 1)
    expect(committed.map(m => m.offset)).toEqual([0n])

    await app.close()
  })

  it('commits a record once after every listener on its topic handled it', async () => {
    fanA = deferred()
    fanB = deferred()
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.ackMode('record'))

    broker.produce({ topic: 'dl-fan', value: 1 })
    await Promise.all([fanA.promise, fanB.promise])
    await broker.committedOn('dl-fan', 1)
    await app.close()

    expect(committedOffsets(broker, 'dl-fan')).toEqual([0n])
  })

  it('runs a listener that names a topic twice once for each record', async () => {
    twiceRuns = 0
    const broker = new FakeBroker()
    const app = await boot(broker)

    broker.produce({ topic: 'dl-twice', value: 1 })
    await broker.committedOn('dl-twice', 1)
    await app.close()

    expect(twiceRuns).toBe(1)
  })

  it('leaves a record uncommitted when a later listener fails beyond recovery', async () => {
    bRan = deferred()
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.ackMode('record'))

    broker.produce({ topic: 'dl-fan-fail', value: 1 })
    await bRan.promise
    await app.close()

    expect(committedOffsets(broker, 'dl-fan-fail')).toEqual([])
  })

  it('does not commit on ctx.ack() before every listener settled', async () => {
    bRan = deferred()
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.ackMode('record'))

    broker.produce({ topic: 'dl-fan-ack', value: 1 })
    await bRan.promise
    await app.close()

    expect(committedOffsets(broker, 'dl-fan-ack')).toEqual([])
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
    expect(consumesOf(broker, 'dl').map(c => c.autocommit)).toEqual([undefined])
  })
  it('redelivers a record a later listener failed and commits it once every listener handled it', async () => {
    onceFails = 1
    onceA = 0
    onceC = 0
    const broker = new FakeBroker()
    const app = await boot(broker, k => k.ackMode('record'))
    const engine = app.container.get<KafkaListenerContainer>(kafkaListenerContainer('default'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const failed = deferred<unknown>()
    engine.on('error', payload => failed.resolve(payload.error))

    broker.produce({ topic: 'dl-fan-once', value: 1 })

    expect(await failed.promise).toBe(boom)
    // The failing route ended the record: the route after it never ran, and nothing was committed.
    expect([onceA, onceC]).toEqual([1, 0])
    expect(committedOffsets(broker, 'dl-fan-once')).toEqual([])

    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('dl', 2)
    await flush()

    expect([onceA, onceC]).toEqual([2, 1])
    expect(committedOffsets(broker, 'dl-fan-once')).toEqual([0n])

    vi.useRealTimers()
    await app.close()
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
  it("does not let a retry topic's delay stall the main consumer that also subscribes to it", async () => {
    const release = resetPlain()
    release()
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
    broker.produce({ topic: 'dl-plain', value: 'next' })
    await flush()

    expect(plainHandled).toEqual(['next'])

    await app.close()
  })
})
