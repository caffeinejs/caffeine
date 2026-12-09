import { getEventListeners } from 'node:events'

import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { ErrInvalidPayloadType } from '../server/answer.js'
import { SSEChannel, type SSESubscription } from './channel.js'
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
