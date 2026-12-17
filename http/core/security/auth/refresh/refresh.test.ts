import { Day, Minute, Hour, Millisecond, Second } from '@caffeinejs/std/duration'
import { describe, it, expect, vi } from 'vitest'

import { Claim, Identity, Principal } from '../../index.js'
import { buildCredentialPrincipal } from '../credentials/credentials.js'
import type { CredentialUser } from '../credentials/user_provider.js'
import { parseToken, type SeriesTokenRecord, type SeriesTokenRotation } from '../internal/series_token.js'
import { JWTService } from '../jwt/jwt_service.js'
import { ErrRefreshTokenRejected, RefreshTokenService } from './refresh.js'
import type { RefreshPrincipalResolver } from './refresh_options.js'
import { RefreshTokenStore } from './refresh_token_store.js'

const jwt = new JWTService({ secret: 'a-very-long-test-secret-key-32-bytes!', issuer: 'test' })
const USER: CredentialUser = { id: 'u1', securityStamp: 'stamp-1', claims: [new Claim('roles', 'admin', '')] }

class FakeStore implements RefreshTokenStore {
  readonly map = new Map<string, SeriesTokenRecord>()
  create = vi.fn((r: SeriesTokenRecord) => {
    this.map.set(r.series, { ...r })
  })
  findBySeries = vi.fn((s: string) => {
    const r = this.map.get(s)
    return r === undefined ? null : { ...r }
  })
  rotate = vi.fn((s: string, expectedTokenHash: string, rotation: SeriesTokenRotation) => {
    const r = this.map.get(s)
    if (r === undefined || r.tokenHash !== expectedTokenHash) {
      return false
    }

    Object.assign(r, rotation)
    return true
  })

  remove = vi.fn((s: string) => {
    this.map.delete(s)
  })
  removeBySubject = vi.fn((sub: string) => {
    for (const [k, v] of this.map) {
      if (v.subject === sub) {
        this.map.delete(k)
      }
    }
  })
}

function principal(sub = 'u1', roles: string[] = ['admin']): Principal {
  return new Principal(true, new Identity('Test', true, [new Claim('sub', sub, ''), new Claim('roles', roles, '')]))
}

function make(resolve = vi.fn<RefreshPrincipalResolver>(async (sub: string) => principal(sub))) {
  const store = new FakeStore()
  const service = new RefreshTokenService(jwt, store, { resolve, accessTTL: 15 * Minute, refreshTTL: 30 * Day })
  return { store, service, resolve }
}

describe('RefreshTokenService', () => {
  // The refresh cookie and the access token both count whole seconds: under one, a pair would expire as it is issued.
  it.each(['accessTTL', 'refreshTTL', 'absoluteTTL'] as const)('refuses a %s under one second', option => {
    const options = { resolve: vi.fn<RefreshPrincipalResolver>(), accessTTL: 15 * Minute, refreshTTL: 30 * Day }

    expect(() => new RefreshTokenService(jwt, new FakeStore(), { ...options, [option]: 500 * Millisecond })).toThrow(
      `Cannot create RefreshTokenService: ${option} must be a finite Duration of at least 1s, got "500ms"`,
    )
  })

  it('issue: stores a hashed token and signs a verifiable access JWT', async () => {
    const { store, service } = make()

    const pair = await service.issue(principal())

    expect(store.create).toHaveBeenCalledOnce()
    const rec = store.create.mock.calls[0][0]
    expect(rec.subject).toBe('u1')
    // the raw token is never stored
    const { series, token } = parseToken(pair.refreshToken)!
    expect(store.map.has(series)).toBe(true)
    expect(rec.tokenHash).not.toBe(token)

    const payload = await jwt.verify(pair.accessToken)
    expect(payload.sub).toBe('u1')
    expect(payload.roles).toEqual(['admin'])
  })

  it('refresh: rotates the token, reloads the principal, re-signs the access token', async () => {
    const { store, service, resolve } = make()
    const first = await service.issue(principal())
    const seriesBefore = parseToken(first.refreshToken)!.series

    const next = await service.refresh(first.refreshToken)

    expect(resolve).toHaveBeenCalledWith('u1', expect.objectContaining({ series: seriesBefore }))
    expect(store.rotate).toHaveBeenCalledOnce()
    // same series, different token
    expect(parseToken(next.refreshToken)!.series).toBe(seriesBefore)
    expect(next.refreshToken).not.toBe(first.refreshToken)
    expect((await jwt.verify(next.accessToken)).sub).toBe('u1')
  })

  it('detects theft: replaying a pre-rotation token revokes the series', async () => {
    const { store, service } = make()
    const first = await service.issue(principal())
    const series = parseToken(first.refreshToken)!.series
    await service.refresh(first.refreshToken) // rotates

    await expect(service.refresh(first.refreshToken)).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
    expect(store.remove).toHaveBeenCalledWith(series)
    expect(store.map.has(series)).toBe(false)
  })

  it('rejects and removes an expired record', async () => {
    const { store, service } = make()
    const first = await service.issue(principal())
    const series = parseToken(first.refreshToken)!.series
    store.map.get(series)!.expiresAt = Math.floor(Date.now() / 1000) - 10

    await expect(service.refresh(first.refreshToken)).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
    expect(store.remove).toHaveBeenCalledWith(series)
  })

  it('rejects an unknown series and a malformed token', async () => {
    const { service } = make()
    await expect(service.refresh('ghost:token')).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
    await expect(service.refresh('not-a-token')).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
  })

  // A series issued for a provider's or a guest's principal names no user of the application. Refreshed into one, it
  // would hand out tokens for whichever local user happens to share that subject.
  it('refuses a refresh that would resolve an unstamped series to a stamped local user', async () => {
    const provider = new Principal(true, new Identity('Google', true, [new Claim('sub', 'u1', '')]))
    const local = new Principal(true, new Identity('Credentials', true, [new Claim('sub', 'u1', '')], 'roles', 's'))
    const { store, service } = make(vi.fn<RefreshPrincipalResolver>(async () => local))
    const first = await service.issue(provider)
    const series = parseToken(first.refreshToken)!.series

    await expect(service.refresh(first.refreshToken)).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
    expect(store.map.has(series)).toBe(false)
  })

  describe("bound to the user's security stamp", () => {
    async function refreshed(resolved: Principal) {
      const { store, service } = make(vi.fn<RefreshPrincipalResolver>(async () => resolved))
      const first = await service.issue(buildCredentialPrincipal(USER))
      const series = parseToken(first.refreshToken)!.series
      const outcome = await service.refresh(first.refreshToken).then(
        pair => ({ pair, error: undefined }),
        (error: unknown) => ({ pair: undefined, error }),
      )
      return { store, series, ...outcome }
    }

    it("refreshes to the user's current record, and records the stamp the token was issued under", async () => {
      const { store, series, pair, error } = await refreshed(buildCredentialPrincipal(USER))

      expect(error).toBeUndefined()
      expect(pair).toBeDefined()
      expect(store.map.get(series)?.securityStamp).toBe('stamp-1')
    })

    // A new password, a disabled account: whatever replaced the stamp ends the tokens issued before it.
    it('refuses once the user stamp has changed', async () => {
      const { store, series, error } = await refreshed(buildCredentialPrincipal({ ...USER, securityStamp: 'stamp-2' }))

      expect(error).toBeInstanceOf(ErrRefreshTokenRejected)
      expect(store.map.has(series)).toBe(false)
    })

    it('refuses a resolver that returns a principal without the stamp', async () => {
      const { store, series, error } = await refreshed(principal())

      expect(error).toBeInstanceOf(ErrRefreshTokenRejected)
      expect(store.map.has(series)).toBe(false)
    })

    it('refuses a resolver that returns another user carrying the same stamp', async () => {
      const { error } = await refreshed(buildCredentialPrincipal({ ...USER, id: 'u2' }))

      expect(error).toBeInstanceOf(ErrRefreshTokenRejected)
    })

    // The stamp is what proves a token's user: it stays on the server, out of every token a client can read.
    it('keeps the stamp out of the access tokens it signs', async () => {
      const { service } = make(vi.fn<RefreshPrincipalResolver>(async () => buildCredentialPrincipal(USER)))
      const first = await service.issue(buildCredentialPrincipal(USER))
      const next = await service.refresh(first.refreshToken)

      for (const token of [first.accessToken, next.accessToken]) {
        const payload = jwt.decode(token)
        expect(payload.security_stamp).toBeUndefined()
        expect(payload.roles).toBe('admin')
      }
    })

    it('keeps the stamp out of the access tokens a custom claims mapper builds', async () => {
      const service = new RefreshTokenService(jwt, new FakeStore(), {
        resolve: () => buildCredentialPrincipal(USER),
        accessTTL: 15 * Minute,
        refreshTTL: 30 * Day,
        claims: p => ({
          sub: p.findFirst('sub')!.value as string,
          all: p.claims().map(c => [c.type, c.value]),
          stamps: p.identities.map(i => i.securityStamp ?? null),
        }),
      })
      const first = await service.issue(buildCredentialPrincipal(USER))
      const next = await service.refresh(first.refreshToken)

      for (const token of [first.accessToken, next.accessToken]) {
        const payload = jwt.decode(token)
        expect(payload.all).toContainEqual(['roles', 'admin'])
        // The mapper is handed the principal without the stamp, so not even one that asks for it can sign it in.
        expect(payload.stamps).toEqual([null])
        expect(JSON.stringify(payload)).not.toContain('stamp-1')
      }
    })
  })

  it('rejects and removes when the resolver returns null (user gone/disabled)', async () => {
    const { store, service } = make(vi.fn<RefreshPrincipalResolver>(async () => null))
    const first = await service.issue(principal())
    const series = parseToken(first.refreshToken)!.series

    await expect(service.refresh(first.refreshToken)).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
    expect(store.remove).toHaveBeenCalledWith(series)
  })

  it('revoke removes one series; revokeAllForSubject removes every series of a subject', async () => {
    const { store, service } = make()
    const a = await service.issue(principal('u1'))
    await service.issue(principal('u1'))
    expect([...store.map.values()].filter(r => r.subject === 'u1')).toHaveLength(2)

    await service.revoke(a.refreshToken)
    expect(store.remove).toHaveBeenCalledWith(parseToken(a.refreshToken)!.series)

    await service.revokeAllForSubject('u1')
    expect(store.removeBySubject).toHaveBeenCalledWith('u1')
    expect([...store.map.values()].filter(r => r.subject === 'u1')).toHaveLength(0)
  })

  it('issue throws when the principal has no sub claim', async () => {
    const { service } = make()
    const noSub = new Principal(true, new Identity('Test', true, [new Claim('roles', ['x'], '')]))
    await expect(service.issue(noSub)).rejects.toThrow('principal has no "sub" claim')
  })

  // Spent before the access token was signed, a refresh token was gone for good when the signing failed, and the
  // client was left with nothing.
  it('refresh: leaves the refresh token good when signing the access token fails', async () => {
    const { service, store } = make()
    const pair = await service.issue(principal())

    const broken = new RefreshTokenService(
      { sign: () => Promise.reject(new Error('the signing key is unavailable')) } as unknown as JWTService,
      store,
      { resolve: () => principal() },
    )

    await expect(broken.refresh(pair.refreshToken)).rejects.toThrow('the signing key is unavailable')
    expect(store.rotate).not.toHaveBeenCalled()
    await expect(service.refresh(pair.refreshToken)).resolves.toBeDefined()
  })

  // RFC 9700 §4.14.2. Read-then-write let every one of them through, which is one refresh token spent many times.
  it('refresh: lets exactly one of several simultaneous presentations of a token through', async () => {
    const { service, store } = make()
    const pair = await service.issue(principal())

    const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => service.refresh(pair.refreshToken)))

    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
    for (const outcome of outcomes.filter(o => o.status === 'rejected')) {
      expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(ErrRefreshTokenRejected)
    }

    // A token presented twice is what a stolen copy looks like, so the family is gone — the new pair with it.
    expect(store.map.size).toBe(0)
  })

  it('refresh: stops once the absolute lifetime of the family is reached, however recently it was refreshed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const store = new FakeStore()
      const service = new RefreshTokenService(jwt, store, {
        resolve: () => principal(),
        refreshTTL: 1 * Hour,
        absoluteTTL: 5000 * Second,
      })
      const first = await service.issue(principal())

      vi.setSystemTime(Date.now() + 3000_000)
      const second = await service.refresh(first.refreshToken)

      vi.setSystemTime(Date.now() + 2500_000)
      await expect(service.refresh(second.refreshToken)).rejects.toBeInstanceOf(ErrRefreshTokenRejected)
    } finally {
      vi.useRealTimers()
    }
  })

  it('issue: carries a claim type that appears more than once as the list of its values', async () => {
    const { service } = make()
    const roles = new Principal(
      true,
      new Identity('test', true, [
        new Claim('sub', 'u1', ''),
        new Claim('roles', 'admin', ''),
        new Claim('roles', 'ops', ''),
      ]),
    )

    const { accessToken } = await service.issue(roles)

    expect((await jwt.verify(accessToken)).roles).toEqual(['admin', 'ops'])
  })

  it('issue: keeps every value of a claim type that appears three times', async () => {
    const { service } = make()
    const groups = new Principal(
      true,
      new Identity('test', true, [
        new Claim('sub', 'u1', ''),
        new Claim('groups', 'eng', ''),
        new Claim('groups', 'ops', ''),
        new Claim('groups', 'on-call', ''),
      ]),
    )

    const { accessToken } = await service.issue(groups)

    expect((await jwt.verify(accessToken)).groups).toEqual(['eng', 'ops', 'on-call'])
  })

  // Claim types come from wherever the principal did — an identity provider's token, a directory. One that is
  // also the name of something every object inherits has appeared once, not twice: what is inherited is not a claim.
  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'issue: carries a claim typed "%s" as the single value it is',
    async type => {
      const { service } = make()
      const odd = new Principal(
        true,
        new Identity('test', true, [new Claim('sub', 'u1', ''), new Claim(type, 'x', '')]),
      )

      const { accessToken } = await service.issue(odd)

      expect((await jwt.verify(accessToken))[type]).toBe('x')
    },
  )
})
