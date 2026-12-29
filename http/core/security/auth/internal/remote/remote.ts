import { randomBytes } from 'node:crypto'

import type { Provider } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { resolveAppURL } from '../../../../../base_path.js'
import type { IContext } from '../../../../../context.js'
import type { CookiePriority, CookieSerializeOptions } from '../../../../cookie/options.js'
import type { CookieSecret } from '../../../../cookie/signer.js'
import { type Claim, Identity, Principal } from '../../../identity.js'
import { buildCredentialPrincipal } from '../../credentials/credentials.js'
import type { CredentialUser, UserProvider } from '../../credentials/user_provider.js'
import { ErrAuthConfiguration, ErrAuthSessionStoreUnavailable } from '../../errors.js'
import { type AuthenticationHandler, BaseAuthenticationHandler, isSignInHandler } from '../../handler.js'
import type { AuthenticationService } from '../../service.js'
import {
  AuthenticateResult,
  type AuthenticationProperties,
  AuthenticationTicket,
  type RemoteAuthenticationTokens,
} from '../../ticket.js'
import { noStore } from '../no_store.js'
import {
  challengeHeaders,
  type ChallengeMode,
  isSafeReturnPath,
  returnTargetOf,
  shouldRedirectChallenge,
} from './config.js'
import { ErrOAuthCallback, ErrOAuthConfiguration } from './errors.js'
import { redactPii } from './pii.js'
import { generateCodeChallenge, generateCodeVerifier } from './pkce.js'
import { decodeState, encodeState, STATE_TTL_SECONDS } from './state_store.js'
import type { RemoteAuthenticationState } from './state_store.js'

/** The principal material a protocol produces from a token response. */
export interface RemoteAuthenticationIdentity {
  claims: Claim[]
  /** The provider's stable identifier for the user, never empty. */
  subject: string
  /** The token endpoint's answer, kept on the signed-in ticket only with `saveTokens`. */
  tokens: RemoteAuthenticationTokens
}

/**
 * How a strategy challenges an unauthenticated request. `auto` redirects a navigation and answers 401 to anything else,
 * `redirect` always redirects, and `status` always answers 401.
 */
export type RemoteChallengeMode = ChallengeMode

/** Sign-ins a browser may have under way at once for one strategy, past which starting one clears the rest. */
const MAX_OUTSTANDING_FLOWS = 8

/** What a `state` this handler mints is spelled in: base64url without padding. */
const STATE_CHARSET = /^[A-Za-z0-9_-]+$/

/** The options every OAuth-family strategy shares. */
export interface RemoteAuthenticationOptions {
  clientID: string
  clientSecret: string
  callbackURL: string
  defaultRedirectPath: string
  scopes: string[]

  /** Seals the state cookie: the first secret seals, and any of them opens. */
  sessionSecret: CookieSecret
  stateCookieName: string
  secureCookie: boolean
  cookieDomain?: string
  cookiePartitioned?: boolean
  cookiePriority?: CookiePriority

  roleClaimType: string
  httpTimeout: Duration
  showPii: boolean
  challengeMode: RemoteChallengeMode

  /**
   * The path of the route that starts a sign-in, on the origin of `callbackURL`, `<callback path>/login` unless set.
   */
  loginPath?: string

  /** The scheme the callback signs the user in to, the default authenticate scheme unless set. */
  signInScheme?: string
  /** Puts the provider's tokens on the signed-in ticket, for which a cookie sign-in scheme needs a session store. */
  saveTokens: boolean
  /**
   * Signs in the application's user linked to the provider's user, when there is one, instead of the provider's user.
   */
  localUsers: boolean
  /** Runs last on a successful callback, and may return a ticket to sign in instead. */
  onTicketReceived?: (
    ctx: IContext,
    ticket: AuthenticationTicket,
    tokens: RemoteAuthenticationTokens,
    user: CredentialUser | null | undefined,
  ) => Promise<AuthenticationTicket | void> | AuthenticationTicket | void
  /** Called when a callback fails, with the diagnostic error, and may answer the request. */
  onFail?: (ctx: IContext, error: Error) => Promise<void> | void
  onChallenge?: (ctx: IContext, authorizationURL: string) => Promise<void> | void
  onForbid?: (ctx: IContext) => Promise<void> | void
  /** Adjusts the query of the authorization URL before the redirect, except the parameters that secure the sign-in. */
  onRedirectToProvider?: (ctx: IContext, url: URL) => Promise<void> | void
}

/**
 * What the OpenID Connect and plain OAuth 2.0 strategies share: the state, PKCE, and signing the user in to the sign-in
 * scheme, which keeps the session.
 */
export abstract class RemoteAuthenticationHandler<
  O extends RemoteAuthenticationOptions,
> extends BaseAuthenticationHandler<O> {
  protected readonly name: string
  readonly #callbackPath: string
  readonly #loginPath: string
  #signIn: { service: AuthenticationService; scheme: string; target: Provider<AuthenticationHandler> } | undefined
  #signInChecked = false
  #users: Provider<UserProvider> | undefined
  #localRoleClaimType = 'roles'

  constructor(name: string, options: O) {
    super(options)
    this.name = name
    this.#callbackPath = new URL(options.callbackURL).pathname
    this.#loginPath =
      options.loginPath === undefined
        ? `${this.#callbackPath.replace(/\/$/, '')}/login`
        : rootedLoginPath(options.loginPath)

    if (!isSafeReturnPath(this.#loginPath) || this.#loginPath === this.#callbackPath) {
      throw new ErrOAuthConfiguration(
        errMessage(
          `Cannot configure "${name}": loginPath "${this.#loginPath}" must be a path on this origin other than the callback's`,
        )
          .reference('@caffeinejs/http', ErrOAuthConfiguration)
          .build(),
      )
    }
  }

  /** The strategy name this handler was registered under. */
  get schemeName(): string {
    return this.name
  }

  get callbackPath(): string {
    return this.#callbackPath
  }

  /** The path of the route that starts a sign-in. */
  get loginPath(): string {
    return this.#loginPath
  }

  get stateCookieName(): string {
    return this.options.stateCookieName
  }

  // ---------------------------------------------------------------- protocol seams

  /** The provider identity bound into state and re-checked on callback. */
  protected abstract resolveIssuer(): Promise<string>

  /** The authorization endpoint to redirect to. */
  protected abstract resolveAuthorizationEndpoint(): Promise<string>

  /** Parameters beyond the ones every provider needs. */
  protected abstract authorizationParams(args: {
    state: string
    nonce: string
    codeChallenge: string
  }): Promise<Record<string, string>> | Record<string, string>

  /** Exchanges the code, then turns the response into claims. */
  protected abstract exchangeAndBuildIdentity(
    ctx: IContext,
    code: string,
    stored: RemoteAuthenticationState,
  ): Promise<RemoteAuthenticationIdentity>

  /** Whether this strategy sends PKCE, and with which method. */
  protected abstract resolvePKCEMethod(): Promise<'S256' | 'plain' | 'none'>

  /** Wraps a callback failure in the protocol's error type. */
  protected callbackError(message: string): Error {
    return new ErrOAuthCallback(errMessage(message).reference('@caffeinejs/http', ErrOAuthCallback).build())
  }

  /** A callback failure, naming the strategy that raised it. */
  protected callbackFailure(detail: string): Error {
    return this.callbackError(`Cannot process callback for "${this.name}": ${detail}`)
  }

  // ---------------------------------------------------------------- the sign-in scheme

  /** Gives the strategy the scheme its callback signs users in to, and the service that reaches it. */
  setSignIn(service: AuthenticationService, scheme: string, target: Provider<AuthenticationHandler>): void {
    this.#signIn = { service, scheme, target }
    this.#signInChecked = false
  }

  /** Gives the strategy the provider it finds linked users with, and the claim type their roles are read with. */
  setUserProvider(users: Provider<UserProvider>, roleClaimType = 'roles'): void {
    this.#users = users
    this.#localRoleClaimType = roleClaimType
  }

  /**
   * The wired sign-in scheme, and the service it is reached through.
   *
   * @throws ErrAuthConfiguration when the strategy was not registered through `Authentication(...)`, or its sign-in
   * scheme keeps no session.
   */
  protected signIn(): { service: AuthenticationService; scheme: string } {
    const signIn = this.#signIn
    if (signIn === undefined) {
      throw new ErrAuthConfiguration(
        errMessage(`Cannot use OAuth strategy "${this.name}": no sign-in scheme is wired`)
          .solutions('Register the strategy with "Authentication(...)"')
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    // A scheme registered by container key is resolved only now, so its contract is checked here, once.
    if (!this.#signInChecked) {
      if (!isSignInHandler(signIn.target.get())) {
        throw new ErrAuthConfiguration(
          errMessage(`Cannot use OAuth strategy "${this.name}": its sign-in scheme "${signIn.scheme}" keeps no session`)
            .solutions(
              'Name a cookie scheme with "signInScheme(...)" on the strategy',
              'Or register one with "addCookie(...)" and make it the default with "default(...)"',
            )
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }
      this.#signInChecked = true
    }

    return { service: signIn.service, scheme: signIn.scheme }
  }

  /**
   * What the sign-in scheme decided for this request, and whether the session it holds is one this strategy signed
   * in.
   */
  protected async issuedHere(ctx: IContext): Promise<{ result: AuthenticateResult; ours: boolean }> {
    const { service, scheme } = this.signIn()
    const result = await service.authenticate(ctx, scheme)

    return { result, ours: result.succeeded && result.ticket!.properties?.issuingScheme === this.name }
  }

  // ---------------------------------------------------------------- shared behaviour

  /** Authenticates through the sign-in scheme, accepting only a session this strategy signed in. */
  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    const { result, ours } = await this.issuedHere(ctx)
    if (!result.succeeded) {
      return result
    }

    return ours ? result : AuthenticateResult.none()
  }

  /**
   * Redirects to the provider, or answers `401` with the URL that starts a sign-in when `challengeMode` rules a
   * redirect out.
   */
  override async challenge(ctx: IContext, properties?: AuthenticationProperties): Promise<void> {
    // An explicit destination from the caller wins over the URL the challenge interrupted — that is what
    // `properties.redirectURI` is for, and the interrupted URL is only ever a guess at intent. Both are
    // re-validated by `isSafeReturnPath` on the callback before anything is redirected to. Either is kept as the
    // browser will request it, base path included, since the browser is sent back there.
    const returnTo = returnTargetOf(ctx, properties)

    noStore(ctx)

    if (!this.#redirects(ctx)) {
      const loginURL = this.#loginURL(returnTo)

      if (this.options.onChallenge) {
        return this.options.onChallenge(ctx, loginURL)
      }

      // No `WWW-Authenticate`: the credential is a cookie, not an HTTP authentication scheme, so there is no
      // registered token to name and inventing one would mislead a client that parses it. `location` on a 401
      // is a hint — browsers follow it only on a 3xx — which is exactly the intent.
      //
      // The URL also goes in the body, and the header is exposed to cross-origin readers: `Location` is not
      // CORS-safelisted, so a page served from another origin than its API could not read it otherwise.
      ctx
        .status(401)
        .header('location', loginURL)
        .header('access-control-expose-headers', 'location')
        .body({ error: 'authentication_required', loginURL })
      return
    }

    const authorizationURL = await this.#startFlow(ctx, returnTo)

    // The hook runs only after state, PKCE and the state cookie are in place, so overriding
    // the response can never bypass the flow's security machinery.
    if (this.options.onChallenge) {
      return this.options.onChallenge(ctx, authorizationURL)
    }

    ctx.redirect(authorizationURL, 302)
  }

  /**
   * Starts a sign-in that returns to the `returnTo` of the query string, or to `defaultRedirectPath` when that is
   * missing or would leave this origin.
   */
  async startSignIn(ctx: IContext): Promise<void> {
    // Checked for a string, not for `undefined`: a parameter given twice arrives as an array.
    const requested = ctx.req.query('returnTo')
    const target = typeof requested === 'string' ? resolveAppURL(requested, ctx.req.basePath) : undefined
    const returnTo =
      target !== undefined && isSafeReturnPath(target) ? target : ctx.req.basePath + this.options.defaultRedirectPath

    noStore(ctx)
    ctx.redirect(await this.#startFlow(ctx, returnTo), 302)
  }

  /** Where a script is told to send the browser: this origin's {@link loginPath}, absolute so another origin can use it. */
  #loginURL(returnTo: string): string {
    const url = new URL(this.#loginPath, this.options.callbackURL)
    if (isSafeReturnPath(returnTo)) {
      url.searchParams.set('returnTo', returnTo)
    }

    return url.toString()
  }

  /** Mints the state of a new authorization round trip, sets the cookie that carries it, and builds the URL it rides in. */
  async #startFlow(ctx: IContext, returnTo: string): Promise<string> {
    const [issuer, endpoint, pkceMethod] = await Promise.all([
      this.resolveIssuer(),
      this.resolveAuthorizationEndpoint(),
      this.resolvePKCEMethod(),
    ])

    const state = randomBytes(16).toString('base64url')
    const nonce = randomBytes(16).toString('base64url')
    const codeVerifier = generateCodeVerifier()
    const codeChallenge = pkceMethod === 'S256' ? generateCodeChallenge(codeVerifier) : codeVerifier

    // Every tab that navigates here starts a flow of its own, so that two tabs can both sign in, and their cookies
    // add up. A cookie too many gets every request to the origin refused for its headers, the sign-in page
    // included. Past a handful the old ones are flows nobody is going to finish.
    const outstanding = this.#stateCookieNames(ctx)
    if (outstanding.length >= MAX_OUTSTANDING_FLOWS) {
      for (const name of outstanding) {
        ctx.deleteCookie(name, this.cookieOpts())
      }
    }

    const sealed = await encodeState(
      {
        state,
        nonce,
        codeVerifier,
        pkceMethod: pkceMethod === 'none' ? 'S256' : pkceMethod,
        returnTo,
        scheme: this.name,
        issuer,
      },
      this.options.sessionSecret,
      this.name,
    )
    ctx.cookie(this.#stateCookieNameFor(state), sealed, this.cookieOpts(STATE_TTL_SECONDS * Second))

    const authURL = new URL(endpoint)
    authURL.searchParams.set('client_id', this.options.clientID)
    authURL.searchParams.set('redirect_uri', this.options.callbackURL)
    authURL.searchParams.set('response_type', 'code')
    authURL.searchParams.set('scope', this.options.scopes.join(' '))
    authURL.searchParams.set('state', state)
    if (pkceMethod !== 'none') {
      authURL.searchParams.set('code_challenge', codeChallenge)
      authURL.searchParams.set('code_challenge_method', pkceMethod)
    }
    const guarded = new Set(this.guardedAuthorizationParams())
    for (const [key, value] of Object.entries(await this.authorizationParams({ state, nonce, codeChallenge }))) {
      // A guarded parameter the base has already set is not the subclass's to replace, and by
      // extension not a caller's either — provider-specific extras reach here as ordinary
      // entries, and one named `redirect_uri` would otherwise send the code somewhere else.
      // Guarded parameters the base does not set, such as the OIDC nonce, still pass through.
      if (guarded.has(key) && authURL.searchParams.has(key)) {
        continue
      }
      authURL.searchParams.set(key, value)
    }

    await this.#applyRedirectHook(ctx, authURL)

    return authURL.toString()
  }

  /**
   * The names of this strategy's state cookies on the request, without a planted one whose name this handler could not
   * have minted.
   */
  #stateCookieNames(ctx: IContext): string[] {
    const prefix = `${this.options.stateCookieName}.`

    return Object.keys(ctx.req.cookie()).filter(
      name => name.startsWith(prefix) && STATE_CHARSET.test(name.slice(prefix.length)),
    )
  }

  /** The name of one sign-in's state cookie, which carries its `state` so that two tabs each keep their own. */
  #stateCookieNameFor(state: string): string {
    return `${this.options.stateCookieName}.${state}`
  }

  /** Whether this request should be redirected into the provider rather than answered 401. */
  #redirects(ctx: IContext): boolean {
    return shouldRedirectChallenge(this.options.challengeMode, challengeHeaders(ctx))
  }

  /** The parameters the redirect hook may read but not change, since altering one would weaken the sign-in. */
  protected guardedAuthorizationParams(): string[] {
    return ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method']
  }

  /**
   * Runs the redirect hook on a copy of the URL, and adopts only its changes to query parameters that are not guarded.
   */
  async #applyRedirectHook(ctx: IContext, url: URL): Promise<void> {
    if (!this.options.onRedirectToProvider) {
      return
    }

    const draft = new URL(url.toString())
    await this.options.onRedirectToProvider(ctx, draft)

    const guarded = new Set(this.guardedAuthorizationParams())
    const merged = new URLSearchParams()

    // The hook's take on the non-guarded parameters — prompt, login_hint, anything it added.
    for (const [key, value] of draft.searchParams) {
      if (!guarded.has(key)) {
        merged.set(key, value)
      }
    }

    // The guarded parameters, always this handler's own values, never the hook's. A guarded
    // parameter the handler never set stays unset — the hook cannot introduce one either,
    // since the callback would then check against something the state cookie does not know.
    for (const key of guarded) {
      const ours = url.searchParams.get(key)
      if (ours !== null) {
        merged.set(key, ours)
      }
    }

    url.search = merged.toString()
  }

  override async forbid(ctx: IContext, _properties?: AuthenticationProperties): Promise<void> {
    if (this.options.onForbid) {
      return this.options.onForbid(ctx)
    }

    ctx.status(403)
  }

  /**
   * Ends the session through the sign-in scheme when this strategy signed it in, and leaves any other alone.
   *
   * @throws ErrAuthSessionStoreUnavailable when the sign-in scheme's session store cannot be read: nothing is ended.
   */
  override async revoke(ctx: IContext, properties?: AuthenticationProperties): Promise<void> {
    const { result, ours } = await this.issuedHere(ctx)
    if (result.error instanceof ErrAuthSessionStoreUnavailable) {
      throw result.error
    }
    if (ours) {
      const { service, scheme } = this.signIn()
      await service.revoke(ctx, scheme, properties)
    }
  }

  async processCallback(ctx: IContext): Promise<void> {
    try {
      await this.#processCallback(ctx)
    } catch (e) {
      await this.options.onFail?.(ctx, e as Error)
      throw e
    }
  }

  async #processCallback(ctx: IContext): Promise<void> {
    const code = ctx.req.query('code')
    const stateParam = ctx.req.query('state')

    // The cookie is named after the flow's own state, so the parameter is what says which of possibly
    // several concurrent flows this callback belongs to. Validated as base64url first: it is
    // attacker-controlled and composes a cookie name, and nothing outside the set this handler mints can
    // identify a real flow anyway.
    const stateCookieName =
      stateParam !== undefined && STATE_CHARSET.test(stateParam) ? this.#stateCookieNameFor(stateParam) : undefined

    // Cleared on every path out of here, the provider's own refusal included: a flow that came back is over,
    // whichever way it went, and its cookie would otherwise stay good for the rest of its ten minutes. Queued before
    // anything can answer: a successful callback answers with its redirect, a failed one may answer in `onFail`, and
    // a cookie queued after the answer never goes out.
    if (stateCookieName !== undefined) {
      ctx.deleteCookie(stateCookieName, this.cookieOpts())
    }

    // RFC 6749 §4.1.2.1: a denied or failed authorization comes back as an error redirect,
    // not an absent code. Report what the provider actually said.
    const error = ctx.req.query('error')
    if (error) {
      // error_description is provider-authored free text of unconstrained content — it can
      // name the user or the reason they were denied — so it is treated as PII.
      const description = ctx.req.query('error_description')
      const detail =
        description === undefined ? '' : `: ${redactPii('error_description', description, this.options.showPii)}`
      throw this.callbackFailure(`provider returned "${errorCode(error)}"${detail}`)
    }

    if (stateParam === undefined || stateCookieName === undefined) {
      throw this.callbackFailure('missing or malformed state parameter')
    }

    if (!code) {
      throw this.callbackFailure('missing code parameter')
    }

    const stateCookie = ctx.req.cookie(stateCookieName)
    if (!stateCookie) {
      // The one host a browser sends it to is the callback URL's, so a sign-in that started on another —
      // 127.0.0.1 for a callback on localhost — comes back without it, as does one older than the state's
      // lifetime. Which host that was is not knowable here; naming the one it had to be is what makes the
      // failure actionable rather than read as a cookie bug.
      throw this.callbackFailure(
        `missing state cookie: the sign-in must start on the callback URL host "${new URL(this.options.callbackURL).host}"` +
          ` and come back within ${STATE_TTL_SECONDS / 60} minutes`,
      )
    }

    let stored: RemoteAuthenticationState
    try {
      stored = await decodeState(stateCookie, this.options.sessionSecret, this.name)
    } catch {
      throw this.callbackFailure('invalid or expired state cookie')
    }

    if (stateParam !== stored.state) {
      throw this.callbackFailure('state mismatch')
    }

    // The state is sealed under this strategy's key, so a mismatch here means the payload was
    // minted for a different handler. Checked in the payload as well as the key so the binding
    // survives any future change to key derivation.
    if (stored.scheme !== this.name) {
      throw this.callbackFailure('state was issued for another strategy')
    }

    await this.#completeCallback(ctx, code, stored)
  }

  async #completeCallback(ctx: IContext, code: string, stored: RemoteAuthenticationState): Promise<void> {
    // The provider the state was minted against must still be the one we would use now. A
    // mismatch means the strategy was reconfigured — or two configurations are running — between
    // the challenge and this callback, and the authorization code must not be exchanged against
    // a provider the user did not authenticate with. OIDC binds this to the discovery issuer,
    // OAuth2 to the authorization endpoint origin; the check lives here so both get it and a
    // future protocol inherits it rather than re-deriving it.
    const issuer = await this.resolveIssuer()
    if (stored.issuer !== issuer) {
      throw this.callbackFailure('state was issued against a different issuer')
    }

    const identity = await this.exchangeAndBuildIdentity(ctx, code, stored)

    // Mirrors the OIDC `sub` requirement: a provider that names no stable identifier gives nothing to recognise the
    // same user by on the next sign-in.
    if (!identity.subject) {
      throw this.callbackFailure('the provider returned no stable user identifier')
    }

    await this.#signInTicket(ctx, identity)

    const fallback = ctx.req.basePath + this.options.defaultRedirectPath
    const returnTo =
      stored.returnTo && stored.returnTo !== this.#callbackPath && isSafeReturnPath(stored.returnTo)
        ? stored.returnTo
        : fallback

    ctx.redirect(returnTo, 302)
  }

  /**
   * Signs the callback's ticket in to the sign-in scheme, recording this strategy and the provider's subject on the
   * session.
   */
  async #signInTicket(ctx: IContext, identity: RemoteAuthenticationIdentity): Promise<void> {
    const { service, scheme } = this.signIn()
    const user = this.options.localUsers ? await this.#linkedUser(identity.subject) : undefined
    // A linked user signs in as the application's own, with nothing the provider said about them.
    const principal = user
      ? buildCredentialPrincipal(user, { scheme: this.name, roleClaimType: this.#localRoleClaimType })
      : new Principal(true, new Identity(this.name, true, identity.claims, this.options.roleClaimType))
    const ticket = new AuthenticationTicket(principal, this.name)

    const returned = await this.options.onTicketReceived?.(ctx, ticket, identity.tokens, user)
    const chosen: unknown = returned === undefined ? ticket : returned
    if (!(chosen instanceof AuthenticationTicket)) {
      throw this.callbackFailure('onTicketReceived returned something other than an AuthenticationTicket')
    }

    // A client that left would never receive the cookie, and a session store would keep a session nobody holds.
    ctx.signal.throwIfAborted()

    await service.persist(
      ctx,
      scheme,
      new AuthenticationTicket(chosen.principal, chosen.scheme, {
        ...chosen.properties,
        issuingScheme: this.name,
        loginSubject: identity.subject,
        tokens: this.options.saveTokens ? identity.tokens : undefined,
      }),
    )
    noStore(ctx)
  }

  /**
   * The application user linked to the provider's user, or `null` when none is.
   *
   * @throws ErrAuthConfiguration when `localUsers` is on but no `UserProvider` was given to the strategy.
   */
  async #linkedUser(subject: string): Promise<CredentialUser | null> {
    if (this.#users === undefined) {
      throw new ErrAuthConfiguration(
        errMessage(
          `Cannot sign in through OAuth strategy "${this.name}": "localUsers" is on but no UserProvider was given to it`,
        )
          .solutions('Register the strategy through Authentication(...), which gives it the bound UserProvider')
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    return this.#users.get().findByLogin(this.name, subject)
  }

  // Every attribute is the strategy's own, one it leaves unset written as `undefined`: that clears whatever the
  // server's `parseOptions` default, so an application-wide domain or `signed` never reaches these cookies. `encode`
  // stays the server's: every read decodes with the server's `decode`, and the two have to match.
  protected cookieOpts(maxAge?: Duration): CookieSerializeOptions {
    return {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: this.options.secureCookie,
      domain: this.options.cookieDomain,
      partitioned: this.options.cookiePartitioned,
      priority: this.options.cookiePriority,
      maxAge,
      expires: undefined,
      signed: false,
    }
  }
}

/** The `error` of an authorization response, made safe to log, since anyone can craft the URL it arrives on. */
function errorCode(error: string): string {
  return /^[\x20-\x21\x23-\x5B\x5D-\x7E]{1,64}$/.test(error) ? error : '(malformed error code)'
}

// A declared path gets a missing leading "/". An absolute URL is left as written, for the check that follows to refuse
// it as a path on another origin; rooted, it would turn into a path of this origin no browser is sent to.
function rootedLoginPath(path: string): string {
  return path.startsWith('/') || URL.canParse(path) ? path : `/${path}`
}
