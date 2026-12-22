import { MAX_TIMER_DELAY, Millisecond } from '@caffeinejs/std/duration'
import { describe, expect, it, vi } from 'vitest'

import type { ConsumerClient, ConsumerStream, KafkaMessage } from '../config.js'
import { ErrKafkaInvalidDuration } from '../errors.js'
import { KafkaProducer, type SendOptions } from '../producer.js'
import { KafkaContext, kSignals } from './context.js'

function fakeMessage(commit: () => void = () => {}): KafkaMessage {
  return {
    key: 'k1',
    value: { id: 7 },
    topic: 'orders',
    partition: 2,
    offset: 42n,
    timestamp: 99n,
    headers: new Map([['h', Buffer.from('v')]]),
    headerEntries: [['h', Buffer.from('v')]],
    leaderEpoch: 0,
    metadata: {},
    commit,
    toJSON: () => ({}) as never,
  }
}

function makeContext(message: KafkaMessage, producer: KafkaProducer): KafkaContext {
  return new KafkaContext({
    message,
    groupID: 'g1',
    instance: 'orders',
    consumer: {} as ConsumerClient,
    stream: {} as ConsumerStream,
    producer,
  })
}

describe('KafkaContext', () => {
  it('exposes the record metadata', () => {
    const ctx = makeContext(fakeMessage(), {} as KafkaProducer)
    expect(ctx.topic).toBe('orders')
    expect(ctx.partition).toBe(2)
    expect(ctx.offset).toBe(42n)
    expect(ctx.timestamp).toBe(99n)
    expect(ctx.key).toBe('k1')
    expect(ctx.value).toEqual({ id: 7 })
    expect(ctx.headers.get('h')).toEqual(Buffer.from('v'))
    expect(ctx.groupID).toBe('g1')
    expect(ctx.instance).toBe('orders')
    expect(ctx.attempt).toBe(1)
  })

  it('ack() commits the message and marks the signal', async () => {
    const commit = vi.fn()
    const ctx = makeContext(fakeMessage(commit), {} as KafkaProducer)

    await ctx.ack()

    expect(commit).toHaveBeenCalledTimes(1)
    expect(ctx[kSignals].acked).toBe(true)
  })

  it('commit() commits the message, as ack() does', async () => {
    const commit = vi.fn()
    const ctx = makeContext(fakeMessage(commit), {} as KafkaProducer)

    await ctx.commit()

    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('nack() does not commit', () => {
    const commit = vi.fn()
    const ctx = makeContext(fakeMessage(commit), {} as KafkaProducer)

    ctx.nack(1500 * Millisecond)

    expect(commit).not.toHaveBeenCalled()
  })

  it.each([-1 * Millisecond, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_DELAY + 1 * Millisecond])(
    'nack() refuses the delay %s, which a timer cannot wait for',
    delay => {
      const ctx = makeContext(fakeMessage(), {} as KafkaProducer)

      let thrown: unknown
      try {
        ctx.nack(delay)
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ErrKafkaInvalidDuration)
      expect((thrown as ErrKafkaInvalidDuration).code).toBe('ERR_KAFKA_INVALID_DURATION')
    },
  )

  it.each([0, MAX_TIMER_DELAY])('nack() does not refuse the delay %s, a bound of what a timer can wait for', delay => {
    const ctx = makeContext(fakeMessage(), {} as KafkaProducer)

    expect(() => ctx.nack(delay)).not.toThrow()
  })

  it('send() proxies the instance KafkaProducer and resolves its result', async () => {
    const result = { offsets: [{ topic: 'other', partition: 0, offset: 3n }] }
    const send = vi.fn().mockResolvedValue(result)
    const producer = { send } as unknown as KafkaProducer
    const ctx = makeContext(fakeMessage(), producer)

    expect(await ctx.send('other', { hi: 1 }, { key: 'kk' })).toBe(result)

    expect(send).toHaveBeenCalledWith('other', { hi: 1 }, { key: 'kk' })
  })

  it("send() forwards only the record's fields, whatever else the options object holds", async () => {
    const send = vi.fn().mockResolvedValue({})
    const ctx = makeContext(fakeMessage(), { send } as unknown as KafkaProducer)
    const options: SendOptions = { key: 'k', acks: 'none', idempotent: false }

    await ctx.send('t', 1, options)

    expect(send.mock.calls[0]?.[2]).toStrictEqual({
      key: 'k',
      headers: undefined,
      partition: undefined,
      timestamp: undefined,
      metadata: undefined,
    })
  })

  it("send() resolves the producer's result under acks none", async () => {
    const result = { unwritableNodes: [] }
    const producer = { send: vi.fn().mockResolvedValue(result) } as unknown as KafkaProducer
    const ctx = makeContext(fakeMessage(), producer)

    expect(await ctx.send('other', { hi: 1 })).toBe(result)
  })

  it('names the topic a retry-topic record came from, and its own topic for any other', () => {
    const message = { ...fakeMessage(), topic: 'orders-g1-retry-0' }
    const init = {
      message,
      groupID: 'g1',
      instance: 'orders',
      consumer: {} as ConsumerClient,
      stream: {} as ConsumerStream,
      producer: {} as KafkaProducer,
    }

    expect(new KafkaContext({ ...init, sourceTopic: 'orders' }).sourceTopic).toBe('orders')
    expect(new KafkaContext(init).sourceTopic).toBe('orders-g1-retry-0')
  })

  it('hands over the consumer and the stream the record was read from', () => {
    const consumer = {} as ConsumerClient
    const stream = {} as ConsumerStream
    const ctx = new KafkaContext({
      message: fakeMessage(),
      groupID: 'g1',
      instance: 'orders',
      consumer,
      stream,
      producer: {} as KafkaProducer,
    })

    expect(ctx.consumer).toBe(consumer)
    expect(ctx.stream).toBe(stream)
  })
})
