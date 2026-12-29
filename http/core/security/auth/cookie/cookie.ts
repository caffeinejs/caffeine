import { randomBytes } from 'node:crypto'

import type { Provider } from '@caffeinejs/di'
import { type Duration, Second, truncate } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../../../context.js'
import type { CookieSerializeOptions } from '../../../cookie/options.js'
import { callInside, insideOf, tryInside } from '../../../lifecycle/lifecycle.js'
import { Claim, Identity, Principal } from '../../identity.js'
import { buildCredentialPrincipal, hasCurrentStamp, type UserProvider } from '../credentials/index.js'
import { ErrAuthConfiguration, ErrAuthSessionStoreUnavailable } from '../errors.js'
import { BaseAuthenticationHandler, type SignInAuthenticationHandler } from '../handler.js'
import { noStore } from '../internal/no_store.js'
import {
  challengeHeaders,
  isSafeReturnPath,
  returnTargetOf,
  shouldRedirectChallenge,
} from '../internal/remote/config.js'
import { sealingSecrets, type SealingSecret } from '../internal/sealed_jwt.js'
import {
  newSeriesToken,
  nowSeconds,
  parseToken,
  readSeriesToken,
  rotateSeriesToken,
  type SeriesTokenPolicy,
} from '../internal/series_token.js'
import {
  AuthenticateResult,
  type AuthenticationProperties,
  AuthenticationTicket,
  type RemoteAuthenticationTokens,
} from '../ticket.js'
import { openSession, openSessionRef, sealSession, sealSessionRef } from './_session_cookie.js'
import type { CookieAuthenticationOptions } from './cookie_options.js'
import { assertValidSession, type CookieSession } from './cookie_session_store.js'
import type { RememberMeTokenStore } from './remember_me_token_store.js'

/**
 * The claim a principal carries when the session was restored from a remember-me credential instead of a
 * sign-in. A route that must not accept that — a change of password, a payment — asks for its absence.
 */
export const REMEMBERED_CLAIM = 'remembered'

/** A session the cookie carried, restored: what it holds, and what the cookie it came in says about it. */
interface OpenedSession {
  principal: Principal
  session: CookieSession
  /** When the cookie's token expires, in seconds since the epoch. */
  exp: number
  /** Whether an older secret opened the cookie, so it is sealed again with the current one. */
  renew: boolean
  /** The stored session's key, with a session store. */
  key?: string
  tokens?: RemoteAuthenticationTokens
}

/**
 * What reading the session cookie came to. `unreadable` will never be accepted and is cleared; `missing` is a
 * reference whose stored session is gone, left in place since a newer one may be on its way; `outage` is a store that
 * could not answer.
 */
type SessionRead =
  | { status: 'opened'; opened: OpenedSession }
  | { status: 'unreadable' | 'missing' | 'outage'; error: Error }

/**
 * Cookie session scheme, carrying the principal in an encrypted JWT.
 *
 * `persist` is sign-in (seal the principal into the cookie), `revoke` is sign-out (clear it),
 * `authenticate` reads and unseals the cookie back into a principal. A login endpoint verifies
 * credentials with `CredentialsService` and then persists the session via `AuthenticationService`.
 * Needs cookies on: a gate refuses to start on a server whose cookies are off.
 *
 * Without a `sessionStore` the session is the sealed cookie itself, so between issue and expiry nothing server-side is
 * consulted — `validatePrincipal` is the hook for applications that need a say. With one, the cookie carries only the
 * key of a session kept in the store, which can be revoked before it expires.
 *
 * It is the scheme an OAuth strategy signs users in to: a session restores the principal as it was persisted, its
 * identity type and role claim type included, and remembers which scheme signed it in.
 *
 * `challenge` and `forbid` both answer a browser navigation with a redirect and everything else with a
 * status, so one scheme can serve a page and an API.
 *
 * With durable remember-me enabled (`rememberMe()` option + a bound `RememberMeTokenStore` and
 * `UserProvider`), a persistent series+token credential survives session-cookie expiry, rotates on
 * each use, detects stolen-token replay, and is revocable server-side.
 */
export class CookieAuthenticationHandler
  extends BaseAuthenticationHandler<CookieAuthenticationOptions>
  implements SignInAuthenticationHandler
{
  readonly signsIn = true

  readonly #name: string
  readonly #secrets: readonly SealingSecret[]

  #rememberStore: Provider<RememberMeTokenStore> | undefined
  #userProvider: Provider<UserProvider> | undefined
  #localRoleClaimType = 'roles'

  constructor(name: string, options: CookieAuthenticationOptions) {
    super(options)
    this.#name = name
    this.#secrets = sealingSecrets(options.sessionSecret)
  }

  /**
   * Called by the authentication feature as the container starts, when durable remember-me is enabled. The store and
   * the user provider are read from their providers when a request needs them. `roleClaimType` is the one every sign-in
   * of the application's own users reads roles with, so a restored user has the roles they signed in with.
   */
  setRememberDeps(
    store: Provider<RememberMeTokenStore>,
    userProvider: Provider<UserProvider>,
    roleClaimType = 'roles',
  ): void {
    this.#rememberStore = store
    this.#userProvider = userProvider
    this.#localRoleClaimType = roleClaimType
  }

  #durable(): boolean {
    return this.options.rememberMe === true && this.#rememberStore !== undefined && this.#userProvider !== undefined
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    const raw = ctx.req.cookie(this.options.cookieName!)
    let refused: Error | undefined

    if (raw) {
      // Only the reading is guarded. `validatePrincipal` runs outside it: when the application cannot tell
      // whether a session still stands — its store is down — that is an error to surface, not a reason to treat
      // a good cookie as a forged one and quietly sign the user out.
      const read = await this.#read(ctx, raw)

      if (read.status === 'opened') {
        const { opened } = read
        const principal = await this.#validate(ctx, opened.principal)
        if (principal) {
          if (opened.renew) {
            await this.#reseal(ctx, opened)
          }

          return AuthenticateResult.success(
            new AuthenticationTicket(principal, this.#name, {
              issuingScheme: opened.session.issuingScheme,
              loginSubject: opened.session.loginSubject,
              tokens: opened.tokens,
            }),
          )
        }

        // The hook rejected the session. It goes, and the browser stops presenting a credential that will never
        // be accepted again; then on as if none had been sent.
        await this.#discard(ctx, opened.key)
        return AuthenticateResult.none()
      }

      // A store that cannot answer says nothing about the session: the request fails, and the cookie stays.
      if (read.status === 'outage') {
        await callInside(ctx, () => this.options.onFail?.(ctx, read.error))
        return AuthenticateResult.fail(read.error)
      }

      // Expired, tampered with, or sealed under another secret: it will never be accepted, so it goes too. A
      // reference whose session is gone stays: a sign-in may have replaced it in a response still on its way, and
      // clearing it here could land after that response and delete the newer session.
      if (read.status === 'unreadable') {
        this.#clearSessionCookie(ctx)
      }

      refused = read.error
      await callInside(ctx, () => this.options.onFail?.(ctx, read.error))
    }

    if (this.#durable()) {
      const remembered = await this.#refreshFromRemember(ctx)
      // With no remember-me credential to restore from, a session that was refused stays refused: it says nothing of
      // whose it was, which is not the same as no session at all.
      return remembered.succeeded || remembered.error !== undefined || refused === undefined
        ? remembered
        : AuthenticateResult.fail(refused)
    }

    return refused === undefined ? AuthenticateResult.none() : AuthenticateResult.fail(refused)
  }

  /**
   * Runs the configured `validatePrincipal` hook, if any.
   *
   * The sealed cookie is self-contained, so between issue and expiry the server has no say in whether it
   * still stands: a password change, a revoked account or a role removal does not reach a session already
   * in the wild, and the default lifetime is eight hours. This is the hook that lets a deployment answer
   * "is this session still good?" per request.
   *
   * Returning a principal replaces the one from the cookie, so the hook doubles as the refresh path for a
   * session whose claims have gone stale. Returning `null` rejects it.
   */
  async #validate(ctx: IContext, principal: Principal): Promise<Principal | null> {
    const validate = this.options.validatePrincipal
    return validate === undefined ? principal : callInside(ctx, () => validate(ctx, principal))
  }

  /**
   * Signs the ticket's principal in: writes the session, and with durable remember-me and `isPersistent`, a
   * remember-me credential.
   *
   * The session records the scheme that signed the user in — `properties.issuingScheme`, or else the ticket's
   * `scheme` — and the subject that scheme knows the user by, `properties.loginSubject`, and keeps both when an
   * authenticated ticket is persisted again.
   *
   * @throws ErrAuthConfiguration when the ticket carries provider tokens and the scheme has no session store: they
   * are never written into the cookie.
   * @throws ErrAuthConfiguration with durable remember-me and `isPersistent`, when the principal was not built from the
   * current record of the user its `sub` names.
   */
  override async persist(ctx: IContext, ticket: AuthenticationTicket): Promise<void> {
    const tokens = ticket.properties?.tokens
    if (tokens !== undefined && this.options.sessionStore === undefined) {
      throw new ErrAuthConfiguration(
        errMessage(
          `Cannot persist a session in cookie scheme "${this.#name}": the ticket carries provider tokens and the scheme has no session store`,
        )
          .solutions(
            'Give the cookie scheme a store with "sessionStore(...)"',
            'Or turn "saveTokens" off on the strategy that signed the user in',
          )
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    const issuingScheme = ticket.properties?.issuingScheme ?? ticket.scheme
    const loginSubject = ticket.properties?.loginSubject
    // `isPersistent` is the only name for this flag: keeping a `rememberMe` alias that the type
    // rejects but the runtime honours would mean the compiler and the behaviour disagree.
    const rememberMe = ticket.properties?.isPersistent === true

    if (this.#durable()) {
      // Proven before anything is written, so a refused sign-in leaves no session, no series and no cookie behind.
      const remembered = rememberMe ? await this.#rememberedUser(ctx, ticket.principal) : undefined

      // Session cookie is always short (dies with the browser); the remember cookie is the persistence.
      await this.#writeSessionCookie(
        ctx,
        ticket.principal,
        this.options.maxAge!,
        false,
        issuingScheme,
        tokens,
        loginSubject,
      )

      // Whoever the browser remembered is replaced by this sign-in, once it stands: left in place, their credential
      // would sign them back in when this session ends. The cookie goes even when the request did not carry it, as a
      // callback from another site does not: a new credential, when asked for, takes its place.
      await this.#retireRemember(ctx)
      if (remembered) {
        await this.#issueRemember(ctx, remembered)
      } else {
        this.#clearRememberCookie(ctx)
      }
      return
    }

    // Stateless mode: rememberMe extends the session cookie itself into a persistent one.
    const ttl = rememberMe ? this.options.rememberMeMaxAge! : this.options.maxAge!
    await this.#writeSessionCookie(ctx, ticket.principal, ttl, rememberMe, issuingScheme, tokens, loginSubject)
  }

  /**
   * Signs the user out here: drops the stored session, if any, and clears the cookies.
   *
   * The cookies are cleared even when the session store throws, so the browser never keeps something that still
   * looks like a session; the store's error is rethrown after, since a sign-out that did not revoke must not report
   * success.
   */
  override async revoke(ctx: IContext): Promise<void> {
    let storeFailure: { error: unknown } | undefined
    try {
      const key = await this.#storedKey(ctx)
      if (key !== undefined) {
        await this.#sessions(ctx)!.remove(key)
      }
    } catch (e) {
      storeFailure = { error: e }
    }

    this.#clearSessionCookie(ctx)

    if (this.#durable()) {
      await this.#retireRemember(ctx)
      this.#clearRememberCookie(ctx)
    }

    if (storeFailure !== undefined) {
      throw storeFailure.error
    }
  }

  /**
   * Sends a browser navigation to `loginPath`, and answers 401 to anything else.
   *
   * The negotiation matters here for the same reason it does on the OAuth strategies: a `fetch` follows a
   * 302 itself and resolves with the login page's HTML and a 200, so the caller cannot tell it was not
   * signed in — it just gets a document where it expected JSON. Fetch Metadata is the answer to that
   * question.
   */
  override async challenge(ctx: IContext, properties?: AuthenticationProperties): Promise<void> {
    // Built ahead of the hook, which is handed it: a hook still sending the browser to sign in need not rebuild
    // the base path and the return URL.
    const location = this.options.loginPath === undefined ? undefined : this.#loginLocation(ctx, properties)

    if (this.options.onChallenge) {
      return callInside(ctx, () => this.options.onChallenge!(ctx, location))
    }

    if (location === undefined) {
      ctx.status(401)
      return
    }

    noStore(ctx)

    // `?? 'auto'` rather than `!`: the builder defaults it, but a directly-constructed handler leaves it
    // undefined and the two paths must not disagree about the default.
    if (shouldRedirectChallenge(this.options.challengeMode ?? 'auto', challengeHeaders(ctx))) {
      ctx.status(302).header('location', location)
      return
    }

    // Same reasoning as the OAuth strategies: `location` on a 401 is a hint a browser will not follow,
    // the body is what a cross-origin caller can actually read, and the header is exposed for the rest.
    ctx
      .status(401)
      .header('location', location)
      .header('access-control-expose-headers', 'location')
      .body({ error: 'authentication_required', loginURL: location })
  }

  /**
   * The login URL, carrying where to come back to.
   *
   * Without a return URL on the login path, signing in always lands on the application root and the page
   * the user was actually trying to reach is lost.
   *
   * The target is an explicit `redirectURI` when the caller supplied one, otherwise the URL the challenge
   * interrupted. Either way it is validated as a same-origin absolute path before being echoed back —
   * this value ends up in a `Location` after login, so an unchecked one is an open redirect, and the
   * caller-supplied case is not more trustworthy than the request-derived one.
   */
  #loginLocation(ctx: IContext, properties?: AuthenticationProperties): string {
    const loginPath = withBasePath(ctx, this.options.loginPath!)

    // Fails closed to the bare login path: an off-origin or unparseable target is dropped rather than
    // echoed, since this value becomes a `Location` after sign-in.
    const target = returnTargetOf(ctx, properties)
    if (!isSafeReturnPath(target)) {
      return loginPath
    }

    const separator = loginPath.includes('?') ? '&' : '?'
    return `${loginPath}${separator}${this.options.returnURLParameter!}=${encodeURIComponent(target)}`
  }

  /**
   * Sends an authenticated-but-not-permitted **navigation** to `accessDeniedPath`, and answers everything
   * else 403.
   *
   * Distinct from `challenge`: the caller proved who they are and it did not help, so pointing them back
   * at the login page invites a loop where signing in again changes nothing. Challenge and forbid are
   * therefore separate, with `accessDeniedPath` alongside `loginPath`.
   *
   * The redirect is decided the same way `challenge` decides its own, by `challengeMode` over
   * `isNavigation`. A page and an API served by one scheme need different answers to the same refusal: a
   * browser wants the access-denied page, while `fetch` wants the status — redirecting it would hand the
   * caller a 200 and the page's HTML in place of the 403 it has to act on.
   */
  override async forbid(ctx: IContext, _properties?: AuthenticationProperties): Promise<void> {
    const location =
      this.options.accessDeniedPath === undefined ? undefined : withBasePath(ctx, this.options.accessDeniedPath)

    if (this.options.onForbid) {
      return callInside(ctx, () => this.options.onForbid!(ctx, location))
    }

    if (
      location !== undefined &&
      shouldRedirectChallenge(this.options.challengeMode ?? 'auto', challengeHeaders(ctx))
    ) {
      ctx.status(302).header('location', location)
      return
    }

    ctx.status(403)
  }

  // --- session cookie -------------------------------------------------------

  // The application's own, called inside the request: this scheme reaches it after its own waits.
  #sessions(ctx: IContext): CookieAuthenticationOptions['sessionStore'] {
    const store = this.options.sessionStore
    return store === undefined ? undefined : insideOf(ctx, () => store)
  }

  /** Reads the session the cookie carries: sealed in it, or kept in the session store under the key it seals. */
  async #read(ctx: IContext, raw: string): Promise<SessionRead> {
    const store = this.options.sessionStore

    if (store === undefined) {
      try {
        const opened = await openSession<CookieSession>(raw, this.#secrets, this.#name)
        const { principal, session } = this.#restore(opened.claims)
        return { status: 'opened', opened: { principal, session, exp: opened.exp, renew: opened.renew } }
      } catch (e) {
        return { status: 'unreadable', error: e as Error }
      }
    }

    let ref: { key: string; exp: number; renew: boolean }
    try {
      ref = await openSessionRef(raw, this.#secrets, this.#name)
    } catch (e) {
      return { status: 'unreadable', error: e as Error }
    }

    // Every path out of here other than a live session refuses it, so a store that is down or answers nonsense is
    // never the reason someone is let in.
    const retrieved = await tryInside(ctx, () => store.retrieve(ref.key))
    if ('failure' in retrieved) {
      return { status: 'outage', error: new ErrAuthSessionStoreUnavailable(this.#name, retrieved.failure) }
    }

    const stored = retrieved.value
    if (stored === undefined) {
      return { status: 'missing', error: new Error('Cookie session was revoked or has expired') }
    }

    try {
      const { principal, session } = this.#restore(stored.session)
      return {
        status: 'opened',
        opened: { principal, session, exp: ref.exp, renew: ref.renew, key: ref.key, tokens: stored.tokens },
      }
    } catch (e) {
      return { status: 'missing', error: e as Error }
    }
  }

  /**
   * Rebuilds the principal a session holds, each identity with the type and role claim type it was signed in with.
   *
   * @throws TypeError for a malformed session, such as one sealed before its shape changed: the user signs in again.
   */
  #restore(session: unknown): { principal: Principal; session: CookieSession } {
    assertValidSession(session)

    const identities = session.identities.map(
      i =>
        new Identity(
          i.authenticationType,
          i.authenticated,
          i.claims.map(c => new Claim(c.type, c.value, c.issuer)),
          i.roleClaimType,
          i.securityStamp,
        ),
    )
    return { principal: new Principal(session.authenticated, identities), session }
  }

  /**
   * Writes the session of `principal`: sealed in the cookie, or kept in the session store with only its key in the
   * cookie. Each identity keeps its type and role claim type, so the principal comes back as it was signed in.
   */
  async #writeSessionCookie(
    ctx: IContext,
    principal: Principal,
    ttl: Duration,
    persistent: boolean,
    issuingScheme: string,
    tokens?: RemoteAuthenticationTokens,
    loginSubject?: string,
  ): Promise<void> {
    const identities = principal.identities.map(i => ({
      authenticationType: i.authenticationType,
      authenticated: i.authenticated,
      roleClaimType: i.roleClaimType,
      claims: i.claims.map(c => ({ type: c.type, value: c.value, issuer: c.issuer })),
      ...(i.securityStamp === undefined ? {} : { securityStamp: i.securityStamp }),
    }))
    const session: CookieSession = {
      authenticated: principal.authenticated,
      // A principal with no identity still comes back as one of this scheme, holding no claims.
      identities:
        identities.length > 0
          ? identities
          : [
              {
                authenticationType: this.#name,
                authenticated: true,
                roleClaimType: this.options.roleClaimType!,
                claims: [],
              },
            ],
      persistent,
      issuingScheme,
      ...(loginSubject === undefined ? {} : { loginSubject }),
    }

    // The token's `exp` and the cookie's `Max-Age` count whole seconds.
    const span = truncate(ttl, Second)
    const store = this.#sessions(ctx)

    if (store === undefined) {
      const exp = nowSeconds() + span / Second
      const sealed = await sealSession(session as unknown as Record<string, unknown>, this.#secrets, this.#name, exp)
      this.#setSessionCookie(ctx, sealed, persistent, span)
      return
    }

    // Coercing a missing `sub` to '' would store a session no `removeBySubject` could ever reach.
    const subject = principal.findFirst('sub')?.value
    if (typeof subject !== 'string' || subject.length === 0) {
      throw new ErrAuthConfiguration(
        errMessage(
          `Cannot persist a session in cookie scheme "${this.#name}": the principal has no "sub" claim, which the session store indexes by`,
        )
          .solutions(
            'Keep a "sub" claim in the principal you persist',
            'Or, signing in through an OAuth strategy, keep "sub" in its "claimMapper(...)" or return a principal with one from "onTicketReceived(...)"',
          )
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    const previous = await this.#storedKey(ctx)

    // A client that left would never receive the cookie, and the store would keep a session nobody holds.
    ctx.signal.throwIfAborted()

    // The scheme owns key generation: the key is the bearer credential for the whole session, so its entropy cannot
    // be left to the store implementation.
    const key = randomBytes(32).toString('base64url')
    await store.store(key, { session, subject, tokens }, span)
    // Counted from once the session is stored, where its lifetime in the store starts: a store slower than the lifetime
    // would otherwise hand out a dead cookie, and removing the previous session below must not stretch it past the
    // session it points to.
    const exp = nowSeconds() + span / Second

    // The client may have left while the session was being stored: it goes again, and the previous one stands.
    if (ctx.signal.aborted) {
      await store.remove(key).catch(() => undefined)
      ctx.signal.throwIfAborted()
    }

    // Signing in again while signed in would otherwise orphan the previous session for the rest of its lifetime,
    // leaving a revocable session nobody holds a cookie for. It goes only once its replacement is stored, so a sign-in
    // that fails leaves the browser's session working; and the replacement goes with it if it cannot be retired.
    if (previous !== undefined) {
      try {
        await store.remove(previous)
      } catch (e) {
        await store.remove(key).catch(() => undefined)
        throw e
      }
    }

    this.#setSessionCookie(ctx, await sealSessionRef(key, this.#secrets, this.#name, exp), persistent, span)
  }

  /**
   * Seals a session an older secret opened with the current one, or its reference with a session store. What was
   * sealed is sealed again, not a principal `validatePrincipal` swapped in, and it keeps its expiry.
   *
   * A session sealed before its persistence was recorded is left as it is: whether its cookie outlives the browser
   * cannot be told from its lifetime once `maxAge` may have changed. It opens with the older secret until it expires.
   */
  async #reseal(ctx: IContext, opened: OpenedSession): Promise<void> {
    const { session, exp, key } = opened
    const left = (exp - nowSeconds()) * Second

    if (session.persistent === undefined || left <= 0) {
      return
    }

    // The session's own fields only: what was opened also carries the token's claims, such as its expiry.
    const { authenticated, identities, persistent, issuingScheme, loginSubject } = session
    const sealed =
      key === undefined
        ? await sealSession(
            {
              authenticated,
              identities,
              persistent,
              issuingScheme,
              ...(loginSubject === undefined ? {} : { loginSubject }),
            },
            this.#secrets,
            this.#name,
            exp,
          )
        : await sealSessionRef(key, this.#secrets, this.#name, exp)
    this.#setSessionCookie(ctx, sealed, session.persistent, left)
  }

  /** `maxAge` is the `Max-Age` of a persistent cookie. */
  #setSessionCookie(ctx: IContext, value: string, persistent: boolean, maxAge: Duration): void {
    // Persistent cookie carries Max-Age; a session cookie omits it and dies with the browser. Either
    // way the sealed token's own `exp` is the hard cap, so a surviving cookie past expiry still fails.
    ctx.cookie(
      this.options.cookieName!,
      value,
      this.#cookieOpts(ctx, this.options.cookieName!, persistent ? maxAge : undefined),
    )
    noStore(ctx)
  }

  /** The key of the stored session the request's cookie refers to, with a session store; nothing to act on else. */
  async #storedKey(ctx: IContext): Promise<string | undefined> {
    const raw = ctx.req.cookie(this.options.cookieName!)
    if (this.options.sessionStore === undefined || !raw) {
      return undefined
    }

    try {
      return (await openSessionRef(raw, this.#secrets, this.#name)).key
    } catch {
      return undefined
    }
  }

  /** Drops a session that will not be accepted again: from the session store, and from the browser. */
  async #discard(ctx: IContext, key: string | undefined): Promise<void> {
    try {
      if (key !== undefined) {
        await this.#sessions(ctx)!.remove(key)
      }
    } finally {
      this.#clearSessionCookie(ctx)
    }
  }

  // --- durable remember-me --------------------------------------------------

  /**
   * The user a persistent sign-in remembers: the one `findById` returns for its `sub`, provided the principal was
   * built from that user's current record. Answers with the values it checked, not the provider's record, which may
   * change while the sign-in is still being written.
   */
  async #rememberedUser(ctx: IContext, principal: Principal): Promise<{ subject: string; securityStamp: string }> {
    // Coercing a missing `sub` to '' would mint a record no `findById` could ever resolve, and whose
    // `removeBySubject('')` would either revoke nothing or revoke every other subjectless record.
    const sub = principal.findFirst('sub')?.value
    if (typeof sub !== 'string' || sub.length === 0) {
      throw new ErrAuthConfiguration(
        errMessage(`Cannot remember a sign-in in cookie scheme "${this.#name}": the principal has no "sub" claim`)
          .solutions('Keep a "sub" claim in the principal you persist')
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    const user = await insideOf(ctx, () => this.#userProvider!.get()).findById(sub)
    if (!user || !hasCurrentStamp(principal, user)) {
      throw new ErrAuthConfiguration(
        errMessage(
          `Cannot remember a sign-in in cookie scheme "${this.#name}": the principal was not built from the current record of the user its "sub" names`,
        )
          .solutions(
            'Build the principal with "buildCredentialPrincipal(...)" from the user "UserProvider.findById(...)" returns',
            'Or turn "localUsers" on for the OAuth strategy that signs the user in',
            'Or sign the ticket in without "isPersistent"',
          )
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    return { subject: user.id, securityStamp: user.securityStamp }
  }

  async #issueRemember(ctx: IContext, remembered: { subject: string; securityStamp: string }): Promise<void> {
    const { record, token } = newSeriesToken(remembered.subject, this.#rememberPolicy())
    await insideOf(ctx, () => this.#rememberStore!.get()).create({ ...record, securityStamp: remembered.securityStamp })
    this.#setRememberCookie(ctx, token)
  }

  /**
   * Restores a session from the remember-me credential: reloads the user, and spends the token.
   *
   * A request that lost the rotation to a sibling presenting the same token — a browser sends a page's requests in
   * parallel, each with the cookie as it stood when the batch began — is let through inside the grace window
   * without a token of its own; the sibling's response carries the new one. Outside the window the same token was
   * spent twice, which is what a stolen copy looks like: the series is revoked and everyone signs in again.
   */
  async #refreshFromRemember(ctx: IContext): Promise<AuthenticateResult> {
    const presented = ctx.req.cookie(this.options.rememberMeCookieName!)
    if (!presented) {
      return AuthenticateResult.none()
    }

    const store = insideOf(ctx, () => this.#rememberStore!.get())
    const policy = this.#rememberPolicy()

    const reading = await readSeriesToken(store, presented, policy)
    if (reading.status === 'rejected') {
      return this.#rememberRefused(ctx, reading.reason)
    }

    // A series read back without a stamp proves nothing whoever its user is, and says so apart, since that is a store
    // not keeping the field: refused before any user is looked up.
    const stamp = reading.record.securityStamp
    if (typeof stamp !== 'string' || stamp.length === 0) {
      await store.remove(reading.record.series)
      return this.#rememberRefused(ctx, 'unstamped')
    }

    const user = await insideOf(ctx, () => this.#userProvider!.get()).findById(reading.record.subject)
    if (!user) {
      await store.remove(reading.record.series)
      return this.#rememberRefused(ctx, 'unknown')
    }

    // The series lives only as long as the stamp it was issued under: a new password or a disabled account ends it.
    if (stamp !== user.securityStamp) {
      await store.remove(reading.record.series)
      return this.#rememberRefused(ctx, 'revoked')
    }

    const [identity] = buildCredentialPrincipal(user, {
      scheme: this.#name,
      roleClaimType: this.#localRoleClaimType,
    }).identities
    const remembered = new Principal(true, identity.withClaims(new Claim(REMEMBERED_CLAIM, true, '')))

    // The same say the application has over a session cookie: a user it no longer accepts is not remembered back in.
    const principal = await this.#validate(ctx, remembered)
    if (!principal) {
      await store.remove(reading.record.series)
      return this.#rememberRefused(ctx, 'unknown')
    }

    if (reading.status === 'current') {
      const rotated = await rotateSeriesToken(store, presented, reading.record, policy)
      if (rotated.status === 'rejected') {
        return this.#rememberRefused(ctx, rotated.reason)
      }

      if (rotated.status === 'rotated') {
        this.#setRememberCookie(ctx, rotated.token)
      }
    }

    // A remembered session is the scheme's own: it holds no provider tokens, and this scheme signed it in.
    await this.#writeSessionCookie(ctx, principal, this.options.maxAge!, false, this.#name)

    return AuthenticateResult.success(new AuthenticationTicket(principal, this.#name, { issuingScheme: this.#name }))
  }

  async #rememberRefused(ctx: IContext, reason: string): Promise<AuthenticateResult> {
    this.#clearRememberCookie(ctx)

    const error = new Error(`Remember-me credential refused: ${reason}`)
    await callInside(ctx, () => this.options.onFail?.(ctx, error))

    return AuthenticateResult.fail(error)
  }

  #rememberPolicy(): SeriesTokenPolicy {
    return {
      // A series records epoch seconds.
      idleSeconds: Math.floor(this.options.rememberMeMaxAge! / Second),
      absoluteSeconds:
        this.options.rememberMeAbsoluteMaxAge === undefined
          ? undefined
          : Math.floor(this.options.rememberMeAbsoluteMaxAge / Second),
      graceSeconds: Math.floor(this.options.rememberMeRotationGrace! / Second),
    }
  }

  #setRememberCookie(ctx: IContext, token: string): void {
    ctx.cookie(
      this.options.rememberMeCookieName!,
      token,
      this.#cookieOpts(ctx, this.options.rememberMeCookieName!, truncate(this.options.rememberMeMaxAge!, Second)),
    )
    noStore(ctx)
  }

  // A cookie is cleared with the attributes it was set with. A browser refuses a `__Host-` or `__Secure-` cookie
  // that arrives without `Secure` — the clearing one included, so signing out would leave it in place.
  #clearSessionCookie(ctx: IContext): void {
    ctx.deleteCookie(this.options.cookieName!, this.#cookieOpts(ctx, this.options.cookieName!))
    noStore(ctx)
  }

  /** Drops the series of the remember-me credential the request carries, if it carries one. */
  async #retireRemember(ctx: IContext): Promise<void> {
    const raw = ctx.req.cookie(this.options.rememberMeCookieName!)
    const parsed = raw ? parseToken(raw) : null
    if (parsed) {
      await insideOf(ctx, () => this.#rememberStore!.get()).remove(parsed.series)
    }
  }

  #clearRememberCookie(ctx: IContext): void {
    ctx.deleteCookie(this.options.rememberMeCookieName!, this.#cookieOpts(ctx, this.options.rememberMeCookieName!))
    noStore(ctx)
  }

  // Every attribute is the scheme's own, one it leaves unset written as `undefined`: that clears whatever the
  // server's `parseOptions` default, so an application-wide domain or `signed` never reaches a session cookie.
  // `encode` stays the server's: every read decodes with the server's `decode`, and the two have to match.
  #cookieOpts(ctx: IContext, name: string, maxAge?: Duration): CookieSerializeOptions {
    return {
      httpOnly: true,
      secure: this.options.secure,
      sameSite: this.options.sameSite,
      path: this.#cookiePath(ctx, name),
      domain: this.options.domain,
      partitioned: this.options.partitioned,
      priority: this.options.priority,
      maxAge,
      expires: undefined,
      signed: false,
    }
  }

  /**
   * The configured `path`, or else the application's base path as this request came in — `/` for one that came
   * without it — so applications sharing an origin under different bases keep their sessions apart. A `__Host-`
   * cookie stays at `/`: a browser refuses one set anywhere else, and matches the prefix in any case.
   */
  #cookiePath(ctx: IContext, name: string): string {
    if (this.options.path !== undefined) {
      return this.options.path
    }

    return /^__host-/i.test(name) ? '/' : ctx.req.basePath || '/'
  }
}

/**
 * A path on this origin, as the application declared it, with the request's base path put back in front — the
 * browser is sent there. Anything else, such as a login page on another origin, is left as it was configured.
 */
function withBasePath(ctx: IContext, path: string): string {
  return isSafeReturnPath(path) ? ctx.req.basePath + path : path
}
