import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'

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

  // An async fingerprint callback hands over its Promise: hashed by its keys, every one read `{}`, and a request with
  // another amount replayed the first one's receipt.
  it('refuses a Promise, which would hash as {} whatever it resolves to', () => {
    expect(() => fingerprintOf(Promise.resolve(5))).toThrow(ErrIdempotencyConfiguration)
    expect(() => fingerprintOf(Promise.resolve(5))).toThrow('$ is a Promise')
  })

  // A query builder nobody awaited: hashed by its keys, two queries could read alike.
  it('refuses a thenable that is no Promise, and says to await it', () => {
    class Query {
      then(): void {}
    }

    expect(() => fingerprintOf({ order: new Query() })).toThrow('$.order is a Promise or another thenable')
    expect(() => fingerprintOf({ order: new Query() })).toThrow('Await it before it goes into the fingerprint')
  })

  // undici and formdata-node bring classes of their own, which are no instance of the global ones.
  for (const name of ['FormData', 'Blob', 'File']) {
    it(`refuses a ${name} of another implementation`, () => {
      class Foreign {
        readonly #data = 'a'

        get [Symbol.toStringTag](): string {
          return name
        }

        text(): string {
          return this.#data
        }
      }

      expect(() => fingerprintOf(new Foreign())).toThrow(`$ is a ${name === 'FormData' ? 'FormData' : 'Blob'}`)
    })
  }

  // Its own tag hides what it is, and it still keeps its data out of its keys.
  for (const [label, value] of [
    [
      'FormData',
      () =>
        new (class extends FormData {
          get [Symbol.toStringTag](): string {
            return 'Payment'
          }
        })(),
    ],
    [
      'Blob',
      () =>
        new (class extends Blob {
          get [Symbol.toStringTag](): string {
            return 'Payment'
          }
        })(),
    ],
  ] as const) {
    it(`refuses a ${label} subclass with a tag of its own`, () => {
      expect(() => fingerprintOf(value())).toThrow(`$ is a ${label}`)
    })
  }

  it('says to pass the fields of a form it refuses', () => {
    expect(() => fingerprintOf(new FormData())).toThrow('Pass the fields that tell two requests apart, or a digest')
  })

  // Their data is not in enumerable keys: hashed by its keys, every form read `{}`, and one replayed another's response.
  for (const [label, value, what] of [
    ['a FormData', () => new FormData(), '$ is a FormData'],
    ['a Blob', () => new Blob(['a']), '$ is a Blob'],
    ['a File', () => new File(['a'], 'a.txt'), '$ is a Blob'],
  ] as const) {
    it(`refuses ${label}, which would hash as {} whatever it holds`, () => {
      expect(() => fingerprintOf(value())).toThrow(ErrIdempotencyConfiguration)
      expect(() => fingerprintOf(value())).toThrow(what)
    })
  }

  // A Promise made in another realm, such as a `node:vm` context, is no instance of this realm's Promise.
  it('refuses a Promise from another realm', () => {
    expect(() => fingerprintOf([runInNewContext('Promise.resolve(5)')])).toThrow('$[0] is a Promise')
  })

  // The refused Promise of a callback that rejects would otherwise reject unhandled, and Node ends the process on it.
  it('refuses a rejected Promise without leaving its rejection unhandled', async () => {
    const unhandled: unknown[] = []
    const track = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', track)
    try {
      expect(() => fingerprintOf(Promise.reject(new Error('lookup failed')))).toThrow('$ is a Promise')
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', track)
    }

    expect(unhandled).toEqual([])
  })

  // `map` skips a hole, so a one-hole array hashed as an empty one and replayed its result.
  it('tells an array with a hole from an empty one, and reads the hole as undefined', () => {
    const holed = new Array<unknown>(1)

    expect(fingerprintOf(holed)).not.toBe(fingerprintOf([]))
    expect(fingerprintOf(holed)).toBe(fingerprintOf([undefined]))
  })

  // Read through its iterator, two arrays whose amounts differ could hash alike.
  it('reads an array by its indexes, whatever its iterator yields', () => {
    const items = (amount: number) =>
      Object.assign([{ id: 1, amount }], {
        *[Symbol.iterator]() {
          yield 1
        },
      })

    expect(fingerprintOf(items(3))).not.toBe(fingerprintOf(items(7)))
  })

  // A stored record keeps the fingerprint it was claimed with: a change to the canonical form would refuse every retry
  // of a record stored before it. `B` and `a` order apart by code unit and by locale, and the twins sort equal.
  it('keeps the fingerprint of a stored value stable across releases', () => {
    const value = {
      z: { b: 2, a: [1, undefined, 'x'] },
      $tag: 'plain',
      B: 'upper',
      a: 'lower',
      map: new Map<unknown, unknown>([
        ['b', 2],
        ['a', 1],
        ['B', 3],
      ]),
      set: new Set<unknown>(['b', 1, 'a', 'B']),
      when: new Date('2026-01-02T03:04:05.000Z'),
      big: 12345678901234567890n,
      nan: Number.NaN,
      bytes: new Uint8Array([1, 2, 3]),
      params: new URLSearchParams('b=2&a=1'),
      twins: new Set<unknown>([{ a: 1 }, { a: 1 }]),
    }

    expect(fingerprintOf(value)).toBe('v1.mNgG_qVUctgrkGalH1lgjCF9WQ4WWxR2baEyj_5-VXg')
  })

  it('hashes a top-level undefined as null', () => {
    expect(fingerprintOf(undefined)).toBe(fingerprintOf(null))
  })

  it('hashes an undefined array item, Map key and value, and Set item as null', () => {
    expect(fingerprintOf([1, undefined])).toBe(fingerprintOf([1, null]))
    expect(fingerprintOf(new Map([[undefined, undefined]]))).toBe(fingerprintOf(new Map([[null, null]])))
    expect(fingerprintOf(new Set([undefined]))).toBe(fingerprintOf(new Set([null])))
  })

  it('hashes a value through its toJSON', () => {
    expect(fingerprintOf({ toJSON: () => ({ a: 1 }) })).toBe(fingerprintOf({ a: 1 }))
  })
})
