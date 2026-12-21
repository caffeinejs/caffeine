import { MAX_TIMER_DELAY, Millisecond, Minute } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { KafkaMessage } from '../config.js'
import { ErrKafkaInvalidDuration } from '../errors.js'
import type { BackOff } from './error_handling.js'
import { blockingPolicy, blockingRetry, kRetrying, type RetryDelivery, retryTopics } from './retry.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

// A behavior that always throws — keeps the `throw` off the call site (one statement per line).
function throwing(message: string): () => never {
  return () => {
    throw new ErrBoom(message)
  }
}

interface Script {
  /** Runs on each `invoke`, given the current attempt; throw to fail, set `nack` to nack. */
  behavior: (attempt: number) => void
  classify?: (error: unknown, attempt: number) => boolean
  initialAttempt?: number
}

// A scripted RetryDelivery recording every primitive a strategy drives, for asserting control flow.
class FakeDelivery implements RetryDelivery {
  readonly message = {} as KafkaMessage
  readonly sourceTopic = 'orders'
  readonly groupID = 'g'
  readonly initialAttempt: number
  acked = false
  nacked = false
  nackDelay?: number

  invocations = 0
  currentAttempt = 0
  readonly forwards: Array<{ topic: string; headers?: Record<string, string> }> = []
  readonly recovered: unknown[] = []
  readonly commits: Array<'success' | 'advance'> = []
  slept = false
  readonly controller = new AbortController()

  readonly #script: Script

  constructor(script: Script) {
    this.#script = script
    this.initialAttempt = script.initialAttempt ?? 1
  }

  reset(attempt: number): void {
    this.currentAttempt = attempt
    this.acked = false
    this.nacked = false
    this.nackDelay = undefined
  }

  invoke(): Promise<void> {
    this.invocations++
    this.#script.behavior(this.currentAttempt)
    return Promise.resolve()
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  classify(error: unknown, attempt: number): boolean {
    return this.#script.classify?.(error, attempt) ?? true
  }

  sleepUntilReady(): Promise<void> {
    this.slept = true
    return Promise.resolve()
  }

  forward(topic: string, headers?: Record<string, string>): Promise<void> {
    this.forwards.push({ topic, headers })
    return Promise.resolve()
  }

  recover(error: unknown): Promise<void> {
    this.recovered.push(error)
    return Promise.resolve()
  }

  commitSuccess(): Promise<void> {
    this.commits.push('success')
    return Promise.resolve()
  }

  commitAdvance(): Promise<void> {
    this.commits.push('advance')
    return Promise.resolve()
  }
}

// A FakeDelivery that records what a strategy reports through the container's retry hook. With `nack`, every invoke
// nacks the record instead of failing.
class ReportingDelivery extends FakeDelivery {
  readonly retrying: unknown[] = []
  readonly #nack: boolean

  constructor(script: Script, nack = false) {
    super(script)
    this.#nack = nack
  }

  override async invoke(): Promise<void> {
    await super.invoke()
    if (this.#nack) {
      this.nacked = true
    }
  }

  [kRetrying](error: unknown): void {
    this.retrying.push(error)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('blockingRetry', () => {
  it('re-invokes until the handler succeeds, then commits the success', async () => {
    const delivery = new FakeDelivery({
      behavior: attempt => {
        if (attempt < 3) {
          throw new ErrBoom(`fail ${attempt}`)
        }
      },
    })

    await blockingRetry({ attempts: 3, backoff: { type: 'fixed', delay: 0 } }).dispatch(delivery)

    expect(delivery.invocations).toBe(3)
    expect(delivery.commits).toEqual(['success'])
    expect(delivery.forwards).toHaveLength(0)
    expect(delivery.recovered).toHaveLength(0)
  })

  it('recovers after exhausting the attempts', async () => {
    const delivery = new FakeDelivery({ behavior: throwing('always') })

    await blockingRetry({ attempts: 2, backoff: { type: 'fixed', delay: 0 } }).dispatch(delivery)

    expect(delivery.invocations).toBe(2)
    expect(delivery.recovered).toHaveLength(1)
    expect(delivery.recovered[0]).toBeInstanceOf(ErrBoom)
    expect(delivery.commits).toEqual(['advance'])
  })

  it('goes straight to recovery for a non-retryable error', async () => {
    const delivery = new FakeDelivery({ behavior: throwing('bad'), classify: () => false })

    await blockingRetry({ attempts: 5, backoff: { type: 'fixed', delay: 0 } }).dispatch(delivery)

    expect(delivery.invocations).toBe(1)
    expect(delivery.recovered).toHaveLength(1)
  })

  it('declares no extra topics', () => {
    expect(blockingRetry({ attempts: 3 }).topics('orders', 'g')).toEqual([])
  })

  it('stops at an aborted backoff without recovering or committing, so the record is redelivered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const delivery = new FakeDelivery({ behavior: throwing('always') })
    const reason = new Error('stopping')

    const dispatched = blockingRetry({ attempts: 2, backoff: { type: 'fixed', delay: 1 * Minute } }).dispatch(delivery)
    let outcome: { rejected: unknown } | 'resolved' | 'pending' = 'pending'
    dispatched.then(
      () => {
        outcome = 'resolved'
      },
      (error: unknown) => {
        outcome = { rejected: error }
      },
    )
    delivery.controller.abort(reason)
    await new Promise(resolve => setImmediate(resolve))

    expect(outcome).toEqual({ rejected: reason })
    expect(delivery.invocations).toBe(1)
    expect(delivery.recovered).toEqual([])
    expect(delivery.commits).toEqual([])
  })
})

describe('blockingPolicy', () => {
  const policy = { attempts: 3, backoff: { type: 'fixed', delay: 0 } } as const

  it('gives back the policy of a blockingRetry strategy', () => {
    expect(blockingPolicy(blockingRetry(policy))).toBe(policy)
  })

  it('gives nothing for retryTopics', () => {
    expect(blockingPolicy(retryTopics(policy))).toBeUndefined()
  })

  it('gives nothing for a custom strategy', () => {
    expect(blockingPolicy({ topics: () => [], dispatch: async () => {} })).toBeUndefined()
  })

  it('gives nothing for a strategy that copied blockingRetry and replaced its dispatch', () => {
    expect(blockingPolicy({ ...blockingRetry(policy), dispatch: async () => {} })).toBeUndefined()
  })

  it('gives nothing for a strategy that copied blockingRetry and declares retry topics', () => {
    const topics = () => [{ topic: 'orders-retry', delay: 0 }]

    expect(blockingPolicy({ ...blockingRetry(policy), topics })).toBeUndefined()
  })

  it('gives back the policy of a strategy that copied blockingRetry and names its dead-letter topic', () => {
    expect(blockingPolicy({ ...blockingRetry(policy), deadLetterTopic: () => 'orders.DLT' })).toBe(policy)
  })
})

describe('retryTopics', () => {
  it('declares one topic per level with escalating delays', () => {
    const strategy = retryTopics({ attempts: 4, backoff: { type: 'fixed', delay: 100 } })

    expect(strategy.topics('orders', 'g')).toEqual([
      { topic: 'orders-g-retry-0', delay: 100, partitions: undefined },
      { topic: 'orders-g-retry-1', delay: 100, partitions: undefined },
      { topic: 'orders-g-retry-2', delay: 100, partitions: undefined },
    ])
    expect(strategy.deadLetterTopic?.('orders', 'g')).toBe('orders-g.DLT')
  })

  it('hands a custom namer the group id', () => {
    const topicNamer = vi.fn((source: string, level: number, groupID: string) => `${groupID}.${source}.${level}`)
    const deadLetterNamer = vi.fn((source: string, groupID: string) => `${groupID}.${source}.dead`)
    const strategy = retryTopics({ attempts: 3 }, { topicNamer, deadLetterNamer })

    expect(strategy.topics('orders', 'g').map(tier => tier.topic)).toEqual(['g.orders.0', 'g.orders.1'])
    expect(topicNamer.mock.calls).toEqual([
      ['orders', 0, 'g'],
      ['orders', 1, 'g'],
    ])
    expect(strategy.deadLetterTopic?.('orders', 'g')).toBe('g.orders.dead')
    expect(deadLetterNamer).toHaveBeenCalledWith('orders', 'g')
  })

  it('forwards to the topic the namer gives for the delivery group id', async () => {
    const topicNamer = vi.fn((source: string, level: number, groupID: string) => `${groupID}.${source}.${level}`)
    const delivery = new FakeDelivery({ initialAttempt: 2, behavior: throwing('boom') })

    await retryTopics({ attempts: 3 }, { topicNamer }).dispatch(delivery)

    expect(delivery.forwards.map(forward => forward.topic)).toEqual(['g.orders.1'])
    expect(topicNamer).toHaveBeenCalledWith('orders', 1, 'g')
  })

  it('forwards a retryable failure to the next retry topic with journey headers', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 })
    const delivery = new FakeDelivery({ initialAttempt: 1, behavior: throwing('boom') })

    await retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 50 } }).dispatch(delivery)

    expect(delivery.slept).toBe(true)
    expect(delivery.forwards).toHaveLength(1)
    const [forward] = delivery.forwards
    expect(forward.topic).toBe('orders-g-retry-0')
    expect(forward.headers?.['x-retry-attempt']).toBe('2')
    expect(forward.headers?.['x-exception-class']).toBe('ErrBoom')
    expect(forward.headers?.['x-retry-not-before']).toBe(String(1_000_000 + 50))
    expect(delivery.commits).toEqual(['advance'])
    expect(delivery.recovered).toHaveLength(0)
  })

  it('rounds a fractional backoff up to a whole millisecond in the not-before header', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000_000)
    const delivery = new FakeDelivery({ initialAttempt: 1, behavior: throwing('boom') })

    await retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1.5 * Millisecond } }).dispatch(delivery)

    expect(delivery.forwards).toHaveLength(1)
    expect(delivery.forwards[0].headers?.['x-retry-not-before']).toBe('1000002')
  })

  it('dead-letters (recovers) when the last retry level fails', async () => {
    const delivery = new FakeDelivery({ initialAttempt: 3, behavior: throwing('boom') })

    await retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 50 } }).dispatch(delivery)

    expect(delivery.forwards).toHaveLength(0)
    expect(delivery.recovered).toHaveLength(1)
    expect(delivery.commits).toEqual(['advance'])
  })

  it('goes straight to recovery for a non-retryable error, with retry levels left', async () => {
    const boom = new ErrBoom('bad')
    const delivery = new FakeDelivery({
      behavior: () => {
        throw boom
      },
      classify: () => false,
    })

    await retryTopics({ attempts: 3 }).dispatch(delivery)

    expect(delivery.forwards).toEqual([])
    expect(delivery.recovered).toHaveLength(1)
    expect(delivery.recovered[0]).toBe(boom)
    expect(delivery.commits).toEqual(['advance'])
  })

  it('describes a thrown value that is not an Error by its text when it forwards the record', async () => {
    const delivery = new FakeDelivery({
      behavior: () => {
        throw 'out of stock'
      },
    })

    await retryTopics({ attempts: 2 }).dispatch(delivery)

    expect(delivery.forwards).toHaveLength(1)
    expect(delivery.forwards[0]!.headers).toMatchObject({
      'x-exception-class': 'Error',
      'x-exception-message': 'out of stock',
    })
  })

  it('reports a failure it forwards to a retry topic', async () => {
    const boom = new ErrBoom('boom')
    const delivery = new ReportingDelivery({
      behavior: () => {
        throw boom
      },
    })

    await retryTopics({ attempts: 2 }).dispatch(delivery)

    expect(delivery.retrying).toHaveLength(1)
    expect(delivery.retrying[0]).toBe(boom)
    expect(delivery.forwards.map(forward => forward.topic)).toEqual(['orders-g-retry-0'])
  })

  it('forwards a nacked record to a retry topic without reporting a failure', async () => {
    const delivery = new ReportingDelivery({ behavior: () => undefined }, true)

    await retryTopics({ attempts: 2 }).dispatch(delivery)

    expect(delivery.retrying).toEqual([])
    expect(delivery.forwards.map(forward => [forward.topic, forward.headers?.['x-retry-attempt']])).toEqual([
      ['orders-g-retry-0', '2'],
    ])
    expect(delivery.commits).toEqual(['advance'])
  })

  it('commits a success without forwarding', async () => {
    const delivery = new FakeDelivery({ initialAttempt: 2, behavior: () => undefined })

    await retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 50 } }).dispatch(delivery)

    expect(delivery.commits).toEqual(['success'])
    expect(delivery.forwards).toHaveLength(0)
  })
})

describe('backoff validation', () => {
  const factories = [
    ['blockingRetry', blockingRetry],
    ['retryTopics', retryTopics],
  ] as const

  const invalid: BackOff[] = [
    { type: 'fixed', delay: -1 },
    { type: 'fixed', delay: MAX_TIMER_DELAY + 1 },
    { type: 'fixed', delay: Number.NaN },
    { type: 'exponential', delay: 100 * Millisecond, max: -1 },
  ]

  describe.each(factories)('%s', (_name, factory) => {
    it.each(invalid)('refuses the backoff %j, which no timer can wait', backoff => {
      let error: unknown
      try {
        factory({ attempts: 2, backoff })
      } catch (thrown) {
        error = thrown
      }

      expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
    })

    it.each<BackOff>([
      { type: 'fixed', delay: MAX_TIMER_DELAY },
      { type: 'exponential', delay: 100 * Millisecond, max: MAX_TIMER_DELAY },
    ])('accepts the backoff %j, the longest a timer can wait', backoff => {
      expect(() => factory({ attempts: 2, backoff })).not.toThrow()
    })

    it('refuses an exponential max one millisecond past what a timer can wait', () => {
      let error: unknown
      try {
        factory({ attempts: 2, backoff: { type: 'exponential', delay: 100 * Millisecond, max: MAX_TIMER_DELAY + 1 } })
      } catch (thrown) {
        error = thrown
      }

      expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
    })

    it('accepts a zero delay', () => {
      expect(() => factory({ attempts: 2, backoff: { type: 'fixed', delay: 0 } })).not.toThrow()
    })
  })
})

describe('retryTopics partitions', () => {
  it.each([0, 1.5, 2_147_483_648])('refuses %s, which a topic cannot be created with', partitions => {
    let error: unknown
    try {
      retryTopics({ attempts: 2 }, { partitions })
    } catch (thrown) {
      error = thrown
    }

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it('accepts 2147483647, the most the wire carries', () => {
    expect(() => retryTopics({ attempts: 2 }, { partitions: 2_147_483_647 })).not.toThrow()
  })
})
