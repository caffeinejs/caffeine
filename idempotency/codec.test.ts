import { describe, expect, it } from 'vitest'

import { jsonCodec } from './codec.js'

const roundTrip = (value: unknown): unknown => jsonCodec.decode(jsonCodec.encode(value))

describe('jsonCodec', () => {
  it('round-trips a Date to an equal Date', () => {
    const value = roundTrip(new Date('2026-11-29T10:00:00.000Z'))

    expect(value).toBeInstanceOf(Date)
    expect((value as Date).toISOString()).toBe('2026-11-29T10:00:00.000Z')
  })

  it('round-trips a bigint beyond the safe integer range', () => {
    expect(roundTrip(2n ** 70n)).toBe(2n ** 70n)
  })

  it('round-trips bytes, a Buffer coming back as a plain Uint8Array', () => {
    expect(roundTrip(new Uint8Array([0, 1, 255]))).toEqual(new Uint8Array([0, 1, 255]))
    expect(roundTrip(Buffer.from('hi'))).toEqual(new Uint8Array([104, 105]))
  })

  it('round-trips a Map and a Set with tagged values inside', () => {
    const map = new Map<unknown, unknown>([
      ['at', new Date('2026-01-01T00:00:00.000Z')],
      [1n, new Set([1, 2])],
    ])

    expect(roundTrip(map)).toEqual(map)
    expect(roundTrip(new Set(['a', 3n]))).toEqual(new Set(['a', 3n]))
  })

  it('round-trips undefined at the top level', () => {
    expect(roundTrip(undefined)).toBe(undefined)
  })

  it('round-trips tagged values nested in objects and arrays', () => {
    const value = { receipt: { id: 'r1', amount: 10n, at: new Date(0) }, lines: [new Uint8Array([7]), null] }

    expect(roundTrip(value)).toEqual(value)
  })

  it('keeps a plain object with a $caffeine key of its own as written', () => {
    const value = { $caffeine: 'date', value: 'not a date' }

    expect(roundTrip(value)).toEqual(value)
  })

  it('keeps a __proto__ member a member, without touching the prototype', () => {
    const decoded = jsonCodec.decode(new TextEncoder().encode('{"__proto__":{"polluted":true}}')) as object

    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype)
    expect(Object.hasOwn(decoded, '__proto__')).toBe(true)
  })

  it('keeps undefined apart from null as a Map key and a Set item', () => {
    const map = new Map<unknown, unknown>([
      [undefined, 'u'],
      [null, 'n'],
    ])

    expect(roundTrip(map)).toEqual(map)
    expect(roundTrip(new Set([undefined, null]))).toEqual(new Set([undefined, null]))
  })

  it('refuses an invalid Date with a TypeError', () => {
    expect(() => jsonCodec.encode({ at: new Date(Number.NaN) })).toThrow(TypeError)
  })

  it('refuses a function with a TypeError', () => {
    expect(() => jsonCodec.encode({ run: () => 1 })).toThrow(TypeError)
  })

  it('refuses a cycle with a TypeError', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic

    expect(() => jsonCodec.encode(cyclic)).toThrow(TypeError)
  })

  it('accepts the same object twice when it is not a cycle', () => {
    const shared = { id: 1 }

    expect(roundTrip([shared, shared])).toEqual([{ id: 1 }, { id: 1 }])
  })

  it('refuses a stream with a TypeError', () => {
    expect(() => jsonCodec.encode({ body: new ReadableStream() })).toThrow(TypeError)
  })

  it('refuses a symbol with a TypeError', () => {
    expect(() => jsonCodec.encode({ id: Symbol('x') })).toThrow(
      new TypeError('Cannot encode the outcome: it contains a symbol'),
    )
  })

  it('writes an undefined array item as null, as JSON does', () => {
    expect(roundTrip([1, undefined])).toEqual([1, null])
  })

  it('drops an undefined object member, as JSON does', () => {
    expect(Object.keys(roundTrip({ a: 1, b: undefined }) as object)).toEqual(['a'])
  })

  it('refuses an unknown tag on decode with a TypeError', () => {
    const bytes = new TextEncoder().encode('{"$caffeine":"nope"}')

    expect(() => jsonCodec.decode(bytes)).toThrow(new TypeError('Cannot decode the outcome: unknown tag "nope"'))
  })
})
