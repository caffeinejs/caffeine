import { Injectable } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { ErrCookieConfiguration } from './errors.js'
import {
  CookieSigner,
  HMACCookieSigner,
  MIN_COOKIE_SECRET_LENGTH,
  type CookieSigningAlgorithm,
  type CookieUnsignResult,
} from './signer.js'

const SECRET = 'a-cookie-secret-of-at-least-32-characters'
const OLDER = 'an-older-cookie-secret-of-32-characters-or-more'
const OTHER = 'a-third-cookie-secret-nobody-configured-here'

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function signatureOf(signed: string): string {
  return signed.slice(signed.lastIndexOf('.') + 1)
}

function withSignature(signed: string, signature: string): string {
  return `${signed.slice(0, signed.lastIndexOf('.'))}.${signature}`
}

afterEach(() => {
  vi.restoreAllMocks()
})

// Signatures in the format cookie-signature writes, as that library computed them: a cookie a deployment signed
// before must still verify, and one it signs must verify there, so its users keep their cookies.
const VECTORS: Record<CookieSigningAlgorithm, { dots: string; theirs: string; ours: string }> = {
  'SHA-256': {
    dots: 'value.with.dots.oG2bbE+sDN39MBwr7udi+9jb4SHrhtp6/YI7b8pQ5Wg',
    theirs: 'theirs.KwuYaHWbRwK5i/Wl3eEKR8OnvcKInOOWXdlAEHeNU+o',
    ours: 'ours.ZOLqjDLtHlDD+PP7JZReMiX0g/hfwvrHWuwFUQy2XGs',
  },
  'SHA-384': {
    dots: 'value.with.dots.XKF1S6SXEPsiTjQfrKXUyjMuUJSW65ET7u+9aR2cLwbAZnds0aWACdzz/esjkVaG',
    theirs: 'theirs.TpqlAj2SWh8j7AXp/gkWkxGO9xxa3skMstHBMpIH+d6/MqsVbicG2tS7UOPQzSM6',
    ours: 'ours.kK62SHHkZhPrXZ4AJG9+ay8GKTk/8TVSYk2BwD2T9pWDKwCBrzWrUJeB8bRGNVfQ',
  },
  'SHA-512': {
    dots: 'value.with.dots.KMuA/pbqjMCwkQ9N1y8s1uE4e5XL6tH9/jwJ0JOs8vbduUiIjkN7zyOlq8i9bkBpz5ciQdvrQK/EmbboZ8TcUQ',
    theirs: 'theirs.M3SU7J6YuFkJE+fFY7XGKjH0mx7PDf6Q3tlhu+hGK41wbw9NNuRWEUs34Z92ldFQ0iwQRlqxvHS/22iSspXRYg',
    ours: 'ours.7AaG9tLxkj19kOhuo4p/BiabQ13NKaZ1upH9XapjKQd0zaYAuCWyR5NvpZKLJMGDBGxF+3j3xl7p2CFKzvRl/g',
  },
}

/** `'v'` signed with SHA-256 under each secret. */
const V = {
  secret: 'v.6t4mPFfDXLDCNEffi6lhdPvBRYjy6GtvRLnr/KpeeVc',
  older: 'v.cpIiQiYw+hB+3BommUK3p9jEho3ULUJE8jUOG326fug',
  other: 'v.E5agj4REOMaGU1ctManGF1/gWmnfzQj0LN9sKSl5zok',
}

describe('HMACCookieSigner, against signatures cookie-signature writes', () => {
  for (const algorithm of ['SHA-256', 'SHA-384', 'SHA-512'] as const) {
    it(`writes the signature cookie-signature writes, with ${algorithm}`, async () => {
      const signer = new HMACCookieSigner({ secret: SECRET, algorithm })

      expect(await signer.sign('value.with.dots')).toBe(VECTORS[algorithm].dots)
    })

    it(`verifies what cookie-signature signs, and signs what it verifies, with ${algorithm}`, async () => {
      const signer = new HMACCookieSigner({ secret: SECRET, algorithm })

      expect(await signer.unsign(VECTORS[algorithm].theirs)).toEqual({ valid: true, renew: false, value: 'theirs' })
      expect(await signer.sign('ours')).toBe(VECTORS[algorithm].ours)
    })
  }
})

describe('HMACCookieSigner', () => {
  it('signs and verifies an empty value', async () => {
    const signer = new HMACCookieSigner({ secret: SECRET })

    expect(await signer.unsign(await signer.sign(''))).toEqual({ valid: true, renew: false, value: '' })
  })

  // Rotation: the newest secret signs, an older one still verifies, and `renew` says the cookie is worth re-issuing.
  it('signs with the first secret and verifies with any, saying when an older one did', async () => {
    const signer = new HMACCookieSigner({ secret: [SECRET, OLDER] })

    expect(await signer.sign('v')).toBe(V.secret)
    expect(await signer.unsign(V.secret)).toEqual({ valid: true, renew: false, value: 'v' })
    expect(await signer.unsign(V.older)).toEqual({ valid: true, renew: true, value: 'v' })
    expect(await signer.unsign(V.other)).toEqual({ valid: false, renew: false, value: null })
  })

  describe('answers { valid: false } without rejecting', () => {
    const signer = new HMACCookieSigner({ secret: SECRET })
    const invalid = { valid: false, renew: false, value: null }

    const cases: Array<[string, (signed: string) => string]> = [
      ['a value changed under its signature', signed => `x${signed}`],
      ['a signature changed', signed => withSignature(signed, `A${signatureOf(signed).slice(1)}`)],
      ['a signature one character short', signed => signed.slice(0, -1)],
      ['a signature one character long', signed => `${signed}A`],
      ['a signature with its padding', signed => `${signed}=`],
      ['a signature in base64url', signed => withSignature(signed, signatureOf(signed).replace(/[+/]/g, '-') + '_')],
      ['a signature with whitespace', signed => withSignature(signed, ` ${signatureOf(signed).slice(1)}`)],
      ['no signature at all', () => 'value'],
      ['an empty string', () => ''],
      // The last character carries two bits no byte uses: setting one spells the same signature differently.
      [
        'a signature whose unused bits are set',
        signed => {
          const signature = signatureOf(signed)
          const last = BASE64[BASE64.indexOf(signature.at(-1)!) ^ 1]!
          return withSignature(signed, signature.slice(0, -1) + last)
        },
      ],
    ]

    for (const [what, tamper] of cases) {
      it(`for ${what}`, async () => {
        await expect(signer.unsign(tamper(await signer.sign('value')))).resolves.toEqual(invalid)
      })
    }

    it('for a signature another algorithm made', async () => {
      const longer = await new HMACCookieSigner({ secret: SECRET, algorithm: 'SHA-512' }).sign('value')

      await expect(signer.unsign(longer)).resolves.toEqual(invalid)
    })

    // The contract is a string, but a caller in JavaScript can hand over anything.
    it('for a value that is not a string', async () => {
      await expect(signer.unsign(42 as unknown as string)).resolves.toEqual(invalid)
    })
  })

  // The signer is built once, as the server starts, and its keys are imported once: never on every request.
  it('imports the keys of its secrets on first use, and once', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey')
    const signer = new HMACCookieSigner({ secret: [SECRET, OLDER] })

    expect(importKey).not.toHaveBeenCalled()

    await signer.sign('a')
    await signer.unsign(await signer.sign('b'))

    expect(importKey).toHaveBeenCalledTimes(2)
  })

  describe('a secret handed to the call', () => {
    it('signs and verifies in place of the configured one', async () => {
      const signer = new HMACCookieSigner({ secret: SECRET })
      const signed = await signer.sign('v', OTHER)

      expect(signed).toBe(V.other)
      expect(await signer.unsign(signed, OTHER)).toEqual({ valid: true, renew: false, value: 'v' })
      expect(await signer.unsign(signed)).toEqual({ valid: false, renew: false, value: null })
    })

    it('rotates as the configured ones do', async () => {
      const signer = new HMACCookieSigner()

      expect(await signer.unsign(V.older, [OTHER, OLDER])).toEqual({
        valid: true,
        renew: true,
        value: 'v',
      })
    })

    // The signer is built once, as the server starts; a secret a call brings is imported once too, not per request.
    it('has its key imported once', async () => {
      const signer = new HMACCookieSigner()
      const importKey = vi.spyOn(crypto.subtle, 'importKey')

      await signer.sign('a', OTHER)
      await signer.sign('b', OTHER)
      await signer.unsign(await signer.sign('c', OTHER), OTHER)

      expect(importKey).toHaveBeenCalledTimes(1)
    })

    it('keeps the keys of a bounded number of secrets', async () => {
      const signer = new HMACCookieSigner()
      const secrets = Array.from({ length: 65 }, (_, i) => `${OTHER}-${i}`)
      const importKey = vi.spyOn(crypto.subtle, 'importKey')

      for (const secret of secrets) {
        await signer.sign('v', secret)
      }
      await signer.sign('v', secrets[64])
      expect(importKey).toHaveBeenCalledTimes(65)

      // The first was let go to make room for the last.
      await signer.sign('v', secrets[0])
      expect(importKey).toHaveBeenCalledTimes(66)
    })

    // A tenant's secret in steady use stays imported while secrets used once come and go.
    it('lets go of the secret used least recently, not the one imported first', async () => {
      const signer = new HMACCookieSigner()
      const secrets = Array.from({ length: 65 }, (_, i) => `${OTHER}-${i}`)
      const importKey = vi.spyOn(crypto.subtle, 'importKey')

      for (const secret of secrets.slice(0, 64)) {
        await signer.sign('v', secret)
      }
      await signer.sign('v', secrets[0])
      await signer.sign('v', secrets[64])
      await signer.sign('v', secrets[0])

      expect(importKey).toHaveBeenCalledTimes(65)
    })

    it('is held to the same floor', async () => {
      await expect(new HMACCookieSigner().sign('v', 'short')).rejects.toBeInstanceOf(ErrCookieConfiguration)
    })
  })

  it('refuses to sign without a secret, configured or handed to the call', async () => {
    await expect(new HMACCookieSigner().sign('v')).rejects.toMatchObject({
      name: 'ErrCookieConfiguration',
      message: expect.stringContaining('no secret is configured'),
    })
  })

  describe('refuses a configuration', () => {
    it.each([
      [
        'a short secret',
        { secret: 'x'.repeat(MIN_COOKIE_SECRET_LENGTH - 1) },
        'the secret must be at least 32 characters',
      ],
      ['a short secret in a list', { secret: [SECRET, 'too-short-a-secret'] }, 'secret 1 of the list must be'],
      ['an empty list', { secret: [] }, 'the list of secrets is empty'],
      ['an unsupported algorithm', { algorithm: 'SHA-1' as CookieSigningAlgorithm }, 'unsupported algorithm "SHA-1"'],
    ])('with %s', (_what, options, message) => {
      expect(() => new HMACCookieSigner(options)).toThrow(ErrCookieConfiguration)
      expect(() => new HMACCookieSigner(options)).toThrow(message)
    })

    // The message is read in logs and, with stack traces exposed, by clients.
    it('without repeating the secret', () => {
      const secret = 'a-secret-that-is-too-short'

      expect(() => new HMACCookieSigner({ secret })).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining(secret) }),
      )
    })

    it('accepting a secret of exactly the floor', () => {
      expect(() => new HMACCookieSigner({ secret: 'x'.repeat(MIN_COOKIE_SECRET_LENGTH) })).not.toThrow()
    })
  })
})

describe('CookieSigner', () => {
  @Injectable()
  class Suffix {
    readonly value = '.suffixed'
  }

  @Injectable(CookieSigner, [Suffix])
  class SuffixSigner implements CookieSigner {
    constructor(private readonly suffix: Suffix) {}

    sign(value: string): Promise<string> {
      return Promise.resolve(`${value}${this.suffix.value}`)
    }

    unsign(): Promise<CookieUnsignResult> {
      return Promise.resolve({ valid: false, renew: false, value: null })
    }
  }
  void [SuffixSigner]

  it('signs with the class registered under the CookieSigner token', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .cookie(k => k.signer(CookieSigner))
      .mount(
        new Router('/s').get('/').handler(ctx => {
          ctx.cookie('s', 'v', { signed: true })
          return 'ok'
        }),
      )
    await app.bootstrap()

    const res = await app.request('/s')
    await app.close()

    expect(res.headers.getSetCookie()).toHaveLength(1)
    expect(res.headers.getSetCookie()[0]).toMatch(/^s=v\.suffixed;/)
  })
})
