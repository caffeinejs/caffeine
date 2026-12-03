import { ErrIdempotencyRecordUnreadable } from './errors.js'

export type OutcomeKind = 'value' | 'error' | 'unavailable'

const PLAIN = 0x01

const KIND_BYTE: Record<OutcomeKind, number> = { value: 0x01, error: 0x02, unavailable: 0x03 }
const BYTE_KIND: Record<number, OutcomeKind> = { 0x01: 'value', 0x02: 'error', 0x03: 'unavailable' }

// Frames an outcome for the store: `0x01 | kind | payload`. The leading byte tells it from an outcome a store sealed.
export function frame(kind: OutcomeKind, payload: Uint8Array): Uint8Array {
  return view(Buffer.concat([Buffer.of(PLAIN, KIND_BYTE[kind]), payload]))
}

// Reads back what frame wrote.
//
// @throws ErrIdempotencyRecordUnreadable for an unknown layout, such as a sealed outcome read without the store that
// sealed it.
export function unframe(bytes: Uint8Array): { kind: OutcomeKind; payload: Uint8Array } {
  const kind = bytes[0] === PLAIN && bytes.byteLength > 1 ? BYTE_KIND[bytes[1]!] : undefined
  if (kind === undefined) {
    throw new ErrIdempotencyRecordUnreadable()
  }

  return { kind, payload: view(bytes.subarray(2)) }
}

// A plain `Uint8Array` over the same memory: what the SPI and the codecs deal in, never a `Buffer`.
function view(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
