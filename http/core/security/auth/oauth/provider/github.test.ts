import { Millisecond, Second } from '@caffeinejs/std/duration'
import { describe, it, expect, vi, afterEach } from 'vitest'

import type { IContext } from '../../../../../context.js'
import { AuthenticationBuilder } from '../../builder.js'
import type { CookieAuthenticationOptionsBuilder } from '../../cookie/cookie_options.js'
import { encodeState } from '../../internal/remote/state_store.js'
import { wireSignIn } from '../../sign_in.testkit.js'
import { OAuth2AuthenticationHandler } from '../oauth.js'
import type { OAuth2AuthenticationOptions } from '../options.js'
import { GITHUB_ENDPOINTS, GithubAuthenticationOptionsBuilder, githubOAuth2Preset } from './github.js'

const SESSION_SECRET = 'github-test-secret-at-least-32-chars!!'
const SCHEME = 'GitHub'
const CALLBACK_URL = 'https://app.example.com/auth/github'

function baseOptions(overrides: Record<string, unknown> = {}) {
  return githubOAuth2Preset({
    clientID: 'client',
    clientSecret: 'secret',
    sessionSecret: SESSION_SECRET,
    callbackURL: CALLBACK_URL,
    ...overrides,
  })
}

function makeCtx(
  overrides: Partial<{
    cookies: Record<string, string>
    query: Record<string, string>
    url: string
    headers: Record<string, string>
    signal: AbortSignal
  }> = {},
) {
  const cookies = overrides.cookies ?? {}
  const query = overrides.query ?? {}
  // A browser navigation by default: a GitHub sign-in is one, and it is the branch of `challenge()` these
  // tests are about. The 401 branch has its own coverage in oidc/oidc.test.ts.
  const headers = overrides.headers ?? { 'sec-fetch-mode': 'navigate' }
  const cookie = vi.fn().mockReturnThis()
  const deleteCookie = vi.fn().mockReturnThis()
  const redirect = vi.fn().mockReturnThis()
  const header = vi.fn().mockReturnThis()

  const ctx = {
    req: {
      url: overrides.url ?? '/dashboard',
      cookie: (name?: string) => (name === undefined ? cookies : cookies[name]),
      query: (key?: string) => (key === undefined ? query : query[key]),
      header: (name?: string) => (name === undefined ? headers : headers[name]),
    },
    signal: overrides.signal ?? new AbortController().signal,
    cookie,
    deleteCookie,
    redirect,
    header,
    status: vi.fn(() => ctx),
  } as unknown as IContext

  return { ctx, cookie, deleteCookie, redirect, header }
}

const USER = { id: 4242, login: 'octocat', name: 'The Octocat', email: null }

interface StubOptions {
  tokenBody?: string
  tokenStatus?: number
  user?: Record<string, unknown>
  emails?: unknown
  /** Answers the emails endpoint with this status and this unread body instead of the emails. */
  emailsRefusal?: { status: number; body: ReadableStream }
  /** The emails endpoint answers only when its call is aborted; this runs when the call reaches it. */
  emailsSilent?: () => void
}

function stubGithub(opts: StubOptions = {}) {
  const seen: Array<{ url: string; headers: Record<string, string>; signal?: AbortSignal | null }> = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, signal: init?.signal })

      if (url === GITHUB_ENDPOINTS.tokenEndpoint) {
        const body = opts.tokenBody ?? JSON.stringify({ access_token: 'gho_test', token_type: 'bearer' })
        return {
          ok: opts.tokenStatus === undefined || opts.tokenStatus < 400,
          status: opts.tokenStatus ?? 200,
          json: () => Promise.resolve(JSON.parse(body)),
        }
      }
      if (url === GITHUB_ENDPOINTS.userInfoEndpoint) {
        return { ok: true, status: 200, json: () => Promise.resolve(opts.user ?? USER) }
      }
      if (url === GITHUB_ENDPOINTS.emailsEndpoint) {
        if (opts.emailsSilent !== undefined) {
          const { signal } = init!
          return new Promise<never>((_, reject) => {
            signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
            opts.emailsSilent!()
          })
        }
        if (opts.emailsRefusal !== undefined) {
          return new Response(opts.emailsRefusal.body, { status: opts.emailsRefusal.status })
        }
        return { ok: true, status: 200, json: () => Promise.resolve(opts.emails ?? []) }
      }
      return { ok: false, status: 404, json: () => Promise.resolve({}) }
    }),
  )

  return seen
}

async function stateCookie(issuer = 'https://github.com') {
  return encodeState(
    {
      state: 'st',
      nonce: 'n',
      codeVerifier: 'cv',
      pkceMethod: 'S256',
      returnTo: '/dashboard',
      scheme: SCHEME,
      issuer,
    },
    SESSION_SECRET,
    SCHEME,
  )
}

async function signIn(
  handler: OAuth2AuthenticationHandler,
  signal?: AbortSignal,
  cookieOptions?: (b: CookieAuthenticationOptionsBuilder) => void,
) {
  const { cookie: signInCookie } = wireSignIn(handler, { cookie: cookieOptions })
  const cookieName = signInCookie.options.cookieName!
  const { ctx, cookie, redirect } = makeCtx({
    signal,
    cookies: { [`${handler.stateCookieName}.st`]: await stateCookie() },
    query: { code: 'auth-code', state: 'st' },
  })
  await handler.processCallback(ctx)
  const call = cookie.mock.calls.find(c => c[0] === cookieName)
  return { cookieValue: call?.[1] as string, cookieName, redirect }
}

describe('GitHub OAuth2 sign-in', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('signs a user in from the user info endpoint', async () => {
    stubGithub()
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())

    const { cookieValue, cookieName, redirect } = await signIn(handler)
    expect(redirect).toHaveBeenCalledWith('/dashboard', 302)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)

    expect(result.succeeded).toBe(true)
    // GitHub numbers its users. A number in the claim fails every reader of `sub` that takes a string: a refresh
    // token's subject, a remember-me series, `hasClaim('sub', '4242')`.
    expect(result.ticket!.principal.findFirst('sub')?.value).toBe('4242')
    expect(result.ticket!.principal.hasClaim('sub', '4242')).toBe(true)
    expect(result.ticket!.principal.findFirst('login')?.value).toBe('octocat')
  })

  it("does not let the provider name the caller's roles", async () => {
    // The user info body is unsigned JSON whose fields the provider chooses and whose values are often
    // whatever the user typed into their profile. Copying it wholesale — which is what the default mapper
    // used to do — puts a field called `roles` under the default roleClaimType, and `isInRole` reads it.
    stubGithub({ user: { id: 4242, login: 'octocat', roles: 'admin' } })
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())

    const { cookieValue, cookieName } = await signIn(handler)
    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)

    expect(result.succeeded).toBe(true)
    expect(result.ticket!.principal.isInRole('admin')).toBe(false)
    expect(result.ticket!.principal.hasClaim('roles')).toBe(false)
  })

  it('maps only the allowlisted user info fields', async () => {
    stubGithub({ user: { id: 4242, login: 'octocat', name: 'Mona', gravatar_id: 'abc', company: '@github' } })
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())

    const { cookieValue, cookieName } = await signIn(handler)
    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)

    const types = result
      .ticket!.principal.claims()
      .map(c => c.type)
      .sort()
    expect(types).toEqual(['login', 'name', 'sub'])
  })

  // The single most likely way a GitHub integration fails: without an explicit Accept header
  // the token endpoint answers form-encoded and every downstream error is misleading.
  it('asks the token endpoint for JSON', async () => {
    const seen = stubGithub()
    await signIn(new OAuth2AuthenticationHandler(SCHEME, baseOptions()))

    const tokenCall = seen.find(s => s.url === GITHUB_ENDPOINTS.tokenEndpoint)
    expect(tokenCall!.headers.Accept).toBe('application/json')
  })

  it('reports a form-encoded token response as a content-type problem', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === GITHUB_ENDPOINTS.tokenEndpoint) {
          return { ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token a')) }
        }
        return { ok: false, status: 404, json: () => Promise.resolve({}) }
      }),
    )

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())
    const { ctx } = makeCtx({
      cookies: { [`${handler.stateCookieName}.st`]: await stateCookie() },
      query: { code: 'c', state: 'st' },
    })

    // Not "no access token" — that sends the reader looking at scopes and credentials.
    await expect(handler.processCallback(ctx)).rejects.toThrow('non-JSON body')
  })

  it('sends a User-Agent, which the GitHub API requires', async () => {
    const seen = stubGithub()
    await signIn(new OAuth2AuthenticationHandler(SCHEME, baseOptions()))

    const userCall = seen.find(s => s.url === GITHUB_ENDPOINTS.userInfoEndpoint)
    expect(userCall!.headers['User-Agent']).toBeDefined()
  })

  it('uses the immutable numeric id as the subject, not the renameable login', async () => {
    stubGithub()
    const captured: Array<{ subject: string }> = []
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())

    await signIn(handler, undefined, cookie =>
      cookie.sessionStore({
        store: async (_k, session) => void captured.push(session),
        retrieve: async () => undefined,
        remove: async () => {},
        removeBySubject: async () => {},
      }),
    )
    expect(captured[0].subject).toBe('4242')
  })

  it('rejects a user info response with no subject field', async () => {
    stubGithub({ user: { login: 'octocat' } })
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())
    const { ctx } = makeCtx({
      cookies: { [`${handler.stateCookieName}.st`]: await stateCookie() },
      query: { code: 'c', state: 'st' },
    })

    await expect(handler.processCallback(ctx)).rejects.toThrow('has no "id" field')
  })

  // #10: OAuth2 binds the issuer (authorization endpoint origin) into state like OIDC does, and
  // the base now re-checks it. A code minted against a provider this handler no longer points at
  // must not be exchanged against the new one — the mix-up defense OIDC already had.
  it('rejects a callback whose state was minted against a different issuer', async () => {
    stubGithub()
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())
    const { ctx } = makeCtx({
      cookies: { [`${handler.stateCookieName}.st`]: await stateCookie('https://evil.example.com') },
      query: { code: 'auth-code', state: 'st' },
    })

    await expect(handler.processCallback(ctx)).rejects.toThrow('different issuer')
  })

  it('sends PKCE, which GitHub supports with S256 only', async () => {
    stubGithub()
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions())
    const { ctx, redirect } = makeCtx()

    await handler.challenge(ctx)

    const url = new URL(redirect.mock.calls[0][0] as string)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toBeTruthy()
  })
})

describe('GitHub email enrichment', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('fetches the verified primary email when asked', async () => {
    stubGithub({
      emails: [
        { email: 'other@example.com', primary: false, verified: true },
        { email: 'octocat@example.com', primary: true, verified: true },
      ],
    })

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true }))
    const { cookieValue, cookieName } = await signIn(handler)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.ticket!.principal.findFirst('email')?.value).toBe('octocat@example.com')
  })

  // An account can hold an address it has never proven it owns; treating one as identity
  // would let a user claim someone else's email.
  it('ignores an unverified primary email', async () => {
    stubGithub({
      emails: [{ email: 'unverified@example.com', primary: true, verified: false }],
    })

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true }))
    const { cookieValue, cookieName } = await signIn(handler)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.ticket!.principal.findFirst('email')).toBeUndefined()
  })

  it('bounds the emails request with a deadline', async () => {
    const seen = stubGithub({ emails: [{ email: 'a@b.com', primary: true, verified: true }] })
    await signIn(new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true })))

    const emailCall = seen.find(s => s.url === GITHUB_ENDPOINTS.emailsEndpoint)
    expect(emailCall!.signal).toBeInstanceOf(AbortSignal)
  })

  // The deadline takes whole milliseconds, and refuses a fraction: the email would be dropped as if the call failed.
  it('fetches the email under a timeout that is not a whole number of milliseconds', async () => {
    stubGithub({ emails: [{ email: 'a@b.com', primary: true, verified: true }] })
    const handler = new OAuth2AuthenticationHandler(
      SCHEME,
      baseOptions({ includeEmail: true, httpTimeout: 5 * Second + 0.5 * Millisecond }),
    )

    const { cookieValue, cookieName } = await signIn(handler)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.ticket!.principal.findFirst('email')?.value).toBe('a@b.com')
  })

  it('cancels the body of a refused emails request, so its connection is freed', async () => {
    let cancelled = false
    stubGithub({
      emailsRefusal: { status: 403, body: new ReadableStream({ cancel: () => void (cancelled = true) }) },
    })

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true }))
    const { cookieValue } = await signIn(handler)

    expect(cookieValue).toBeDefined()
    expect(cancelled).toBe(true)
  })

  it('stops waiting for the emails endpoint once the client has left, and fails the callback without issuing a session', async () => {
    let reached!: () => void
    const requested = new Promise<void>(resolve => (reached = resolve))
    stubGithub({ emailsSilent: () => reached() })
    const handler = new OAuth2AuthenticationHandler(
      SCHEME,
      baseOptions({ includeEmail: true, httpTimeout: 60 * Second }),
    )
    const request = new AbortController()
    const left = new Error('client left')
    const { cookie: signInCookie } = wireSignIn(handler)
    const { ctx, cookie } = makeCtx({
      signal: request.signal,
      cookies: { [`${handler.stateCookieName}.st`]: await stateCookie() },
      query: { code: 'auth-code', state: 'st' },
    })

    const outcome = expect(handler.processCallback(ctx)).rejects.toBe(left)
    await requested
    request.abort(left)

    await outcome
    expect(cookie.mock.calls.some(c => c[0] === signInCookie.options.cookieName)).toBe(false)
  })

  it('signs the user in without an email when the emails endpoint outlasts its deadline while the client waits', async () => {
    stubGithub({ emailsSilent: () => undefined })
    const handler = new OAuth2AuthenticationHandler(
      SCHEME,
      baseOptions({ includeEmail: true, httpTimeout: 50 * Millisecond }),
    )

    const { cookieValue, cookieName } = await signIn(handler)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.succeeded).toBe(true)
    expect(result.ticket!.principal.findFirst('email')).toBeUndefined()
  })

  it("hands the request's signal on to the application's own enrichment", async () => {
    stubGithub({ emails: [{ email: 'octocat@example.com', primary: true, verified: true }] })
    const enrichUserInfo = vi.fn<NonNullable<OAuth2AuthenticationOptions['enrichUserInfo']>>(userInfo => userInfo)
    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true, enrichUserInfo }))
    const request = new AbortController()

    await signIn(handler, request.signal)
    const received = enrichUserInfo.mock.calls[0]![2]
    expect(received).toBeInstanceOf(AbortSignal)
    expect(received.aborted).toBe(false)

    request.abort()

    expect(received.aborted).toBe(true)
  })

  it('signs the user in anyway when the emails endpoint fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === GITHUB_ENDPOINTS.emailsEndpoint) {
          throw new DOMException('The operation was aborted', 'TimeoutError')
        }
        if (url === GITHUB_ENDPOINTS.tokenEndpoint) {
          return { ok: true, status: 200, json: () => Promise.resolve({ access_token: 'gho_test' }) }
        }
        if (url === GITHUB_ENDPOINTS.userInfoEndpoint) {
          return { ok: true, status: 200, json: () => Promise.resolve(USER) }
        }
        return { ok: false, status: 404, json: () => Promise.resolve({}) }
      }),
    )

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true }))
    const { cookieValue, cookieName } = await signIn(handler)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    // Identity comes from /user; a missing optional email is not a reason to deny the login.
    expect(result.succeeded).toBe(true)
    expect(result.ticket!.principal.findFirst('email')).toBeUndefined()
  })

  // A refusal may carry no body: there is nothing to cancel, and the sign-in goes on without an email.
  it('signs the user in without an email when the emails endpoint refuses with no body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === GITHUB_ENDPOINTS.emailsEndpoint) {
          return new Response(null, { status: 403 })
        }
        if (url === GITHUB_ENDPOINTS.tokenEndpoint) {
          return { ok: true, status: 200, json: () => Promise.resolve({ access_token: 'gho_test' }) }
        }
        if (url === GITHUB_ENDPOINTS.userInfoEndpoint) {
          return { ok: true, status: 200, json: () => Promise.resolve(USER) }
        }
        return { ok: false, status: 404, json: () => Promise.resolve({}) }
      }),
    )

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true }))
    const { cookieValue, cookieName } = await signIn(handler)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.succeeded).toBe(true)
    expect(result.ticket!.principal.findFirst('email')).toBeUndefined()
  })

  it('does not call the emails endpoint unless asked', async () => {
    const seen = stubGithub()
    await signIn(new OAuth2AuthenticationHandler(SCHEME, baseOptions()))

    expect(seen.some(s => s.url === GITHUB_ENDPOINTS.emailsEndpoint)).toBe(false)
  })

  // Asking for the email is not a reason to lose the application's own enrichment, and an application that looks
  // a user up by email needs the one this found.
  it("runs the application's own enrichment too, after the email is in", async () => {
    stubGithub({ emails: [{ email: 'octocat@example.com', primary: true, verified: true }] })

    const enrichUserInfo = vi.fn((userInfo: Record<string, unknown>, _tokens: { accessToken?: string }) => ({
      ...userInfo,
      name: `${String(userInfo.email)} looked up`,
    }))

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ includeEmail: true, enrichUserInfo }))
    const { cookieValue, cookieName } = await signIn(handler)

    expect(enrichUserInfo).toHaveBeenCalledOnce()
    expect(enrichUserInfo.mock.calls[0][0]).toMatchObject({ id: 4242, email: 'octocat@example.com' })
    expect(enrichUserInfo.mock.calls[0][1]).toMatchObject({ accessToken: 'gho_test' })

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.ticket!.principal.findFirst('email')?.value).toBe('octocat@example.com')
    expect(result.ticket!.principal.findFirst('name')?.value).toBe('octocat@example.com looked up')
  })

  it("runs the application's own enrichment alone when the email was not asked for", async () => {
    const seen = stubGithub()
    const enrichUserInfo = vi.fn((userInfo: Record<string, unknown>) => ({ ...userInfo, name: 'Enriched' }))

    const handler = new OAuth2AuthenticationHandler(SCHEME, baseOptions({ enrichUserInfo }))
    const { cookieValue, cookieName } = await signIn(handler)

    expect(seen.some(s => s.url === GITHUB_ENDPOINTS.emailsEndpoint)).toBe(false)

    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    expect(result.ticket!.principal.findFirst('name')?.value).toBe('Enriched')
  })

  it('does not let a caller header override the user info bearer token', async () => {
    const seen = stubGithub()
    await signIn(
      new OAuth2AuthenticationHandler(
        SCHEME,
        baseOptions({
          userInfoHeaders: { Authorization: 'token static-attacker-token' },
        }),
      ),
    )

    const userCall = seen.find(s => s.url === GITHUB_ENDPOINTS.userInfoEndpoint)
    expect(userCall!.headers.Authorization).toBe('Bearer gho_test')
  })
})

describe('GithubAuthenticationOptionsBuilder', () => {
  afterEach(() => vi.unstubAllGlobals())

  function minimal(): GithubAuthenticationOptionsBuilder {
    return new GithubAuthenticationOptionsBuilder()
      .clientID('client')
      .clientSecret('secret')
      .sessionSecret(SESSION_SECRET)
      .callbackURL(CALLBACK_URL)
  }

  const EMAILS = [{ email: 'octocat@example.com', primary: true, verified: true }]

  async function claimsOf(handler: OAuth2AuthenticationHandler): Promise<Record<string, unknown>> {
    const { cookieValue, cookieName } = await signIn(handler)
    const result = await handler.authenticate(makeCtx({ cookies: { [cookieName]: cookieValue } }).ctx)
    return Object.fromEntries(result.ticket!.principal.claims().map(c => [c.type, c.value]))
  }

  it('signs the user in with the verified primary email when their profile shows none', async () => {
    stubGithub({ emails: EMAILS })
    const handler = new OAuth2AuthenticationHandler(SCHEME, minimal().includeEmail().toOptions())

    expect((await claimsOf(handler)).email).toBe('octocat@example.com')
  })

  it.each([
    ['left as it is', minimal],
    ['with the email turned off again', () => minimal().includeEmail().includeEmail(false)],
  ])('asks for no email unless told to: a builder %s', async (_what, build) => {
    const seen = stubGithub()
    const handler = new OAuth2AuthenticationHandler(SCHEME, build().toOptions())

    await signIn(handler)

    expect(handler.options.scopes).toEqual(['read:user'])
    expect(seen.map(s => s.url)).toEqual([GITHUB_ENDPOINTS.tokenEndpoint, GITHUB_ENDPOINTS.userInfoEndpoint])
  })

  it("builds with GitHub's endpoints and the email scope", () => {
    expect(minimal().includeEmail().build(SCHEME)).toMatchObject({
      authorizationEndpoint: GITHUB_ENDPOINTS.authorizationEndpoint,
      tokenEndpoint: GITHUB_ENDPOINTS.tokenEndpoint,
      userInfoEndpoint: GITHUB_ENDPOINTS.userInfoEndpoint,
      scopes: ['read:user', 'user:email'],
    })
  })

  it('takes the email the profile shows, and asks for no other', async () => {
    const seen = stubGithub({ user: { ...USER, email: 'public@example.com' }, emails: EMAILS })
    const handler = new OAuth2AuthenticationHandler(SCHEME, minimal().includeEmail().toOptions())

    expect((await claimsOf(handler)).email).toBe('public@example.com')
    expect(seen.map(s => s.url)).toEqual([GITHUB_ENDPOINTS.tokenEndpoint, GITHUB_ENDPOINTS.userInfoEndpoint])
  })

  // GitHub refuses a call that names no agent.
  it.each([
    ['caffeinejs', () => minimal().includeEmail()],
    ['my-app', () => minimal().includeEmail().userAgent('my-app')],
  ])('names %s as the user agent of every call to GitHub', async (agent, build) => {
    const seen = stubGithub({ emails: EMAILS })

    await signIn(new OAuth2AuthenticationHandler(SCHEME, build().toOptions()))

    expect(seen.map(s => [s.url, s.headers['User-Agent']])).toEqual([
      [GITHUB_ENDPOINTS.tokenEndpoint, agent],
      [GITHUB_ENDPOINTS.userInfoEndpoint, agent],
      [GITHUB_ENDPOINTS.emailsEndpoint, agent],
    ])
  })

  const headersFirst = () =>
    minimal()
      .tokenRequestHeaders({ 'User-Agent': 'for-token' })
      .userInfoHeaders({ 'User-Agent': 'for-user-info' })
      .userAgent('my-app')
  const userAgentFirst = () =>
    minimal()
      .userAgent('my-app')
      .tokenRequestHeaders({ 'User-Agent': 'for-token' })
      .userInfoHeaders({ 'User-Agent': 'for-user-info' })

  it.each([
    ['before', headersFirst],
    ['after', userAgentFirst],
  ])('lets a header set for one endpoint win over the user agent, set %s it', async (_when, build) => {
    const seen = stubGithub()

    await signIn(new OAuth2AuthenticationHandler(SCHEME, build().toOptions()))

    expect(seen.map(s => s.headers['User-Agent'])).toEqual(['for-token', 'for-user-info'])
  })

  it('takes settings made after its options were read, and completes them once', async () => {
    const seen = stubGithub({ emails: EMAILS })
    const enrichUserInfo = vi.fn((userInfo: Record<string, unknown>) => userInfo)
    const builder = minimal().includeEmail().enrichUserInfo(enrichUserInfo)
    builder.toOptions()
    builder.userAgent('my-app')

    await signIn(new OAuth2AuthenticationHandler(SCHEME, builder.toOptions()))

    expect(seen.map(s => [s.url, s.headers['User-Agent']])).toEqual([
      [GITHUB_ENDPOINTS.tokenEndpoint, 'my-app'],
      [GITHUB_ENDPOINTS.userInfoEndpoint, 'my-app'],
      [GITHUB_ENDPOINTS.emailsEndpoint, 'my-app'],
    ])
    expect(enrichUserInfo).toHaveBeenCalledOnce()
  })

  it("adds the claims the builder maps to GitHub's own, and drops the ones it removes", async () => {
    stubGithub({ user: { ...USER, company: '@github' } })
    const handler = new OAuth2AuthenticationHandler(
      SCHEME,
      minimal().mapClaims({ company: 'company' }).removeClaims('name').toOptions(),
    )

    expect(await claimsOf(handler)).toEqual({ sub: '4242', login: 'octocat', company: '@github' })
  })
})

describe('builder registration', () => {
  it('addGithub configures without throwing', () => {
    expect(() =>
      new AuthenticationBuilder().addGithub('GitHub', o =>
        o.clientID('id').clientSecret('secret').sessionSecret(SESSION_SECRET).callbackURL(CALLBACK_URL),
      ),
    ).not.toThrow()
  })

  it('addOAuth2 configures a fully specified provider without throwing', () => {
    // The handler constructor is the single resolution point; a second pass in the builder
    // would re-default and, historically, could reject an already-resolved object.
    expect(() =>
      new AuthenticationBuilder().addOAuth2('Custom', o =>
        o
          .clientID('id')
          .clientSecret('secret')
          .sessionSecret(SESSION_SECRET)
          .callbackURL(CALLBACK_URL)
          .authorizationEndpoint('https://p.example.com/auth')
          .tokenEndpoint('https://p.example.com/token')
          .userInfoEndpoint('https://p.example.com/me'),
      ),
    ).not.toThrow()
  })
})

describe('githubOAuth2Preset scope defaulting', () => {
  it('defaults the scope when handed an empty array', () => {
    const opts = githubOAuth2Preset({
      clientID: 'id',
      clientSecret: 'secret',
      sessionSecret: SESSION_SECRET,
      callbackURL: CALLBACK_URL,
      scopes: [],
      includeEmail: true,
    })
    expect(opts.scopes).toContain('read:user')
    expect(opts.scopes).toContain('user:email')
  })

  it('respects an explicit non-empty scope', () => {
    const opts = githubOAuth2Preset({
      clientID: 'id',
      clientSecret: 'secret',
      sessionSecret: SESSION_SECRET,
      callbackURL: CALLBACK_URL,
      scopes: ['repo'],
    })
    expect(opts.scopes).toEqual(['repo'])
  })
})
