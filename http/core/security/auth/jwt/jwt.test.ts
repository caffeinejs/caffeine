import { SignJWT } from 'jose'
import { describe, it, expect, vi } from 'vitest'

import type { IContext } from '../../../../context.js'
import { AuthenticationSchemeProvider } from '../scheme_provider.js'
import { AuthenticationService } from '../service.js'
import { JWTAuthenticationHandler } from './jwt.js'
import { JWTAuthenticationOptionsBuilder } from './jwt_options.js'

const SECRET = 'test-secret-key-must-be-at-least-32-chars!!'
const secretBytes = new TextEncoder().encode(SECRET)

function makeCtx(authHeader?: string) {
  const status = vi.fn().mockReturnThis()
  // A challenge is appended: a route naming several schemes advertises each of them.
  const header = vi.fn().mockReturnThis()
  const ctx = {
    req: { header: (name: string) => (name === 'authorization' ? authHeader : undefined) },
    status,
    header,
  } as unknown as IContext
  return { ctx, status, header }
}

async function sign(payload: Record<string, unknown>, opts: { issuer?: string; audience?: string } = {}) {
  let builder = new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1h')
  if (opts.issuer) {
    builder = builder.setIssuer(opts.issuer)
  }
  if (opts.audience) {
    builder = builder.setAudience(opts.audience)
  }
  return builder.sign(secretBytes)
}

async function signExpired(payload: Record<string, unknown>) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(new Date(Date.now() - 1000))
    .sign(secretBytes)
}

function makeHandler(overrides: Record<string, unknown> = {}) {
  return new JWTAuthenticationHandler('Bearer', { secret: SECRET, ...overrides })
}

describe('JWTAuthenticationHandler', () => {
  describe('authenticate()', () => {
    it('returns none when Authorization header is absent', async () => {
      const { ctx } = makeCtx(undefined)
      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeUndefined()
    })

    it('returns none when Authorization header does not start with "Bearer "', async () => {
      const { ctx } = makeCtx('Basic dXNlcjpwYXNz')
      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeUndefined()
    })

    it('accepts a lowercase "bearer" scheme token', async () => {
      // RFC 7235 §2.1: the scheme is case-insensitive, and clients send it every way.
      const token = await sign({ sub: 'alice' })
      const { ctx } = makeCtx(`bearer ${token}`)

      expect((await makeHandler().authenticate(ctx)).succeeded).toBe(true)
    })

    it('does not map registered claims onto the principal', async () => {
      // They describe the token, not the user, and would collide with application claim types. The OIDC
      // handler has always stripped them; this scheme used to emit them.
      const token = await sign({ sub: 'alice', dept: 'eng' }, { issuer: 'https://iss.example' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await makeHandler().authenticate(ctx)

      const types = result
        .ticket!.principal.claims()
        .map(c => c.type)
        .sort()
      expect(types).toEqual(['dept', 'sub'])
      // `iss` is still the issuer stamped on every claim, just not a claim of its own.
      expect(result.ticket!.principal.findFirst('sub')?.issuer).toBe('https://iss.example')
    })

    it('returns success and populates principal claims for a valid token', async () => {
      const token = await sign({ sub: 'alice' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(true)
      expect(result.ticket!.principal.findFirst('sub')?.value).toBe('alice')
    })

    it('sets scheme name on the ticket', async () => {
      const handler = new JWTAuthenticationHandler('my-scheme', { secret: SECRET })
      const token = await sign({ sub: 'u1' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await handler.authenticate(ctx)

      expect(result.ticket!.scheme).toBe('my-scheme')
    })

    it('returns fail with error for a malformed token', async () => {
      const { ctx } = makeCtx('Bearer not.a.valid.jwt')
      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    it('returns fail for an expired token', async () => {
      const token = await signExpired({ sub: 'user' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    it('returns fail when issuer does not match', async () => {
      const handler = new JWTAuthenticationHandler('Bearer', {
        secret: SECRET,
        jwtOptions: { issuer: 'https://expected.example.com', algorithms: ['HS256'] },
      })
      const token = await sign({ sub: 'u1' }, { issuer: 'https://other.example.com' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await handler.authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    it('returns fail when audience does not match', async () => {
      const handler = new JWTAuthenticationHandler('Bearer', {
        secret: SECRET,
        jwtOptions: { audience: 'my-api', algorithms: ['HS256'] },
      })
      const token = await sign({ sub: 'u1' }, { audience: 'other-api' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await handler.authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    it('maps a scalar roles claim so isInRole works', async () => {
      const token = await sign({ sub: 'u1', roles: 'admin' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await makeHandler().authenticate(ctx)

      expect(result.ticket!.principal.isInRole('admin')).toBe(true)
    })

    it('maps an array roles claim so isInRole works for each value', async () => {
      const token = await sign({ sub: 'u1', roles: ['admin', 'editor'] })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await makeHandler().authenticate(ctx)

      expect(result.ticket!.principal.isInRole('admin')).toBe(true)
      expect(result.ticket!.principal.isInRole('editor')).toBe(true)
    })

    it('respects custom roleClaimType option', async () => {
      const handler = new JWTAuthenticationHandler('Bearer', {
        secret: SECRET,
        roleClaimType: 'role',
      })
      const token = await sign({ sub: 'u1', role: 'admin' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await handler.authenticate(ctx)

      expect(result.ticket!.principal.isInRole('admin')).toBe(true)
    })

    it('fires onTokenValidated with ctx and payload on success', async () => {
      const onTokenValidated = vi.fn()
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, onTokenValidated })
      const token = await sign({ sub: 'user-hook' })
      const { ctx } = makeCtx(`Bearer ${token}`)

      await handler.authenticate(ctx)

      expect(onTokenValidated).toHaveBeenCalledOnce()

      const [passedCtx, payload] = onTokenValidated.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(passedCtx).toBe(ctx)
      expect(payload.sub).toBe('user-hook')
    })

    it('does not fire onFail when header is absent', async () => {
      const onFail = vi.fn()
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, onFail })
      const { ctx } = makeCtx(undefined)

      await handler.authenticate(ctx)

      expect(onFail).not.toHaveBeenCalled()
    })

    it('fires onFail with ctx and error on verification failure', async () => {
      const onFail = vi.fn()
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, onFail })
      const { ctx } = makeCtx('Bearer not.a.jwt')

      await handler.authenticate(ctx)

      expect(onFail).toHaveBeenCalledOnce()

      const [passedCtx, err] = onFail.mock.calls[0] as [unknown, Error]
      expect(passedCtx).toBe(ctx)
      expect(err).toBeInstanceOf(Error)
    })

    // The stamp proves a principal came from the user's record. A token, whoever signed it, cannot claim that: a
    // claim of that name is a claim like any other.
    it('takes no security stamp from the token', async () => {
      const token = await sign({ sub: 'u1', securityStamp: 'stamp-1', security_stamp: 'stamp-1' })
      const { ctx } = makeCtx(`Bearer ${token}`)

      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(true)
      expect(result.ticket!.principal.identities.map(i => i.securityStamp)).toEqual([undefined])
    })

    it('uses custom claimMapper instead of default payload mapping', async () => {
      const claimMapper = vi.fn().mockReturnValue([])
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, claimMapper })
      const token = await sign({ sub: 'u1' })
      const { ctx } = makeCtx(`Bearer ${token}`)
      const result = await handler.authenticate(ctx)

      expect(claimMapper).toHaveBeenCalledOnce()
      expect(result.succeeded).toBe(true)
    })
  })

  describe('challenge()', () => {
    it('sets status 401 and WWW-Authenticate: Bearer by default', async () => {
      const { ctx, status, header } = makeCtx()

      await makeHandler().challenge(ctx)

      expect(status).toHaveBeenCalledWith(401)
      expect(header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer', { append: true })
    })

    it('calls custom onChallenge and skips the default behaviour', async () => {
      const onChallenge = vi.fn()
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, onChallenge })
      const { ctx, status } = makeCtx()

      await handler.challenge(ctx)

      expect(onChallenge).toHaveBeenCalledWith(ctx)
      expect(status).not.toHaveBeenCalled()
    })
  })

  describe('forbid()', () => {
    // RFC 6750 §3.1: the token was good and it is not enough, which a client handles differently from a bad one.
    it('sets status 403 and says the scope is what is missing', async () => {
      const { ctx, status, header } = makeCtx()

      await makeHandler().forbid(ctx)

      expect(status).toHaveBeenCalledWith(403)
      expect(header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer error="insufficient_scope"', { append: true })
    })

    it('calls custom onForbid and skips the default behaviour', async () => {
      const onForbid = vi.fn()
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, onForbid })
      const { ctx, status } = makeCtx()

      await handler.forbid(ctx)

      expect(onForbid).toHaveBeenCalledWith(ctx)
      expect(status).not.toHaveBeenCalled()
    })
  })

  describe('RFC 6750 challenge parameters', () => {
    it('names the reason when this request failed to validate a token', async () => {
      const handler = makeHandler()
      const { ctx, header } = makeCtx(`Bearer ${await signExpired({ sub: 'u1' })}`)

      const result = await handler.authenticate(ctx)
      await handler.challenge(ctx, undefined, result)

      const [, value] = header.mock.calls.at(-1) as [string, string]
      expect(value).toMatch(/^Bearer error="invalid_token"/)
      expect(value).toMatch(/error_description=".+"/)
    })

    // RFC 6750 §3 admits no double quote and no backslash in the value, escaped or not. jose quotes the claim it
    // faults, so the description used to carry `\"exp\"`.
    it('describes the fault in the characters the RFC admits', async () => {
      const handler = makeHandler()
      const { ctx, header } = makeCtx(`Bearer ${await signExpired({ sub: 'u1' })}`)

      await handler.challenge(ctx, undefined, await handler.authenticate(ctx))

      const [, value] = header.mock.calls.at(-1) as [string, string]
      const description = /error_description="([^"]*)"$/.exec(value)?.[1]

      expect(description).toContain("'exp'")
      // oxlint-disable-next-line no-control-regex -- the RFC's character set, spelt out
      expect(description).toMatch(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/)
    })

    // What is described is the token. A failure of this server's own — a key set that could not be fetched, a
    // hook that threw — used to have its message handed to an unauthenticated caller, internal addresses and all.
    it.each([
      [
        'a key resolver that failed',
        { keyResolver: () => Promise.reject(new Error('connect ECONNREFUSED 10.1.2.3:443')) },
      ],
      [
        'a claim mapper that threw',
        {
          claimMapper: () => {
            throw new Error('users table is locked')
          },
        },
      ],
      [
        'a validation hook that threw',
        {
          onTokenValidated: () => {
            throw new Error('ldap://directory.internal timed out')
          },
        },
      ],
    ])('says invalid_token and nothing more for %s', async (_label, fault) => {
      const { keyResolver, ...options } = fault as { keyResolver?: never }
      const handler = new JWTAuthenticationHandler('Bearer', {
        ...options,
        serviceOptions: keyResolver === undefined ? { secret: SECRET } : { keyResolver, algorithm: 'HS256' },
      })
      const { ctx, header } = makeCtx(`Bearer ${await sign({ sub: 'u1' })}`)

      const result = await handler.authenticate(ctx)
      await handler.challenge(ctx, undefined, result)

      expect(result.succeeded).toBe(false)
      expect(header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer error="invalid_token"', { append: true })
    })

    it('stays a bare challenge when no credential was presented', async () => {
      // Nothing was offered, so there is no token to fault — inventing `invalid_token` would tell the
      // client to refresh something it never sent.
      const handler = makeHandler()
      const { ctx, header } = makeCtx()

      const result = await handler.authenticate(ctx)
      await handler.challenge(ctx, undefined, result)

      expect(header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer', { append: true })
    })

    it('omits the description when includeErrorDetails is off', async () => {
      const handler = new JWTAuthenticationHandler('Bearer', { secret: SECRET, includeErrorDetails: false })
      const { ctx, header } = makeCtx(`Bearer ${await signExpired({ sub: 'u1' })}`)

      const result = await handler.authenticate(ctx)
      await handler.challenge(ctx, undefined, result)

      expect(header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer error="invalid_token"', { append: true })
    })

    it('names the reason when the coordinator drives authenticate and challenge', async () => {
      // The wiring that carries the reason in production: the handler reports it in the result it returns,
      // the coordinator records it against the request, and hands it back when the same scheme challenges.
      const handler = makeHandler()
      const provider = new AuthenticationSchemeProvider(new Map([['Bearer', { get: () => handler }]]), {
        defaultAuthenticateScheme: 'Bearer',
      })
      const coordinator = new AuthenticationService(provider)
      const { ctx, header } = makeCtx(`Bearer ${await signExpired({ sub: 'u1' })}`)

      await coordinator.authenticate(ctx, 'Bearer')
      await coordinator.challenge(ctx, 'Bearer')

      const [, value] = header.mock.calls.at(-1) as [string, string]
      expect(value).toMatch(/^Bearer error="invalid_token"/)
    })

    it('stays a bare challenge when the scheme has not run for this request', async () => {
      const handler = makeHandler()
      const provider = new AuthenticationSchemeProvider(new Map([['Bearer', { get: () => handler }]]), {
        defaultAuthenticateScheme: 'Bearer',
      })
      const coordinator = new AuthenticationService(provider)
      const { ctx, header } = makeCtx(`Bearer ${await signExpired({ sub: 'u1' })}`)

      await coordinator.challenge(ctx, 'Bearer')

      expect(header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer', { append: true })
    })
  })

  describe('issuer and audience are required', () => {
    // `jose` skips a check whose expected value is undefined, so an unconfigured scheme verifies the
    // signature and nothing else — with a shared symmetric secret that admits every sibling service's
    // tokens. The builder refuses that configuration rather than defaulting it open.
    it('refuses to build without an issuer', () => {
      expect(() => new JWTAuthenticationOptionsBuilder().secret(SECRET).audience('api').build()).toThrow(/issuer/)
    })

    it('refuses to build without an audience', () => {
      expect(() =>
        new JWTAuthenticationOptionsBuilder().secret(SECRET).issuer('https://issuer.example').build(),
      ).toThrow(/audience/)
    })

    it('builds once both are pinned', () => {
      const opts = new JWTAuthenticationOptionsBuilder()
        .secret(SECRET)
        .issuer('https://issuer.example')
        .audience('api')
        .build()

      expect(opts.jwtOptions?.issuer).toBe('https://issuer.example')
      expect(opts.jwtOptions?.audience).toBe('api')
    })

    it('builds when the checks are waived explicitly', () => {
      const opts = new JWTAuthenticationOptionsBuilder().secret(SECRET).allowAnyIssuer().allowAnyAudience().build()

      // Waived means absent, not `undefined`-valued: an explicit undefined would spread over and erase a
      // service-level default in JWTService.verify.
      expect(opts.jwtOptions).not.toHaveProperty('issuer')
      expect(opts.jwtOptions).not.toHaveProperty('audience')
    })
  })
})
