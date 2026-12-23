import { subscribe, tracingChannel, unsubscribe } from 'node:diagnostics_channel'
import { inspect } from 'node:util'

import { describe, expect, it, vi } from 'vitest'

import type { KafkaMessage } from '../config.js'
import {
  ErrKafka,
  ErrKafkaInvalidRetryAttempt,
  ErrKafkaNackExhausted,
  ErrKafkaSend,
  ErrKafkaStreamEnded,
} from '../errors.js'
import {
  errorView,
  failureChannel,
  handleChannel,
  KAFKA_CHANNELS,
  lagChannel,
  recordEvent,
  sendChannel,
  traced,
  type KafkaSendContext,
} from './observability.js'

function message(value: unknown): KafkaMessage {
  return {
    key: 'k1',
    value,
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

describe('KAFKA_CHANNELS', () => {
  it('names the five channels under caffeinejs:kafka', () => {
    expect(KAFKA_CHANNELS).toStrictEqual({
      send: 'caffeinejs:kafka:send',
      write: 'caffeinejs:kafka:write',
      handle: 'caffeinejs:kafka:handle',
      failure: 'caffeinejs:kafka:failure',
      lag: 'caffeinejs:kafka:lag',
    })
  })

  it('publishes the failure and lag channels on the names the subscribers use', () => {
    const failures: unknown[] = []
    const lags: unknown[] = []
    const onFailure = (payload: unknown): void => void failures.push(payload)
    const onLag = (payload: unknown): void => void lags.push(payload)
    subscribe(KAFKA_CHANNELS.failure, onFailure)
    subscribe(KAFKA_CHANNELS.lag, onLag)

    try {
      const failure = { stage: 'retry' }
      const lag = { groupID: 'g' }
      failureChannel.publish(failure)
      lagChannel.publish(lag)

      expect(failures).toStrictEqual([failure])
      expect(lags).toStrictEqual([lag])
      expect(failures[0]).toBe(failure)
      expect(lags[0]).toBe(lag)
    } finally {
      unsubscribe(KAFKA_CHANNELS.failure, onFailure)
      unsubscribe(KAFKA_CHANNELS.lag, onLag)
    }
  })
})

describe('traced', () => {
  const context = (): KafkaSendContext => ({ instance: 'default', records: [] })

  it('calls fn with undefined and builds no context when nothing subscribes', async () => {
    const build = vi.fn(context)

    const result = await traced(sendChannel, build, ctx => Promise.resolve(ctx))

    expect(result).toBeUndefined()
    expect(build).toHaveBeenCalledTimes(0)
  })

  it('gives start, asyncEnd and fn the same context, built once', async () => {
    const starts: KafkaSendContext[] = []
    const ends: KafkaSendContext[] = []
    const subscribers = {
      start: (ctx: KafkaSendContext) => void starts.push(ctx),
      asyncEnd: (ctx: KafkaSendContext) => void ends.push(ctx),
    }
    // Subscribing through the public name proves the internal channel is the published one.
    tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).subscribe(subscribers)
    const built = context()
    const build = vi.fn(() => built)

    try {
      const seen = await traced(sendChannel, build, ctx => Promise.resolve(ctx))

      expect(seen).toBe(built)
      expect(starts).toHaveLength(1)
      expect(starts[0]).toBe(built)
      expect(ends).toHaveLength(1)
      expect(ends[0]).toBe(built)
      expect(build).toHaveBeenCalledTimes(1)
      expect('error' in built).toBe(false)
    } finally {
      tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).unsubscribe(subscribers)
    }
  })

  it('sets error on the context and rethrows the rejection itself', async () => {
    const ends: KafkaSendContext[] = []
    const subscribers = { asyncEnd: (ctx: KafkaSendContext) => void ends.push(ctx) }
    tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).subscribe(subscribers)
    const built = context()
    const boom = new Error('boom')

    try {
      const rejected = await traced(
        sendChannel,
        () => built,
        () => Promise.reject(boom),
      ).then(
        () => undefined,
        (error: unknown) => error,
      )

      expect(rejected).toBe(boom)
      expect(ends).toHaveLength(1)
      expect(ends[0]).toBe(built)
      expect(built.error).toBe(boom)
    } finally {
      tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).unsubscribe(subscribers)
    }
  })

  it('publishes the handle channel under its own name', async () => {
    const starts: unknown[] = []
    const subscribers = { start: (ctx: unknown) => void starts.push(ctx) }
    tracingChannel(KAFKA_CHANNELS.handle).subscribe(subscribers)
    const event = Object.assign(recordEvent('default', 'g', message('v')), { wrap: () => undefined })

    try {
      await traced(
        handleChannel,
        () => event,
        () => Promise.resolve(),
      )

      expect(starts).toHaveLength(1)
      expect(starts[0]).toBe(event)
    } finally {
      tracingChannel(KAFKA_CHANNELS.handle).unsubscribe(subscribers)
    }
  })
})

describe('recordEvent', () => {
  it('has exactly five own enumerable keys, with the record and the records apart from them', () => {
    const record = message('v')

    const event = recordEvent('default', 'g', record)

    expect(Object.keys(event)).toStrictEqual(['instance', 'groupID', 'topic', 'partition', 'offset'])
    expect({ ...event }).toStrictEqual({ instance: 'default', groupID: 'g', topic: 'orders', partition: 3, offset: 7n })
    expect(event.record).toBe(record)
    expect(Object.getOwnPropertyDescriptor(event, 'record')?.enumerable).toBe(false)
    expect(Object.getOwnPropertyDescriptor(event, 'records')?.enumerable).toBe(false)
  })

  it('holds the record alone as its records unless given others', () => {
    const record = message('v')

    expect(recordEvent('default', 'g', record).records).toStrictEqual([record])
  })

  it('holds the records it is given, first one as the record, in a frozen copy', () => {
    const first = message('a')
    const second = { ...message('b'), offset: 8n }
    const given = [first, second]

    const event = recordEvent('default', 'g', first, given)

    expect(event.records).toStrictEqual([first, second])
    expect(event.records[1]).toBe(second)
    expect(event.records).not.toBe(given)
    expect(Object.isFrozen(event.records)).toBe(true)
    expect(event.record).toBe(first)
    expect(event.offset).toBe(7n)
  })

  it('keeps its records when the array it was given changes afterwards', () => {
    const first = message('a')
    const given = [first, message('b')]

    const event = recordEvent('default', 'g', first, given)
    given.length = 0

    expect(event.records).toHaveLength(2)
  })

  it('leaves the record value out of what a logger prints, and the control shows the check can fail', () => {
    const value = 'unique-value-8f3a1c'
    const record = message(value)

    const event = recordEvent('default', 'g', record)
    const control = {
      instance: 'default',
      groupID: 'g',
      topic: 'orders',
      partition: 3,
      offset: 7n,
      record,
      records: [record],
    }

    expect(inspect(event, { depth: Infinity })).not.toContain(value)
    expect(JSON.stringify({ ...event, offset: String(event.offset) })).not.toContain(value)
    expect(JSON.stringify({ ...event, offset: String(event.offset) })).not.toContain('records')
    expect(inspect(control, { depth: Infinity })).toContain(value)
  })
})

describe('errorView', () => {
  it('keeps the type, the code and the message of an ErrKafkaSend at minimal', () => {
    const error = new ErrKafkaSend([{ topic: 't', value: 'v' }], 'reason', { cause: new Error('inner') })

    expect(errorView(error, 'minimal')).toStrictEqual({
      type: 'ErrKafkaSend',
      code: 'ERR_KAFKA_SEND',
      message: error.message,
    })
  })

  it.each([
    ['ErrKafkaNackExhausted', new ErrKafkaNackExhausted('t', 3), 'ERR_KAFKA_NACK_EXHAUSTED'],
    ['ErrKafkaStreamEnded', new ErrKafkaStreamEnded('g'), 'ERR_KAFKA_STREAM_ENDED'],
  ])('keeps the message of %s at minimal', (type, error, code) => {
    expect(errorView(error, 'minimal')).toStrictEqual({ type, code, message: error.message })
  })

  it('leaves the message of any other Kafka error out at minimal', () => {
    const attempt = new ErrKafkaInvalidRetryAttempt('t', 'marker-1')
    const plain = new ErrKafka('marker-2', 'ERR_X')

    const attemptView = errorView(attempt, 'minimal')
    const plainView = errorView(plain, 'minimal')

    expect(attemptView).toStrictEqual({ type: 'ErrKafkaInvalidRetryAttempt', code: 'ERR_KAFKA_INVALID_RETRY_ATTEMPT' })
    expect(plainView).toStrictEqual({ type: 'ErrKafka', code: 'ERR_X' })
    expect(JSON.stringify(attemptView)).not.toContain('marker-1')
    expect(JSON.stringify(plainView)).not.toContain('marker-2')
  })

  it('gives a built-in error its type alone at minimal, and its message at message, with no stack or cause', () => {
    const error = new SyntaxError('quotes marker-3', { cause: new Error('inner') })

    expect(errorView(error, 'minimal')).toStrictEqual({ type: 'SyntaxError' })
    expect(errorView(error, 'message')).toStrictEqual({ type: 'SyntaxError', message: 'quotes marker-3' })
  })

  it('adds the code only when it is a string', () => {
    const withCode = Object.assign(new Error('m'), { code: 'E1' })
    const numeric = Object.assign(new Error('m'), { code: 5 })

    expect(errorView(withCode, 'minimal')).toStrictEqual({ type: 'Error', code: 'E1' })
    expect(errorView(withCode, 'message')).toStrictEqual({ type: 'Error', code: 'E1', message: 'm' })
    expect(errorView(numeric, 'minimal')).toStrictEqual({ type: 'Error' })
  })

  it('reports _OTHER for a value with no non-empty string name', () => {
    expect(errorView('x', 'minimal')).toStrictEqual({ type: '_OTHER' })
    expect(errorView('x', 'message')).toStrictEqual({ type: '_OTHER', message: 'x' })
    expect(errorView(undefined, 'minimal')).toStrictEqual({ type: '_OTHER' })
    expect(errorView({ name: '', message: 'm' }, 'message')).toStrictEqual({ type: '_OTHER', message: 'm' })
    expect(errorView({ name: 7, message: 'm' }, 'message')).toStrictEqual({ type: '_OTHER', message: 'm' })
  })

  // Parsed JSON from an upstream answer, rejected as it is: its `toString` is data, not a function.
  it('describes a value that cannot be turned into text by its type tag instead of throwing', () => {
    expect(errorView({ toString: 'unavailable' }, 'message')).toStrictEqual({
      type: '_OTHER',
      message: '[object Object]',
    })
    expect(errorView({ message: { toString: 'unavailable' } }, 'debug')).toStrictEqual({
      type: '_OTHER',
      message: '[object Object]',
    })
  })

  it('adds the stack and a cause chain of at most five at debug', () => {
    let error = new Error('c6')
    for (let i = 5; i >= 0; i--) {
      error = new Error(`c${i}`, { cause: error })
    }

    const view = errorView(error, 'debug') as Record<string, unknown>

    expect(view.type).toBe('Error')
    expect(view.message).toBe('c0')
    expect(view.stack).toBe(error.stack)
    const messages: unknown[] = []
    let stacks = 0
    let level: Record<string, unknown> | undefined = view.cause as Record<string, unknown> | undefined
    let last: Record<string, unknown> | undefined
    while (level !== undefined) {
      messages.push(level.message)
      stacks += typeof level.stack === 'string' ? 1 : 0
      last = level
      level = level.cause as Record<string, unknown> | undefined
    }
    expect(messages).toStrictEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
    expect(stacks).toBe(5)
    expect(last).toBeDefined()
    expect('cause' in last!).toBe(false)
  })

  it('shows a cause at debug and no cause at message', () => {
    const error = new Error('outer', { cause: new Error('inner') })

    expect(errorView(error, 'message')).toStrictEqual({ type: 'Error', message: 'outer' })
    expect(errorView(error, 'debug')).toStrictEqual({
      type: 'Error',
      message: 'outer',
      stack: error.stack,
      cause: { type: 'Error', message: 'inner', stack: (error.cause as Error).stack },
    })
  })
})
