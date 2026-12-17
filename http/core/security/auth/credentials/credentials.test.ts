import { describe, it, expect, vi } from 'vitest'

import { Claim } from '../../index.js'
import { ErrAuthConfiguration } from '../errors.js'
import { buildCredentialPrincipal, CredentialsService } from './credentials.js'
import type { PasswordHasher } from './password_hasher.js'
import { ScryptPasswordHasher } from './password_hasher.js'
import type { CredentialUser, UserProvider } from './user_provider.js'

const hasher = new ScryptPasswordHasher({ N: 1024 })

function providerFor(user: CredentialUser | null): UserProvider {
  return { findByIdentifier: vi.fn().mockResolvedValue(user), findById: vi.fn(), findByLogin: vi.fn() }
}

describe('CredentialsService', () => {
  it('returns a principal with sub + extra claims on a correct password', async () => {
    const passwordHash = await hasher.hash('secret')
    const provider = providerFor({
      id: 'u1',
      securityStamp: 'stamp-1',
      passwordHash,
      claims: [new Claim('roles', 'admin', '')],
    })
    const svc = new CredentialsService(provider, hasher, {})

    const principal = await svc.attempt('alice', 'secret')
    expect(principal).not.toBeNull()
    expect(principal!.authenticated).toBe(true)
    expect(principal!.findFirst('sub')?.value).toBe('u1')
    expect(principal!.isInRole('admin')).toBe(true)
  })

  it('returns null on a wrong password', async () => {
    const passwordHash = await hasher.hash('secret')
    const svc = new CredentialsService(providerFor({ id: 'u1', securityStamp: 'stamp-1', passwordHash }), hasher, {})
    expect(await svc.attempt('alice', 'nope')).toBeNull()
  })

  it('returns null for an unknown user AND still runs a decoy verify (timing equalization)', async () => {
    const spyHasher = {
      hash: vi.fn().mockResolvedValue('$decoy$'),
      verify: vi.fn().mockResolvedValue(false),
      needsRehash: vi.fn().mockReturnValue(false),
    } as unknown as PasswordHasher

    const svc = new CredentialsService(providerFor(null), spyHasher, {})
    expect(await svc.attempt('ghost', 'whatever')).toBeNull()

    // Unknown user must not short-circuit before hashing work: a decoy is hashed then verified.
    expect(spyHasher.hash).toHaveBeenCalledOnce()
    expect(spyHasher.verify).toHaveBeenCalledWith('whatever', '$decoy$')
  })

  // Someone who only ever signs in through a provider has no password: the attempt fails, after the same work an
  // unknown user costs, so the response time does not say the account exists.
  it('returns null for a user without a password AND still runs a decoy verify', async () => {
    const spyHasher = {
      hash: vi.fn().mockResolvedValue('$decoy$'),
      verify: vi.fn().mockResolvedValue(true),
      needsRehash: vi.fn().mockReturnValue(false),
    } as unknown as PasswordHasher

    const svc = new CredentialsService(providerFor({ id: 'u1', securityStamp: 'stamp-1' }), spyHasher, {})
    expect(await svc.attempt('alice', 'whatever')).toBeNull()

    expect(spyHasher.verify).toHaveBeenCalledOnce()
    expect(spyHasher.verify).toHaveBeenCalledWith('whatever', '$decoy$')
  })

  it('honours a custom identity scheme name', async () => {
    const passwordHash = await hasher.hash('secret')
    const svc = new CredentialsService(providerFor({ id: 'u1', securityStamp: 'stamp-1', passwordHash }), hasher, {
      scheme: 'Password',
    })
    const principal = await svc.attempt('alice', 'secret')
    expect(principal!.identities[0].authenticationType).toBe('Password')
  })

  // Login is the only moment the plaintext is in hand, so it is the only moment a stored hash can be
  // upgraded. Without this, raising the scrypt cost left every existing user on the old parameters.
  describe('attemptWithRehash', () => {
    it('flags a hash produced with weaker parameters than the current hasher', async () => {
      const weak = new ScryptPasswordHasher({ N: 1024 })
      const strong = new ScryptPasswordHasher({ N: 4096 })
      const passwordHash = await weak.hash('secret')
      const svc = new CredentialsService(providerFor({ id: 'u1', securityStamp: 'stamp-1', passwordHash }), strong, {})

      const result = await svc.attemptWithRehash('alice', 'secret')

      expect(result).not.toBeNull()
      expect(result!.needsRehash).toBe(true)
      expect(result!.userID).toBe('u1')
    })

    it('does not flag a hash already at the current parameters', async () => {
      const passwordHash = await hasher.hash('secret')
      const svc = new CredentialsService(providerFor({ id: 'u1', securityStamp: 'stamp-1', passwordHash }), hasher, {})

      expect((await svc.attemptWithRehash('alice', 'secret'))!.needsRehash).toBe(false)
    })

    it('returns null for a bad password, with nothing to rehash', async () => {
      const passwordHash = await hasher.hash('secret')
      const svc = new CredentialsService(providerFor({ id: 'u1', securityStamp: 'stamp-1', passwordHash }), hasher, {})

      expect(await svc.attemptWithRehash('alice', 'wrong')).toBeNull()
    })
  })
})

describe('buildCredentialPrincipal', () => {
  // The stamp proves a principal came from the user's record. Kept off the claims, it cannot be enumerated out to a
  // client with them, nor put in by anything that writes claims.
  it("carries the user's stamp on its identity, never among the claims", () => {
    const principal = buildCredentialPrincipal({
      id: 'u1',
      securityStamp: 'stamp-1',
      claims: [new Claim('roles', 'a', '')],
    })

    expect(principal.identities[0]!.securityStamp).toBe('stamp-1')
    expect(principal.claims().map(c => c.value)).toEqual(['u1', 'a'])
  })

  // A record written before stamps existed leaves the field out; one with an empty stamp proves just as little.
  it.each([
    ['without the stamp field', { id: 'u1' } as CredentialUser],
    ['with an empty stamp', { id: 'u1', securityStamp: '' }],
  ])('refuses a user record %s', (_name, user) => {
    let error: unknown
    try {
      buildCredentialPrincipal(user)
    } catch (e) {
      error = e
    }

    expect(error).toBeInstanceOf(ErrAuthConfiguration)
    expect((error as ErrAuthConfiguration).code).toBe('ERR_AUTH_CONFIGURATION')
  })
})
