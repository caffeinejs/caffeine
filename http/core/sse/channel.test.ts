import { getEventListeners } from 'node:events'

import { Byte, KiB } from '@caffeinejs/std/bytes'
import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { ErrInvalidPayloadType } from '../server/answer.js'
import { SSEChannel, type SSEChannelDrop, type SSESubscription } from './channel.js'
import type { SSEFrame } from './sse.js'

function live(): AbortSignal {
  return new AbortController().signal
}

/** The next frame of `subscription`: the test fails when it has ended instead. */
async function frameOf(subscription: SSESubscription): Promise<SSEFrame> {
  const result = await subscription.next()
  if (result.done === true) {
    throw new Error('The subscription ended: a frame was expected')
  }
  return result.value
}

async function idOf(subscription: SSESubscription): Promise<string | undefined> {
  return (await frameOf(subscription)).id
}

function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('Nothing was thrown')
}

/** An event that encodes to `size` bytes: `data: ` and the two line ends take 8. */
function event(size: number): { data: string } {
  return { data: 'x'.repeat(size - 8) }
}

describe('SSEChannel', () => {
  it('hands every subscriber each event, in order', async () => {
    const channel = new SSEChannel()
    const a = channel.subscribe(live())
    const b = channel.subscribe(live())

    channel.publish({ id: '1', data: 'one' })
    channel.publish({ id: '2', data: 'two' })
    channel.publish({ id: '3', data: 'three' })

    expect([await idOf(a), await idOf(a), await idOf(a)]).toEqual(['1', '2', '3'])
    expect([await idOf(b), await idOf(b), await idOf(b)]).toEqual(['1', '2', '3'])
  })

  it('encodes an event once for all subscribers', async () => {
    const channel = new SSEChannel()
    const a = channel.subscribe(live())
    const b = channel.subscribe(live())

    let calls = 0

    channel.publish({
      id: '1',
      data: {
        toJSON() {
          calls++
          return { n: 1 }
        },
      },
    })

    expect(await frameOf(a)).toBe(await frameOf(b))
    expect(calls).toBe(1)
  })

  it("shows a frame's id", async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())

    channel.publish({ id: '7', data: 'x' })
    channel.publish('plain text')

    expect(await idOf(subscription)).toBe('7')
    expect(await idOf(subscription)).toBe(undefined)
  })

  it("reads an event's id once", async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())
    let reads = 0

    channel.publish({
      get id() {
        reads++
        return String(reads)
      },
      data: 'x',
    })

    expect(await idOf(subscription)).toBe('1')
    expect(reads).toBe(1)
  })

  it('keeps an event published before the first read', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())

    channel.publish({ id: '1', data: 'early' })

    expect(await idOf(subscription)).toBe('1')
  })

  it('hands a waiting reader the event at once', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())
    const pending = subscription.next()

    channel.publish({ id: '1', data: 'x' })

    const result = await pending
    expect(result.done).toBe(false)
    expect(result.value?.id).toBe('1')
  })

  it('answers overlapping reads in the order they were made', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())
    const first = subscription.next()
    const second = subscription.next()

    channel.publish({ id: '1', data: 'a' })
    channel.publish({ id: '2', data: 'b' })

    const [one, two] = await Promise.all([first, second])
    expect(one.value?.id).toBe('1')
    expect(two.value?.id).toBe('2')
  })

  it('returns how many subscribers took the event', () => {
    const channel = new SSEChannel()

    expect(channel.publish('nobody')).toBe(0)

    channel.subscribe(live())
    channel.subscribe(live())

    expect(channel.publish('both')).toBe(2)
  })

  it('refuses an event SSE() would refuse, and reaches no subscriber', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())

    const error = thrown(() => channel.publish({ event: 'a\nb' }))
    channel.publish({ id: '1', data: 'valid' })

    expect(error).toBeInstanceOf(ErrInvalidPayloadType)
    expect((error as ErrInvalidPayloadType).code).toBe('ERR_INVALID_PAYLOAD_TYPE')
    expect(await idOf(subscription)).toBe('1')
  })

  it('refuses an event whose Proxy throws on its prototype as it refuses a throwing getter, without quoting its error', () => {
    const secret = 'secret-value'
    const getter = thrown(() =>
      new SSEChannel().publish({
        get data(): string {
          throw new Error(secret)
        },
      }),
    )
    const error = thrown(() =>
      new SSEChannel().publish(
        new Proxy(
          {},
          {
            getPrototypeOf: () => {
              throw new Error(secret)
            },
          },
        ),
      ),
    )

    expect(error).toBeInstanceOf(ErrInvalidPayloadType)
    expect((error as ErrInvalidPayloadType).code).toBe('ERR_INVALID_PAYLOAD_TYPE')
    expect((error as Error).message).not.toContain(secret)
    // One message for both, so a client cannot tell them apart.
    expect((error as Error).message).toBe((getter as Error).message)
  })

  it('drops a subscriber that falls maxBuffered events behind', async () => {
    const channel = new SSEChannel({ maxBuffered: 2 })
    const subscription = channel.subscribe(live())

    expect(channel.publish({ id: '1', data: 'a' })).toBe(1)
    expect(channel.publish({ id: '2', data: 'b' })).toBe(1)
    expect(channel.publish({ id: '3', data: 'c' })).toBe(0)

    expect(channel.subscribers).toBe(0)
    expect((await subscription.next()).done).toBe(true)
  })

  it('drops a subscriber 256 events behind by default', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())

    for (let id = 1; id <= 256; id++) {
      expect(channel.publish({ id: String(id), data: 'x' })).toBe(1)
    }
    expect(channel.publish({ id: '257', data: 'x' })).toBe(0)

    expect(channel.subscribers).toBe(0)
    expect((await subscription.next()).done).toBe(true)
  })

  it.each([
    ['one byte under', 9, 1, 1, false],
    ['at', 10, 1, 1, false],
    ['one byte over', 11, 0, 0, true],
  ] as const)(
    'drops a subscriber only once its queued events pass maxBufferedSize: %s',
    async (_, size, taken, subscribers, done) => {
      const channel = new SSEChannel({ maxBufferedSize: 30 * Byte })
      const subscription = channel.subscribe(live())

      expect(channel.publish(event(20))).toBe(1)
      expect(channel.publish(event(size))).toBe(taken)

      expect(channel.subscribers).toBe(subscribers)
      expect((await subscription.next()).done).toBe(done)
    },
  )

  it.each([
    ['é', 1, 1],
    ['€', 0, 0],
  ] as const)('counts an event in encoded bytes, not characters: %s', (data, taken, subscribers) => {
    const channel = new SSEChannel({ maxBufferedSize: 10 * Byte })
    channel.subscribe(live())

    expect(channel.publish({ data })).toBe(taken)
    expect(channel.subscribers).toBe(subscribers)
  })

  it.each([
    ['fills it to the limit', 10, 1, 1],
    ['passes it by one byte', 11, 0, 0],
  ] as const)(
    'frees the bytes of the event read, and only those: the next event %s',
    async (_, size, taken, subscribers) => {
      const channel = new SSEChannel({ maxBufferedSize: 30 * Byte })
      const subscription = channel.subscribe(live())

      expect(channel.publish(event(10))).toBe(1)
      expect(channel.publish(event(20))).toBe(1)
      await frameOf(subscription)
      expect(channel.publish(event(size))).toBe(taken)

      expect(channel.subscribers).toBe(subscribers)
    },
  )

  it('drops a subscriber not reading an event larger than maxBufferedSize, and hands it to one waiting', async () => {
    const channel = new SSEChannel({ maxBufferedSize: 30 * Byte })
    const a = channel.subscribe(live())
    const b = channel.subscribe(live())
    const waiting = a.next()

    expect(channel.publish({ id: '1', data: 'x'.repeat(40) })).toBe(1)

    expect((await waiting).value?.id).toBe('1')
    expect((await b.next()).done).toBe(true)
    expect(channel.subscribers).toBe(1)
    // The event handed over was never queued, so the whole limit is left for the next: 30 bytes, `id: 2` included.
    expect(channel.publish({ id: '2', ...event(24) })).toBe(1)
    expect(await idOf(a)).toBe('2')
  })

  it('drops a subscriber 256 KiB behind by default', () => {
    const channel = new SSEChannel({ maxBuffered: 1024 })
    channel.subscribe(live())

    for (let n = 0; n < 64; n++) {
      expect(channel.publish(event(4 * KiB))).toBe(1)
    }
    expect(channel.publish(event(8))).toBe(0)

    expect(channel.subscribers).toBe(0)
  })

  it('drops a subscriber one byte past 256 KiB by default', () => {
    const channel = new SSEChannel()
    channel.subscribe(live())

    expect(channel.publish(event(256 * KiB - 7))).toBe(1)
    expect(channel.publish(event(8))).toBe(0)

    expect(channel.subscribers).toBe(0)
  })

  it.each([
    ['maxBuffered', { maxBuffered: 1 }],
    ['maxBufferedSize', { maxBufferedSize: 10 * Byte }],
  ] as const)('tells onDrop which limit dropped a subscriber, and which subscription: %s', (limit, options) => {
    const drops: SSEChannelDrop[] = []
    const channel = new SSEChannel({ ...options, onDrop: drop => drops.push(drop) })
    const subscription = channel.subscribe(live())

    channel.publish(event(9))
    channel.publish(event(9))

    expect(drops).toHaveLength(1)
    expect(drops[0]?.limit).toBe(limit)
    expect(drops[0]?.subscription).toBe(subscription)
  })

  it('reports maxBuffered when one event passes both limits', () => {
    const drops: SSEChannelDrop[] = []
    const channel = new SSEChannel({
      maxBuffered: 1,
      maxBufferedSize: 10 * Byte,
      onDrop: drop => drops.push(drop),
    })
    channel.subscribe(live())

    channel.publish(event(9))
    channel.publish(event(9))

    expect(drops).toHaveLength(1)
    expect(drops[0]?.limit).toBe('maxBuffered')
  })

  it('reports every drop once publish() has delivered to the others, whatever onDrop throws', async () => {
    const reported: SSESubscription[] = []
    let calls = 0
    const channel: SSEChannel = new SSEChannel({
      maxBuffered: 1,
      onDrop: drop => {
        reported.push(drop.subscription)
        if (calls++ === 0) {
          channel.close()
        }
        throw new Error('report failed')
      },
    })
    const slow1 = channel.subscribe(live())
    const slow2 = channel.subscribe(live())
    const fast = channel.subscribe(live())

    expect(channel.publish({ id: '1', data: 'a' })).toBe(3)
    expect(await idOf(fast)).toBe('1')
    // A report run before `fast` took the frame would have closed the channel first, and `fast` would have refused it.
    expect(channel.publish({ id: '2', data: 'b' })).toBe(1)

    expect(reported).toHaveLength(2)
    expect(reported).toContain(slow1)
    expect(reported).toContain(slow2)
    expect(await idOf(fast)).toBe('2')
    expect((await fast.next()).done).toBe(true)
  })

  it('ignores an onDrop that rejects: no unhandled rejection, and publish() returns its count', async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    let calls = 0
    let first: number
    let second: number

    try {
      const channel = new SSEChannel({
        maxBuffered: 1,
        onDrop: async () => {
          calls++
          throw new Error('report failed')
        },
      })
      channel.subscribe(live())

      first = channel.publish(event(9))
      second = channel.publish(event(9))
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', listener)
    }

    expect(first).toBe(1)
    expect(second).toBe(0)
    expect(calls).toBe(1)
    expect(unhandled).toEqual([])
  })

  it('does not report an abort, a return() or close() as a drop', async () => {
    const drops: SSEChannelDrop[] = []
    const channel = new SSEChannel({ onDrop: drop => drops.push(drop) })
    const controller = new AbortController()
    channel.subscribe(controller.signal)
    const returned = channel.subscribe(live())
    channel.subscribe(live())

    controller.abort()
    await returned.return()

    expect(channel.publish({ id: '1', data: 'a' })).toBe(1)
    channel.close()

    expect(drops).toEqual([])
  })

  it('keeps serving the others when one is dropped', async () => {
    const channel = new SSEChannel({ maxBuffered: 2 })
    const slow = channel.subscribe(live())
    const fast = channel.subscribe(live())
    const read: (string | undefined)[] = []

    expect(channel.publish({ id: '1', data: 'a' })).toBe(2)
    read.push(await idOf(fast))
    expect(channel.publish({ id: '2', data: 'b' })).toBe(2)
    read.push(await idOf(fast))
    expect(channel.publish({ id: '3', data: 'c' })).toBe(1)
    read.push(await idOf(fast))

    expect(read).toEqual(['1', '2', '3'])
    expect(channel.subscribers).toBe(1)
    expect((await slow.next()).done).toBe(true)
  })

  it('ends a subscription whose signal aborts, a waiting read included', async () => {
    const channel = new SSEChannel()
    const controller = new AbortController()
    const subscription = channel.subscribe(controller.signal)
    const pending = subscription.next()
    expect(channel.subscribers).toBe(1)

    controller.abort()

    expect((await pending).done).toBe(true)
    expect(channel.subscribers).toBe(0)
  })

  it('ends at once a subscription made with an aborted signal', async () => {
    const channel = new SSEChannel()

    const subscription = channel.subscribe(AbortSignal.abort())

    expect((await subscription.next()).done).toBe(true)
    expect(channel.subscribers).toBe(0)
  })

  it('leaves the channel on return()', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())
    expect(channel.subscribers).toBe(1)

    const result = await subscription.return()

    expect(result.done).toBe(true)
    expect(channel.subscribers).toBe(0)
  })

  it('delivers what was published before close, then ends', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())

    channel.publish({ id: '1', data: 'a' })
    channel.publish({ id: '2', data: 'b' })
    channel.close()

    expect(channel.subscribers).toBe(0)
    expect(await idOf(subscription)).toBe('1')
    expect(await idOf(subscription)).toBe('2')
    expect((await subscription.next()).done).toBe(true)
  })

  it('ends waiting reads when closed', async () => {
    const channel = new SSEChannel()
    const subscription = channel.subscribe(live())
    const first = subscription.next()
    const second = subscription.next()

    channel.close()

    const [one, two] = await Promise.all([first, second])
    expect(one.done).toBe(true)
    expect(two.done).toBe(true)
  })

  it('ends at once a subscription made after close, and publishes to nobody', async () => {
    const channel = new SSEChannel()
    channel.close()

    const subscription = channel.subscribe(live())

    expect((await subscription.next()).done).toBe(true)
    expect(channel.publish('x')).toBe(0)
  })

  it('lets go of a long-lived signal once a closed subscription was read to its end', async () => {
    const owner = new AbortController()
    const channel = new SSEChannel()
    const subscription = channel.subscribe(owner.signal)
    channel.publish({ id: '1', data: 'a' })
    channel.close()

    // A frame is still queued: an abort may yet drop it.
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(1)
    expect(await idOf(subscription)).toBe('1')

    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
    expect((await subscription.next()).done).toBe(true)
  })

  it('lets go of a long-lived signal when the channel closes with nothing queued, or was closed already', () => {
    const owner = new AbortController()
    const open = new SSEChannel()
    open.subscribe(owner.signal)
    open.close()
    const closed = new SSEChannel()
    closed.close()
    closed.subscribe(owner.signal)

    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
  })

  it('still refuses a bad event once closed', () => {
    const channel = new SSEChannel()
    channel.close()

    const error = thrown(() => channel.publish({ event: 'a\nb' }))

    expect(error).toBeInstanceOf(ErrInvalidPayloadType)
    expect((error as ErrInvalidPayloadType).code).toBe('ERR_INVALID_PAYLOAD_TYPE')
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5'])(
    'refuses a maxBuffered that is not an integer of at least 1: %s',
    maxBuffered => {
      const error = thrown(() => new SSEChannel({ maxBuffered } as never))

      expect(error).toBeInstanceOf(ErrConfiguration)
      expect((error as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    },
  )

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '5'])(
    'refuses a maxBufferedSize that is not a whole number of bytes above 0: %s',
    maxBufferedSize => {
      const error = thrown(() => new SSEChannel({ maxBufferedSize } as never))

      expect(error).toBeInstanceOf(ErrConfiguration)
      expect((error as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    },
  )

  it.each([null, 'x', 5, {}])('refuses an onDrop that is not a function: %s', onDrop => {
    const error = thrown(() => new SSEChannel({ onDrop } as never))

    expect(error).toBeInstanceOf(ErrConfiguration)
    expect((error as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it('refuses an option it does not know', () => {
    const error = thrown(() => new SSEChannel({ maxBuffer: 2 } as never))

    expect(error).toBeInstanceOf(ErrConfiguration)
    expect((error as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it.each([null, 'x', 5, [], () => undefined])('refuses options that are not an object: %s', options => {
    const error = thrown(() => new SSEChannel(options as never))

    expect(error).toBeInstanceOf(ErrConfiguration)
    expect((error as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })
})
