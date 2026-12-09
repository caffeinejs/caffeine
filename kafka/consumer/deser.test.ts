import { describe, expect, it } from 'vitest'

import { defaultDeserializers } from '../clients.js'
import type { KafkaMessage } from '../config.js'
import { extractDeserError, rawOf, wrapDeserializers } from './deser.js'

type Deserialize = (data?: Buffer | null, headers?: unknown, message?: unknown) => unknown

interface Input {
  key?: Buffer | null
  value?: Buffer | null
  metadata?: Record<PropertyKey, unknown>
}

// The record the library hands the deserializers: key, then value, with the same `mtc` object.
function consume(
  wrapped: ReturnType<typeof wrapDeserializers>,
  mtc: Input,
): { key: unknown; value: unknown; message: KafkaMessage } {
  const headers = new Map<string, string>()
  const key = (wrapped.key as Deserialize)(mtc.key, headers, mtc)
  const value = (wrapped.value as Deserialize)(mtc.value, headers, mtc)
  // The library merges the metadata the deserializers wrote into the message afterwards.
  const message = { key, value, metadata: { ...mtc.metadata } } as unknown as KafkaMessage
  return { key, value, message }
}

describe('wrapDeserializers', () => {
  it('keeps copies of the key and value bytes when asked', () => {
    const wrapped = wrapDeserializers(defaultDeserializers, true)
    const key = Buffer.from([0xff, 0x00])
    const value = Buffer.from('{"a":1}')
    const mtc: Input = { key, value }

    const { message } = consume(wrapped, mtc)
    const raw = rawOf(message)

    expect(raw).toEqual({ captured: true, orderKey: '\xff\x00', key: Buffer.from([0xff, 0x00]), value })
    expect(raw?.key).not.toBe(key)
    expect(raw?.value).not.toBe(value)

    mtc.key?.fill(0x41)
    mtc.value?.fill(0x41)
    expect(raw?.key).toEqual(Buffer.from([0xff, 0x00]))
    expect(raw?.value).toEqual(Buffer.from('{"a":1}'))
  })

  it('keeps the key snapshot when a key deserializer changes its input', () => {
    const wrapped = wrapDeserializers(
      {
        ...defaultDeserializers,
        key: ((data: Buffer) => {
          data.fill(0)
          return 'zeroed'
        }) as never,
      },
      true,
    )

    const { message } = consume(wrapped, { key: Buffer.from([0xff, 0x01]), value: Buffer.from('1') })

    expect(rawOf(message)).toEqual({
      captured: true,
      orderKey: '\xff\x01',
      key: Buffer.from([0xff, 0x01]),
      value: Buffer.from('1'),
    })
  })

  it('keeps the capture when a value deserializer replaces the metadata', () => {
    const wrapped = wrapDeserializers(
      {
        ...defaultDeserializers,
        value: ((_data: Buffer, _headers: unknown, mtc: Input) => {
          mtc.metadata = { other: 1 }
          return 'replaced'
        }) as never,
      },
      true,
    )

    const { message } = consume(wrapped, { key: Buffer.from('k'), value: Buffer.from('v') })

    expect(message.metadata.other).toBe(1)
    expect(rawOf(message)).toEqual({
      captured: true,
      orderKey: 'k',
      key: Buffer.from('k'),
      value: Buffer.from('v'),
    })
  })

  it('keeps only the order key when bytes are not needed', () => {
    const wrapped = wrapDeserializers(defaultDeserializers, false)

    const { message } = consume(wrapped, { key: Buffer.from([0xff, 0x00]), value: Buffer.from('{"a":1}') })

    expect(rawOf(message)).toEqual({ captured: false, orderKey: '\xff\x00' })
  })

  it('keeps a null value as null', () => {
    const wrapped = wrapDeserializers({ ...defaultDeserializers, value: (() => null) as never }, true)

    const { message } = consume(wrapped, { key: Buffer.from('k'), value: null })

    const raw = rawOf(message)
    expect(raw?.captured).toBe(true)
    expect(raw?.value).toBe(null)
  })

  it('keeps the bytes of a value that failed to deserialize', () => {
    const wrapped = wrapDeserializers(
      {
        ...defaultDeserializers,
        value: (() => {
          throw new Error('cannot decode')
        }) as never,
      },
      true,
    )

    const { message } = consume(wrapped, { key: Buffer.from('k'), value: Buffer.from('not json') })

    const failure = extractDeserError(message)?.error as Error | undefined
    expect(failure?.message).toBe('cannot decode')
    expect(rawOf(message)).toEqual({
      captured: true,
      orderKey: 'k',
      key: Buffer.from('k'),
      value: Buffer.from('not json'),
    })
  })

  it('hands the deserializers of a retry topic the topic the record came from', () => {
    const topics: string[] = []
    const value = (data?: Buffer | null, _headers?: unknown, input?: unknown): unknown => {
      topics.push((input as { topic: string }).topic)
      return data?.toString()
    }
    const wrapped = wrapDeserializers({ value: value as never }, false, new Map([['orders-g-retry-0', 'orders']]))
    const retried = { topic: 'orders-g-retry-0', key: null, value: Buffer.from('a') }
    const source = { topic: 'orders', key: null, value: Buffer.from('b') }

    consume(wrapped, retried)
    consume(wrapped, source)

    expect(topics).toEqual(['orders', 'orders'])
    // The record keeps the topic it was read from.
    expect(retried.topic).toBe('orders-g-retry-0')
  })

  it('hands the header deserializers of a retry topic the topic the record came from', () => {
    const topics: string[] = []
    const headerKey = (data?: Buffer | null, input?: unknown): unknown => {
      topics.push((input as { topic: string }).topic)
      return data?.toString()
    }
    const wrapped = wrapDeserializers(
      { headerKey: headerKey as never, headerValue: headerKey as never },
      false,
      new Map([['orders-g-retry-0', 'orders']]),
    )
    const retried = { topic: 'orders-g-retry-0' }

    ;(wrapped.headerKey as Deserialize)(Buffer.from('k'), retried)
    ;(wrapped.headerValue as Deserialize)(Buffer.from('v'), retried)

    expect(topics).toEqual(['orders', 'orders'])
    expect(retried.topic).toBe('orders-g-retry-0')
  })
})
