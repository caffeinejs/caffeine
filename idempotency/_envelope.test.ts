import { describe, expect, it } from 'vitest'

import { frame, newSealer, unframe, type OutcomeKind } from './_envelope.js'
import { ErrIdempotencyConfiguration, ErrIdempotencyRecordUnreadable } from './errors.js'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const KEY = 'f'.repeat(64)
const payload = new TextEncoder().encode('{"receipt":"r-123"}')

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return (error as { code?: string }).code
  }

  return undefined
}

describe('frame and unframe', () => {
  for (const kind of ['value', 'error', 'unavailable'] as OutcomeKind[]) {
    it(`round-trip a plain ${kind} outcome`, () => {
      expect(unframe(frame(kind, payload, KEY, undefined), KEY, undefined)).toEqual({ kind, payload })
    })

    it(`round-trip a sealed ${kind} outcome`, () => {
      const sealer = newSealer([A])

      expect(unframe(frame(kind, payload, KEY, sealer), KEY, sealer)).toEqual({ kind, payload })
    })
  }

  it('refuse a sealed record opened under another record key, so a record cannot be moved', () => {
    const sealer = newSealer([A])
    const sealed = frame('value', payload, KEY, sealer)

    expect(codeOf(() => unframe(sealed, 'e'.repeat(64), sealer))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuse a sealed record with one ciphertext bit flipped', () => {
    const sealer = newSealer([A])
    const sealed = frame('value', payload, KEY, sealer)
    sealed[14]! ^= 0x01

    expect(codeOf(() => unframe(sealed, KEY, sealer))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('open a record sealed with an older secret kept after the new one', () => {
    const sealed = frame('value', payload, KEY, newSealer([A]))

    expect(unframe(sealed, KEY, newSealer([B, A]))).toEqual({ kind: 'value', payload })
  })

  it('refuse a record no configured secret opens', () => {
    const sealed = frame('value', payload, KEY, newSealer([A]))

    expect(() => unframe(sealed, KEY, newSealer([B]))).toThrow(ErrIdempotencyRecordUnreadable)
  })

  it('refuse a plain record once encryption is on, so plaintext is never trusted', () => {
    const plain = frame('value', payload, KEY, undefined)

    expect(codeOf(() => unframe(plain, KEY, newSealer([A])))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuse a sealed record when no sealer is configured', () => {
    const sealed = frame('value', payload, KEY, newSealer([A]))

    expect(codeOf(() => unframe(sealed, KEY, undefined))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuse an unknown leading byte', () => {
    expect(codeOf(() => unframe(new Uint8Array([0x09, 0x01]), KEY, undefined))).toBe(
      'ERR_IDEMPOTENCY_RECORD_UNREADABLE',
    )
  })

  it('refuse a sealed record too short to hold an IV and a tag', () => {
    expect(codeOf(() => unframe(new Uint8Array([0x02, 0x01, 0x02]), KEY, newSealer([A])))).toBe(
      'ERR_IDEMPOTENCY_RECORD_UNREADABLE',
    )
  })

  it('refuse to open bytes that are not sealed', () => {
    const plain = new Uint8Array(29).fill(0x01)

    expect(codeOf(() => newSealer([A]).open(plain, KEY))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuse a plain record with no kind byte', () => {
    expect(codeOf(() => unframe(new Uint8Array([0x01]), KEY, undefined))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuse a plain record with an unknown kind byte', () => {
    expect(codeOf(() => unframe(new Uint8Array([0x01, 0x09]), KEY, undefined))).toBe(
      'ERR_IDEMPOTENCY_RECORD_UNREADABLE',
    )
  })

  it('leave the payload text out of the sealed bytes', () => {
    const sealed = Buffer.from(frame('value', payload, KEY, newSealer([A])))

    expect(sealed.includes(Buffer.from(payload))).toBe(false)
  })
})

describe('newSealer', () => {
  it('refuses an empty list of secrets', () => {
    expect(codeOf(() => newSealer([]))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('refuses a secret of 31 characters', () => {
    expect(() => newSealer(['x'.repeat(31)])).toThrow(ErrIdempotencyConfiguration)
  })

  it('refuses a secret of 31 bytes', () => {
    expect(codeOf(() => newSealer([new Uint8Array(31)]))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })
})
