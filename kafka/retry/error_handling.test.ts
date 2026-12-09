import { MAX_TIMER_DELAY, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { KafkaMessage } from '../config.js'
import { kRaw, type RawRecord } from '../consumer/deser.js'
import { kSendBytes } from '../symbols.js'
import type { KafkaTemplate } from '../template.js'
import { buildClassifier, deadLetterRecoverer, delayFor, sleep } from './error_handling.js'

type Outcome = { state: 'pending' } | { state: 'resolved' } | { state: 'rejected'; reason: unknown }

// Tracks how a promise settled, so a test can read it after a flush instead of awaiting something that may never end.
function track(promise: Promise<unknown>): { readonly outcome: Outcome } {
  const tracked: { outcome: Outcome } = { outcome: { state: 'pending' } }
  promise.then(
    () => {
      tracked.outcome = { state: 'resolved' }
    },
    (reason: unknown) => {
      tracked.outcome = { state: 'rejected', reason }
    },
  )
  return tracked
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

class ErrBad extends Error {
  override name = 'ErrBad'
}
class ErrTransient extends Error {
  override name = 'ErrTransient'
}

function fakeMessage(): KafkaMessage {
  return {
    key: 'k1',
    value: { id: 1 },
    topic: 'orders',
    partition: 3,
    offset: 7n,
    timestamp: 0n,
    headers: new Map(),
    headerEntries: [],
    leaderEpoch: 0,
    metadata: {},
    commit: () => {},
    toJSON: () => ({}) as never,
  }
}

describe('delayFor', () => {
  it('returns a constant delay for fixed backoff', () => {
    const backoff = { type: 'fixed', delay: 250 } as const
    expect(delayFor(backoff, 1)).toBe(250)
    expect(delayFor(backoff, 5)).toBe(250)
  })

  it('doubles (capped) for exponential backoff', () => {
    const backoff = { type: 'exponential', delay: 100, multiplier: 2, max: 500 } as const
    expect(delayFor(backoff, 1)).toBe(100)
    expect(delayFor(backoff, 2)).toBe(200)
    expect(delayFor(backoff, 3)).toBe(400)
    expect(delayFor(backoff, 4)).toBe(500) // capped
  })

  it('is zero without a backoff', () => {
    expect(delayFor(undefined, 3)).toBe(0)
  })

  it('caps an exponential delay with no max at the timer limit', () => {
    expect(delayFor({ type: 'exponential', delay: 1 * Second }, 40)).toBe(MAX_TIMER_DELAY)
  })

  it('keeps a zero exponential delay at zero however many attempts', () => {
    expect(delayFor({ type: 'exponential', delay: 0 }, 1025)).toBe(0)
  })
})

describe('sleep', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves after its delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const slept = track(sleep(1 * Second))

    await vi.advanceTimersByTimeAsync(999)
    expect(slept.outcome).toEqual({ state: 'pending' })

    await vi.advanceTimersByTimeAsync(1)
    expect(slept.outcome).toEqual({ state: 'resolved' })
  })

  it('waits whole milliseconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const slept = track(sleep(1.5 * Millisecond))

    await vi.advanceTimersByTimeAsync(1)
    expect(slept.outcome).toEqual({ state: 'pending' })

    await vi.advanceTimersByTimeAsync(1)
    expect(slept.outcome).toEqual({ state: 'resolved' })
  })

  it("rejects with the signal's reason when aborted mid-wait, so a stop never waits out a backoff", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const reason = new Error('stopping')
    const slept = track(sleep(1 * Minute, controller.signal))

    controller.abort(reason)
    await flush()

    expect(slept.outcome).toEqual({ state: 'rejected', reason })
  })

  it('rejects at once when the signal is already aborted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const reason = new Error('stopped')
    controller.abort(reason)

    const slept = track(sleep(1 * Minute, controller.signal))
    await flush()

    expect(slept.outcome).toEqual({ state: 'rejected', reason })
  })
})

describe('buildClassifier', () => {
  it('retries everything by default', () => {
    const classify = buildClassifier({})
    expect(classify(new ErrBad(), 1)).toBe(true)
  })

  it('never retries notRetryable exceptions', () => {
    const classify = buildClassifier({ notRetryable: [ErrBad] })
    expect(classify(new ErrBad(), 1)).toBe(false)
    expect(classify(new ErrTransient(), 1)).toBe(true)
  })

  it('retries only the allowlist when given', () => {
    const classify = buildClassifier({ retryable: [ErrTransient] })
    expect(classify(new ErrTransient(), 1)).toBe(true)
    expect(classify(new ErrBad(), 1)).toBe(false)
  })

  it('honours a custom classifier over the lists', () => {
    const classify = buildClassifier({ notRetryable: [ErrTransient], classifier: () => true })
    expect(classify(new ErrTransient(), 1)).toBe(true)
  })
})

describe('deadLetterRecoverer', () => {
  it('publishes to ${sourceTopic}-${groupId}.DLT with exception + provenance headers', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template)

    await recover(fakeMessage(), new ErrBad('boom'), {
      attempt: 3,
      sourceTopic: 'orders',
      groupId: 'g',
      instance: 'default',
    })

    expect(sendMessage).toHaveBeenCalledTimes(1)
    const message = sendMessage.mock.calls[0][0]
    expect(message.topic).toBe('orders-g.DLT')
    expect(message.key).toBe('k1')
    expect(message.value).toEqual({ id: 1 })
    expect(message.headers['x-exception-class']?.toString()).toBe('ErrBad')
    expect(message.headers['x-exception-message']?.toString()).toBe('boom')
    expect(message.headers['x-original-topic']?.toString()).toBe('orders')
    expect(message.headers['x-original-partition']?.toString()).toBe('3')
    expect(message.headers['x-original-offset']?.toString()).toBe('7')
    expect(message.headers['x-attempts']?.toString()).toBe('3')
    // A stack trace names the service's files and code: it is left out unless asked for.
    expect(message.headers['x-exception-stacktrace']).toBeUndefined()
  })

  it('adds the stack trace only when asked', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template, { stackTrace: true })
    const error = new ErrBad('boom')

    await recover(fakeMessage(), error, { attempt: 1, sourceTopic: 'orders', groupId: 'g', instance: 'default' })

    expect(sendMessage.mock.calls[0][0].headers['x-exception-stacktrace']).toBe(error.stack)
  })

  it('stamps the original coordinates a retry-topic record carries', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template)
    const record: KafkaMessage = {
      ...fakeMessage(),
      topic: 'orders-g-retry-0',
      partition: 1,
      offset: 2n,
      headers: new Map([
        ['x-original-partition', Buffer.from('3')],
        ['x-original-offset', Buffer.from('7')],
      ]),
    }

    await recover(record, new ErrBad('boom'), { attempt: 2, sourceTopic: 'orders', groupId: 'g', instance: 'default' })

    const message = sendMessage.mock.calls[0][0]
    expect(message.topic).toBe('orders-g.DLT')
    expect(message.headers['x-original-partition']?.toString()).toBe('3')
    expect(message.headers['x-original-offset']?.toString()).toBe('7')
  })

  it('stamps the record own coordinates on the source topic even when it carries original ones', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template)
    const record: KafkaMessage = {
      ...fakeMessage(),
      headers: new Map([
        ['x-original-partition', Buffer.from('9')],
        ['x-original-offset', Buffer.from('99')],
      ]),
    }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupId: 'g', instance: 'default' })

    const message = sendMessage.mock.calls[0][0]
    expect(message.headers['x-original-partition']?.toString()).toBe('3')
    expect(message.headers['x-original-offset']?.toString()).toBe('7')
  })

  it('sends the raw key and value bytes of a record that carries them', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const sendBytes = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage, [kSendBytes]: sendBytes } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template)
    const raw: RawRecord = { captured: true, orderKey: 'k1', key: Buffer.from('k1'), value: Buffer.from([0xff, 0x00]) }
    const record: KafkaMessage = { ...fakeMessage(), metadata: { [kRaw]: raw } }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupId: 'g', instance: 'default' })

    expect(sendMessage).not.toHaveBeenCalled()
    expect(sendBytes).toHaveBeenCalledTimes(1)
    const message = sendBytes.mock.calls[0][0]
    expect(message.topic).toBe('orders-g.DLT')
    expect(message.key).toEqual(Buffer.from('k1'))
    expect(message.value).toEqual(Buffer.from([0xff, 0x00]))
    expect(message.headers['x-exception-class']).toBe('ErrBad')
    expect(message.headers['x-original-offset']).toBe('7')
  })

  it('passes a Buffer from DeadLetterOptions.headers unchanged, with and without captured bytes', async () => {
    const bin = Buffer.from([0xff, 0x00, 0x80])
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const sendBytes = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage, [kSendBytes]: sendBytes } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template, { headers: () => ({ bin }) })
    const context = { attempt: 1, sourceTopic: 'orders', groupId: 'g', instance: 'default' }
    const raw: RawRecord = { captured: true, key: Buffer.from('k1'), value: Buffer.from('v') }

    await recover(fakeMessage(), new ErrBad('boom'), context)
    await recover({ ...fakeMessage(), metadata: { [kRaw]: raw } }, new ErrBad('boom'), context)

    expect(sendMessage.mock.calls[0][0].headers.bin).toBe(bin)
    expect(sendBytes.mock.calls[0][0].headers.bin).toBe(bin)
  })

  it('sends a captured null value as null', async () => {
    const sendBytes = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage: vi.fn(), [kSendBytes]: sendBytes } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template)
    const raw: RawRecord = { captured: true, key: Buffer.from('k1'), value: null }
    const record: KafkaMessage = { ...fakeMessage(), value: undefined, metadata: { [kRaw]: raw } }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupId: 'g', instance: 'default' })

    expect(sendBytes.mock.calls[0][0].value).toBe(null)
  })

  it('sends the deserialized key and value when the record kept no bytes', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const sendBytes = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage, [kSendBytes]: sendBytes } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template)
    const raw: RawRecord = { captured: false, orderKey: 'k1' }
    const record: KafkaMessage = { ...fakeMessage(), metadata: { [kRaw]: raw } }

    await recover(record, new ErrBad('boom'), { attempt: 1, sourceTopic: 'orders', groupId: 'g', instance: 'default' })

    expect(sendBytes).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0][0].key).toBe('k1')
    expect(sendMessage.mock.calls[0][0].value).toEqual({ id: 1 })
  })

  it('supports a custom topic', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const template = { sendMessage } as unknown as KafkaTemplate
    const recover = deadLetterRecoverer(template, { topic: record => `dead.${record.topic}` })

    await recover(fakeMessage(), new Error('x'), {
      attempt: 1,
      sourceTopic: 'orders',
      groupId: 'g',
      instance: 'default',
    })

    expect(sendMessage.mock.calls[0][0].topic).toBe('dead.orders')
  })
})
