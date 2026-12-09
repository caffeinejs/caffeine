import { it, fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { decodeState, encodeState } from './state_store.js'
import type { RemoteAuthenticationState } from './state_store.js'

/** Cookies are sealed per strategy, so every codec call needs the scheme it belongs to. */
const SCHEME = 'OIDC'
const ISSUER = 'https://example.com'

const secretArb = fc.string({ minLength: 32, maxLength: 64 })

const stateArb: fc.Arbitrary<RemoteAuthenticationState> = fc.record({
  state: fc.string(),
  nonce: fc.string(),
  codeVerifier: fc.string(),
  pkceMethod: fc.constantFrom<'S256' | 'plain'>('S256', 'plain'),
  returnTo: fc.string(),
  scheme: fc.constant(SCHEME),
  issuer: fc.constant(ISSUER),
})

describe('state cookie codec (property)', () => {
  it.prop([stateArb, secretArb])('encode then decode preserves every field', async (state, secret) => {
    const decoded = await decodeState(await encodeState(state, secret, SCHEME), secret, SCHEME)

    expect(decoded.state).toBe(state.state)
    expect(decoded.nonce).toBe(state.nonce)
    expect(decoded.codeVerifier).toBe(state.codeVerifier)
    expect(decoded.pkceMethod).toBe(state.pkceMethod)
    expect(decoded.returnTo).toBe(state.returnTo)
  })

  it.prop([stateArb, secretArb, secretArb])(
    'decoding with any other secret always fails',
    async (state, secret, other) => {
      fc.pre(secret !== other)
      const token = await encodeState(state, secret, SCHEME)
      await expect(decodeState(token, other, SCHEME)).rejects.toThrow()
    },
  )

  /**
   * base64url is not canonical in its trailing bits: a segment whose bit length is not a
   * multiple of six carries padding bits in its final character, so two distinct characters
   * can decode to identical bytes. A 16-byte GCM tag is 128 bits in 22 characters — four
   * padding bits — so flipping `A` to `B` there changes the text and not the ciphertext.
   * The guarantee is over the decoded bytes, not the encoding.
   */
  function decodesIdentically(a: string, b: string): boolean {
    const bytes = (s: string) =>
      s
        .split('.')
        .map(seg => Buffer.from(seg, 'base64url').toString('hex'))
        .join('.')
    return bytes(a) === bytes(b)
  }

  it.prop([stateArb, secretArb, fc.nat()])(
    'any change to the token bytes is rejected',
    async (state, secret, position) => {
      const token = await encodeState(state, secret, SCHEME)
      const idx = position % token.length
      const original = token[idx]
      // Staying in the base64url alphabet keeps the token structurally parseable, so a
      // rejection has to come from the AEAD tag rather than a decode error.
      const replacement = original === 'A' ? 'B' : 'A'
      const tampered = token.slice(0, idx) + replacement + token.slice(idx + 1)

      fc.pre(!decodesIdentically(tampered, token))
      await expect(decodeState(tampered, secret, SCHEME)).rejects.toThrow()
    },
  )
})
