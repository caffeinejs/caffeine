import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaHeaderValue } from '../../config.js'
import type { KafkaContext } from '../../consumer/context.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import { RetryHeaders } from '../../symbols.js'
import { KafkaTemplate } from '../../template.js'
import { retryTopics } from '../retry.js'

type SentHeaders = Map<string, KafkaHeaderValue | undefined>

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

const GROUP = 'nb-group'

// Fails twice, then succeeds — proves a record walks the retry topics in-process without blocking the main topic.
let flowState: { attempts: number; done: ReturnType<typeof deferred<number>> }

@KafkaHandler()
class FlowConsumer {
  @KafkaListener({ topics: 'flow' })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 10 } }))
  onEvent(): void {
    flowState.attempts++
    if (flowState.attempts < 3) {
      throw new ErrBoom(`fail ${flowState.attempts}`)
    }
    flowState.done.resolve(flowState.attempts)
  }
}

// Always fails — proves exhaustion dead-letters with the journey headers.
let poisonSeen: ReturnType<typeof deferred<number>>

@KafkaHandler()
class PoisonConsumer {
  @KafkaListener({ topics: 'poison' })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 5 } }))
  onEvent(): void {
    poisonSeen.resolve(1)
    throw new ErrBoom('always')
  }
}

// Two groups on one topic, both with retry topics: `g1` fails once, `g2` never fails.
const sharedCalls = { g1: 0, g2: 0 }
let sharedRetried: ReturnType<typeof deferred<number>>

@KafkaHandler()
@Profile('two-groups')
class SharedFirstConsumer {
  @KafkaListener({ topics: 'shared', groupID: 'g1' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {
    sharedCalls.g1++
    if (sharedCalls.g1 === 1) {
      throw new ErrBoom('first call')
    }
    sharedRetried.resolve(sharedCalls.g1)
  }
}

@KafkaHandler()
@Profile('two-groups')
class SharedSecondConsumer {
  @KafkaListener({ topics: 'shared', groupID: 'g2' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {
    sharedCalls.g2++
  }
}

// A 10 ms tier then a 10 s tier: `slow` fails on attempts 1 and 2, `fast` on attempt 1 only.
const tiersHandled: Record<string, number[]> = {}

@KafkaHandler()
@Profile('tiers')
class TiersConsumer {
  @KafkaListener({ topics: 'tiers', groupID: 'tiers-g' })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'exponential', delay: 10, multiplier: 1000 } }))
  @KafkaParams(k => [k.value(), k.context()])
  onEvent(value: string, ctx: KafkaContext): void {
    const attempts = (tiersHandled[value] ??= [])
    attempts.push(ctx.attempt)
    if (value === 'slow' ? ctx.attempt < 3 : ctx.attempt < 2) {
      throw new ErrBoom(`${value} attempt ${ctx.attempt}`)
    }
  }
}

// Resolves after every microtask chain already queued has run; `setImmediate` is never faked here.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

let tiersApp: { close(): Promise<void> } | undefined

@KafkaHandler()
@Profile('named-dlt')
class NamedDeadLetterConsumer {
  @KafkaListener({ topics: 'nd', groupID: 'nd-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }, { deadLetterNamer: source => `${source}.failed` }))
  onEvent(): void {
    throw new ErrBoom('always')
  }
}

// Names differ on every call, as a namer that reads the clock would.
let namings = 0

@KafkaHandler()
@Profile('shifting-dlt')
class ShiftingDeadLetterConsumer {
  @KafkaListener({ topics: 'sd', groupID: 'sd-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }, { deadLetterNamer: source => `${source}.failed${namings++}` }))
  onEvent(): void {
    throw new ErrBoom('always')
  }
}

@KafkaHandler()
@Profile('coords')
class CoordinatesConsumer {
  @KafkaListener({ topics: 'co', groupID: 'co-g' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onEvent(): void {
    throw new ErrBoom('always')
  }
}

@KafkaHandler()
@Profile('retry-coords')
class RetryCoordinatesConsumer {
  @KafkaListener({ topics: 'rc', groupID: 'rc-g' })
  @KafkaRetry(retryTopics({ attempts: 3 }))
  onEvent(): void {
    throw new ErrBoom('always')
  }
}

describe('non-blocking retry topics (end to end)', () => {
  it('walks a failing record through the retry topics until it succeeds', async () => {
    flowState = { attempts: 0, done: deferred() }
    const broker = new FakeBroker()
    const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)))
    const built = app
    await built.run()

    await built.container.get<KafkaTemplate>(KafkaTemplate).send('flow', { x: 1 })

    expect(await flowState.done.promise).toBe(3)
    // The record was forwarded through both retry tiers, not retried in place on the main topic.
    expect(broker.sent.some(message => message.topic === 'flow-nb-group-retry-0')).toBe(true)
    expect(broker.sent.some(message => message.topic === 'flow-nb-group-retry-1')).toBe(true)

    await built.close()
  })

  it('dead-letters a poison record after exhausting the retry topics', async () => {
    poisonSeen = deferred()
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaTemplate>(KafkaTemplate).send('poison', { x: 1 })
    await poisonSeen.promise

    const [dlt] = await broker.sentTo('poison-nb-group.DLT', 1)
    // The record walked the one retry tier before it was dead-lettered.
    expect(broker.sent.map(message => message.topic)).toEqual([
      'poison',
      'poison-nb-group-retry-0',
      'poison-nb-group.DLT',
    ])
    expect((broker.sent[1].headers as SentHeaders).get('x-retry-attempt')).toBe('2')
    const headers = dlt.headers as Record<string, KafkaHeaderValue>
    expect(headers['x-exception-class']).toBe('ErrBoom')
    expect(headers['x-original-topic']).toBe('poison')
    expect(headers['x-attempts']).toBe('2')

    await built.close()
  })

  it('forwards a tombstone as null to its retry topic and to its dead-letter topic', async () => {
    poisonSeen = deferred()
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    await app.run()

    try {
      broker.produce({ topic: 'poison', key: 'k', value: undefined })
      await broker.sentTo('poison-nb-group.DLT', 1)

      expect(broker.sent.map(({ topic, value }) => [topic, value])).toEqual([
        ['poison-nb-group-retry-0', null],
        ['poison-nb-group.DLT', null],
      ])
    } finally {
      await app.close()
    }
  })

  it("keeps one group's retry topic away from another group's retry consumer", async () => {
    sharedCalls.g1 = 0
    sharedCalls.g2 = 0
    sharedRetried = deferred()
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['two-groups'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)),
    )
    await app.run()

    try {
      broker.produce({ topic: 'shared', value: 1 })
      expect(await sharedRetried.promise).toBe(2)

      expect(broker.sent.map(message => message.topic)).toEqual(['shared-g1-retry-0'])
      expect(sharedCalls).toEqual({ g1: 2, g2: 1 })
      expect(
        broker.consumes.filter(call => call.groupID.startsWith('g2') && call.topics.includes('shared-g1-retry-0')),
      ).toEqual([])
    } finally {
      await app.close()
    }
  })

  describe('retry tiers', () => {
    afterEach(async () => {
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
      await tiersApp?.close()
      tiersApp = undefined
    })

    it('does not hold a short retry tier behind a long one', async () => {
      tiersHandled.slow = []
      tiersHandled.fast = []
      const broker = new FakeBroker()
      const app = createApplication({ profiles: ['tiers'] }).install(
        KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)),
      )
      tiersApp = app
      await app.run()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

      broker.produce({ topic: 'tiers', value: 'slow' })
      await broker.deliveredTo('tiers-tiers-g-retry-0', 1)
      await flush()
      await vi.advanceTimersByTimeAsync(10)
      await broker.deliveredTo('tiers-tiers-g-retry-1', 1)
      await flush() // `slow` now sleeps 10 s on the second tier

      broker.produce({ topic: 'tiers', value: 'fast' })
      await broker.deliveredTo('tiers-tiers-g-retry-0', 2)
      await flush()
      await vi.advanceTimersByTimeAsync(10)
      await broker.committedOn('tiers-tiers-g-retry-0', 2)

      expect(tiersHandled.fast).toEqual([1, 2])
      expect(tiersHandled.slow).toEqual([1, 2])
    })
  })

  it('dead-letters to the topic the strategy names', async () => {
    const broker = new FakeBroker()
    // The file's unprofiled handlers name no group, so the app gives them one.
    const app = createApplication({ profiles: ['named-dlt'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    await app.run()

    try {
      broker.produce({ topic: 'nd', value: { x: 1 } })

      const [dlt] = await broker.sentTo('nd.failed', 1)
      expect(dlt.topic).toBe('nd.failed')
      expect(broker.sent.filter(message => message.topic.endsWith('.DLT'))).toEqual([])
    } finally {
      await app.close()
    }
  })

  it('dead-letters the coordinates the record was consumed at, not ones its producer stamped', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['coords'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    await app.run()

    try {
      broker.produce({ topic: 'co', value: { x: 1 } })
      broker.produce({
        topic: 'co',
        value: { x: 2 },
        headers: { 'x-original-partition': '9', 'x-original-offset': '77' },
      })

      const dlts = await broker.sentTo('co-co-g.DLT', 2)
      const headers = dlts.map(message => message.headers as Record<string, string>)
      expect(headers.map(h => [h['x-original-partition'], h['x-original-offset']])).toEqual([
        ['0', '0'],
        ['0', '1'],
      ])
    } finally {
      await app.close()
    }
  })

  it('dead-letters the timestamp the record was produced with', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['coords'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    await app.run()

    try {
      broker.produce({ topic: 'co', value: { x: 1 }, timestamp: 1_700_000_000_000n })

      const [dlt] = await broker.sentTo('co-co-g.DLT', 1)
      expect((dlt.headers as Record<string, string>)['x-original-timestamp']).toBe('1700000000000')
      // The dead letter's own timestamp is left to the producer.
      expect(dlt.timestamp).toBe(undefined)
    } finally {
      await app.close()
    }
  })

  it('dead-letters to the topic it provisioned, even when the namer would name another later', async () => {
    namings = 0
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['shifting-dlt'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    await app.run()

    try {
      const provisioned = broker.createdTopics.map(spec => spec.topic).filter(topic => topic.startsWith('sd.failed'))
      broker.produce({ topic: 'sd', value: { x: 1 } })
      const [dlt] = await broker.sentTo(provisioned[0], 1)

      expect(provisioned).toHaveLength(1)
      expect(dlt.topic).toBe(provisioned[0])
    } finally {
      await app.close()
    }
  })

  it("stamps a retry-topic record's own coordinates when it carries none, as it forwards it", async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['retry-coords'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)),
    )
    await app.run()

    try {
      broker.produce({ topic: 'rc-rc-g-retry-0', value: { x: 1 }, headers: { [RetryHeaders.ATTEMPT]: '2' } })

      const [forwarded] = await broker.sentTo('rc-rc-g-retry-1', 1)
      const headers = forwarded.headers as SentHeaders
      expect(headers.get('x-original-partition')).toBe('0')
      expect(headers.get('x-original-offset')).toBe('0')
      expect(headers.get(RetryHeaders.ORIGINAL_TOPIC)).toBe('rc')
    } finally {
      await app.close()
    }
  })

  it('forwards the timestamp the record was produced with through every retry topic, over one its producer stamped', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['retry-coords'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)),
    )
    await app.run()

    try {
      broker.produce({
        topic: 'rc',
        value: { x: 1 },
        timestamp: 1_700_000_000_000n,
        headers: { 'x-original-timestamp': '1' },
      })

      const [first] = await broker.sentTo('rc-rc-g-retry-0', 1)
      const [second] = await broker.sentTo('rc-rc-g-retry-1', 1)
      expect((first.headers as SentHeaders).get('x-original-timestamp')?.toString()).toBe('1700000000000')
      expect((second.headers as SentHeaders).get('x-original-timestamp')?.toString()).toBe('1700000000000')
      // A forwarded record's own timestamp is left to the producer.
      expect([first.timestamp, second.timestamp]).toEqual([undefined, undefined])
    } finally {
      await app.close()
    }
  })

  it('forwards binary, empty and null headers byte for byte', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['retry-coords'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)),
    )
    await app.run()

    try {
      const bin = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte))
      broker.produce({
        topic: 'rc',
        value: { x: 1 },
        headers: new Map<string, KafkaHeaderValue | undefined>([
          ['bin', bin],
          ['empty', Buffer.alloc(0)],
          ['nul', undefined],
        ]),
      })

      const [forwarded] = await broker.sentTo('rc-rc-g-retry-0', 1)
      const headers = forwarded.headers as SentHeaders
      expect(headers.get('bin')).toEqual(bin)
      expect((headers.get('empty') as Buffer).length).toBe(0)
      expect(headers.has('nul')).toBe(true)
      expect(headers.get('nul')).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('forwards a header named __proto__', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['retry-coords'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP)),
    )
    await app.run()

    try {
      broker.produce({
        topic: 'rc',
        value: { x: 1 },
        headers: new Map<string, KafkaHeaderValue | undefined>([['__proto__', 'x']]),
      })

      const [forwarded] = await broker.sentTo('rc-rc-g-retry-0', 1)
      expect((forwarded.headers as SentHeaders).has('__proto__')).toBe(true)
    } finally {
      await app.close()
    }
  })
})
