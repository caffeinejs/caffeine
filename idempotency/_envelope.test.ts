import { describe, expect, it } from 'vitest'

import { frame, unframe, type OutcomeKind } from './_envelope.js'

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
    it(`round-trip a ${kind} outcome`, () => {
      expect(unframe(frame(kind, payload))).toEqual({ kind, payload })
    })
  }

  // 0x02 starts a sealed outcome: read without the store that sealed it, it must not pass for one of another kind.
  for (const [label, bytes] of [
    ['an unknown leading byte', [0x09, 0x01]],
    ['a sealed record', [0x02, 0x01, 0x02]],
    ['a record with no kind byte', [0x01]],
    ['a record with an unknown kind byte', [0x01, 0x09]],
    ['an empty record', []],
  ] as const) {
    it(`refuse ${label}`, () => {
      expect(codeOf(() => unframe(new Uint8Array(bytes)))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
    })
  }
})
