import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { fingerprintOf } from './_fingerprint.js'
import { ErrIdempotencyConfiguration } from './errors.js'

describe('fingerprintOf', () => {
  it('hashes objects equal whatever order their keys were written in', () => {
    expect(fingerprintOf({ a: 1, b: { c: 2, d: 3 } })).toBe(fingerprintOf({ b: { d: 3, c: 2 }, a: 1 }))
  })

  it('tells arrays in another order apart', () => {
    expect(fingerprintOf([1, 2])).not.toBe(fingerprintOf([2, 1]))
  })

  it('drops undefined members, as JSON does', () => {
    expect(fingerprintOf({ a: undefined })).toBe(fingerprintOf({}))
  })

  it('tells a number from the string of its digits', () => {
    expect(fingerprintOf(1)).not.toBe(fingerprintOf('1'))
  })

  it('hashes equal bytes equal and different bytes apart', () => {
    expect(fingerprintOf(new Uint8Array([1, 2]))).toBe(fingerprintOf(Buffer.from([1, 2])))
    expect(fingerprintOf(new Uint8Array([1, 2]))).not.toBe(fingerprintOf(new Uint8Array([2, 1])))
  })

  it('hashes a Map and a Set equal whatever order they were filled in', () => {
    expect(
      fingerprintOf(
        new Map([
          ['a', 1],
          ['b', 2],
        ]),
      ),
    ).toBe(
      fingerprintOf(
        new Map([
          ['b', 2],
          ['a', 1],
        ]),
      ),
    )
    expect(fingerprintOf(new Set([1, 2]))).toBe(fingerprintOf(new Set([2, 1])))
  })

  // The version names the encoding, so a record written under another one is told apart rather than misread.
  it('is a versioned 43-character base64url SHA-256', () => {
    expect(fingerprintOf({ a: 1 })).toMatch(/^v1\.[A-Za-z0-9_-]{43}$/)
  })

  // Typed values and plain objects come from different callers; one must never stand in for the other.
  it('tells a Date from the string of its ISO form', () => {
    const at = new Date('2026-12-01T00:00:00.000Z')

    expect(fingerprintOf(at)).not.toBe(fingerprintOf(at.toISOString()))
  })

  it('hashes an invalid Date apart from null', () => {
    expect(fingerprintOf(new Date(Number.NaN))).not.toBe(fingerprintOf(null))
  })

  it('tells a bigint from a plain object spelling its tag', () => {
    expect(fingerprintOf(1n)).not.toBe(fingerprintOf({ $bigint: '1' }))
  })

  it('tells bytes from a plain object spelling their tag', () => {
    const bytes = new Uint8Array([1, 2])
    const hex = createHash('sha256').update(bytes).digest('hex')

    expect(fingerprintOf(bytes)).not.toBe(fingerprintOf({ $bytes: hex }))
    expect(fingerprintOf({ $bytes: hex })).toBe(fingerprintOf({ $bytes: hex }))
  })

  it('refuses a cycle, naming the member path', () => {
    const cyclic: Record<string, unknown> = { inner: {} }
    ;(cyclic.inner as Record<string, unknown>).back = cyclic

    let caught: unknown
    try {
      fingerprintOf(cyclic)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ErrIdempotencyConfiguration)
    expect((caught as ErrIdempotencyConfiguration).code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    expect((caught as Error).message.split('\n')[0]).toBe('Cannot fingerprint the call: $.inner.back is a cycle')
  })

  // Hashed by their enumerable keys, these all wrote `{}`: two different uploads shared one fingerprint.
  it('hashes an ArrayBuffer and a DataView by their bytes', () => {
    expect(fingerprintOf(new Uint8Array([1]).buffer)).not.toBe(fingerprintOf(new Uint8Array([2]).buffer))
    expect(fingerprintOf(new DataView(new Uint8Array([1]).buffer))).not.toBe(
      fingerprintOf(new DataView(new Uint8Array([2]).buffer)),
    )
    expect(fingerprintOf(new Uint8Array([1]).buffer)).toBe(fingerprintOf(new Uint8Array([1])))
  })

  it('tells NaN and the infinities from null and from each other', () => {
    const prints = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null].map(fingerprintOf)

    expect(new Set(prints).size).toBe(4)
  })

  it('hashes URLSearchParams by their pairs', () => {
    expect(fingerprintOf(new URLSearchParams('a=1'))).not.toBe(fingerprintOf(new URLSearchParams('a=2')))
    expect(fingerprintOf(new URLSearchParams('a=1'))).toBe(fingerprintOf(new URLSearchParams('a=1')))
  })

  it('refuses a function', () => {
    expect(() => fingerprintOf({ f: () => 1 })).toThrow(ErrIdempotencyConfiguration)
  })
})
