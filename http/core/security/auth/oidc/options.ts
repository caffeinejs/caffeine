import { type Duration, Hour, Minute } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import type { JWTVerifyGetKey } from 'jose'

import type { IContext } from '../../../../context.js'
import type { CookiePriority } from '../../../cookie/options.js'
import type { CookieSecret } from '../../../cookie/signer.js'
import type { Claim } from '../../identity.js'
import type { CredentialUser } from '../credentials/user_provider.js'
import type { TokenEndpointAuthMethod } from '../internal/remote/client_auth.js'
import {
  assertSecureEndpoint,
  cookieName,
  defaultSecureCookie,
  isSafeReturnPath,
  remoteCookieViolation,
  resolveHTTPTimeout,
  sessionSecretViolation,
} from '../internal/remote/config.js'
import type { RemoteChallengeMode } from '../internal/remote/remote.js'
import type { AuthenticationTicket, RemoteAuthenticationTokens } from '../ticket.js'
import { ErrOIDCConfiguration } from './errors.js'

/** A provider issues no id_token without this scope. */
const REQUIRED_SCOPE = 'openid'

/** The smallest set: an application asks for personal data with `scopes(...)`. */
const DEFAULT_SCOPES = [REQUIRED_SCOPE]

type PartialBy<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>

/** Raw tokens from the token endpoint, handed to `onTokenValidated`. */
export interface OIDCTokens {
  idToken: string
  accessToken?: string
  refreshToken?: string
  tokenType?: string
  /** How long the access token lasts. */
  expiresIn?: Duration
  scope?: string
}

/** The fields `resolveOIDCOptions()` fills in when they are left out. */
type DefaultedKey =
  | 'defaultRedirectPath'
  | 'scopes'
  | 'stateCookieName'
  | 'secureCookie'
  | 'roleClaimType'
  | 'allowPlainPKCE'
  | 'clockTolerance'
  | 'httpTimeout'
  | 'discoveryCacheTTL'
  | 'tokenEndpointAuthMethod'
  | 'showPii'
  | 'challengeMode'
  | 'getClaimsFromUserInfoEndpoint'
  | 'saveTokens'
  | 'localUsers'

/** The options of an OpenID Connect strategy, with every default filled in. */
export interface ResolvedOIDCAuthenticationOptions {
  clientID: string
  clientSecret: string

  discoveryURL?: string
  authorizationEndpoint?: string
  tokenEndpoint?: string
  jwksURI?: string
  issuer?: string

  callbackURL: string
  defaultRedirectPath: string
  scopes: string[]

  /** Seals the state cookie; with an array, the first seals and any of them opens. */
  sessionSecret: CookieSecret
  stateCookieName: string
  secureCookie: boolean
  cookieDomain?: string
  /** Keeps the cookies apart per top-level site (CHIPS); requires {@link secureCookie}. */
  cookiePartitioned?: boolean
  cookiePriority?: CookiePriority

  roleClaimType: string
  /**
   * Accepts a provider that offers only the `plain` PKCE method, off by default: `plain` does not protect an
   * intercepted code.
   */
  allowPlainPKCE: boolean
  /** Leeway for clock drift when the times in an id_token are checked, one minute by default. */
  clockTolerance: Duration
  /** Limit on each request to the provider, 5 seconds by default. */
  httpTimeout: Duration
  /**
   * How long a discovery document is used before it is fetched again, one hour by default; `0` fetches it on every use.
   */
  discoveryCacheTTL: Duration
  /** How the client authenticates to the token endpoint; `auto`, the default, picks a method the provider supports. */
  tokenEndpointAuthMethod: TokenEndpointAuthMethod | 'auto'
  /** Puts personal data in logged error messages, off by default; never turn it on in production. */
  showPii: boolean
  challengeMode: RemoteChallengeMode
  /** The path that starts a sign-in, base path included; `<callback path>/login` by default. */
  loginPath?: string

  /** `remove` drops claim types after mapping, those of a `claimMapper` included. */
  claimActions?: { remove?: string[] }

  /** Adds claims from the UserInfo endpoint, off by default; the claims of the id_token win on a conflict. */
  getClaimsFromUserInfoEndpoint: boolean

  /** The UserInfo endpoint, in place of the one discovery advertises. */
  userInfoEndpoint?: string

  /**
   * Keeps the provider's tokens on the signed-in ticket, as `properties.tokens`; a cookie sign-in scheme then needs a
   * session store.
   */
  saveTokens: boolean
  /**
   * Signs in the application's user that `UserProvider.findByLogin` links to the provider's user; one without a link
   * signs in as the provider's user.
   */
  localUsers: boolean

  /** Where the provider sends the user after sign-out; it must be registered with the provider. */
  postLogoutRedirectURI?: string

  /** The provider's logout endpoint, in place of the one discovery advertises. */
  endSessionEndpoint?: string

  /** What the provider asks of the user: `login` makes them sign in again, and `none` shows no screen. */
  prompt?: 'none' | 'login' | 'consent' | 'select_account'

  /** The account to suggest at the provider, such as an email typed on an earlier screen. */
  loginHint?: string

  /** Requested authentication context class references, most preferred first. */
  acrValues?: string[]

  /**
   * How long ago the user may have signed in at the provider; an older sign-in, or an id_token that does not tell, is
   * refused.
   */
  maxAge?: Duration

  /** Extra parameters of the authorization URL, such as `ui_locales`. */
  extraAuthorizationParams?: Record<string, string>

  /** Adjusts the query of the authorization URL before the redirect, such as its `prompt`. */
  onRedirectToProvider?: (ctx: IContext, url: URL) => Promise<void> | void

  /** The scheme the callback signs the user in to, the default authenticate scheme unless set. */
  signInScheme?: string

  /**
   * Runs before the user is signed in, and may return another ticket to sign in; `user` is the linked application user,
   * `null` when there is none and `undefined` with `localUsers` off.
   */
  onTicketReceived?: (
    ctx: IContext,
    ticket: AuthenticationTicket,
    tokens: RemoteAuthenticationTokens,
    user: CredentialUser | null | undefined,
  ) => Promise<AuthenticationTicket | void> | AuthenticationTicket | void

  /** Runs once the id_token is validated, with the provider's tokens for an application that stores them itself. */
  onTokenValidated?: (
    ctx: IContext,
    idTokenPayload: Record<string, unknown>,
    tokens: OIDCTokens,
  ) => Promise<void> | void
  /**
   * Called with the diagnostic error when a callback fails; it may answer the request, which otherwise gets a generic
   * error.
   */
  onFail?: (ctx: IContext, error: Error) => Promise<void> | void
  /**
   * Answers a challenge instead of the default: `redirectTo` is the provider's URL when the challenge would redirect,
   * and this origin's sign-in URL when it would answer 401.
   */
  onChallenge?: (ctx: IContext, redirectTo: string) => Promise<void> | void
  onForbid?: (ctx: IContext) => Promise<void> | void
  claimMapper?: (idTokenPayload: Record<string, unknown>) => Claim[]

  jwksResolver?: (jwksURI: string) => JWTVerifyGetKey
}

/** The options of an OpenID Connect strategy. */
export type OIDCAuthenticationOptions = PartialBy<ResolvedOIDCAuthenticationOptions, DefaultedKey>

function withRequiredScope(scopes: string[]): string[] {
  return scopes.includes(REQUIRED_SCOPE) ? [...scopes] : [REQUIRED_SCOPE, ...scopes]
}

export function resolveOIDCOptions(
  input: OIDCAuthenticationOptions,
  scheme: string,
): ResolvedOIDCAuthenticationOptions {
  const { clientID, clientSecret, sessionSecret, callbackURL } = input

  if (!clientID) {
    throw new ErrOIDCConfiguration(
      errMessage('Cannot configure OIDC: clientID is required')
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }
  if (!clientSecret) {
    throw new ErrOIDCConfiguration(
      errMessage('Cannot configure OIDC: clientSecret is required')
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }
  if (!sessionSecret) {
    throw new ErrOIDCConfiguration(
      errMessage('Cannot configure OIDC: sessionSecret is required')
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }
  const secretViolation = sessionSecretViolation(sessionSecret)
  if (secretViolation !== undefined) {
    throw new ErrOIDCConfiguration(
      errMessage(`Cannot configure OIDC: ${secretViolation}`)
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  const httpTimeout = resolveHTTPTimeout(input.httpTimeout, 'OIDC', ErrOIDCConfiguration)

  if (!callbackURL) {
    throw new ErrOIDCConfiguration(
      errMessage('Cannot configure OIDC: callbackURL is required')
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  let callback: URL
  try {
    callback = new URL(callbackURL)
  } catch {
    throw new ErrOIDCConfiguration(
      errMessage(`Cannot configure OIDC: callbackURL "${callbackURL}" is not a valid URL`)
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  const hasDiscovery = Boolean(input.discoveryURL)
  const hasManual = Boolean(input.authorizationEndpoint && input.tokenEndpoint && input.jwksURI && input.issuer)

  if (!hasDiscovery && !hasManual) {
    throw new ErrOIDCConfiguration(
      errMessage(
        'Cannot configure OIDC: provide discoveryURL or all of authorizationEndpoint, tokenEndpoint, jwksURI, and issuer',
      )
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  // Without a pinned issuer the discovery document defines the issuer that every id_token is
  // then validated against, so a compromised or swapped document validates its own tokens.
  if (hasDiscovery && !input.issuer) {
    throw new ErrOIDCConfiguration(
      errMessage('Cannot configure OIDC: issuer is required when discoveryURL is set')
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  // Every configured protocol endpoint must be TLS-protected. Endpoints that arrive later
  // from the discovery document are checked again when that document is resolved.
  const endpoints: Array<[string, string | undefined]> = [
    // The callback receives the authorization code — over plain http it is interceptable.
    ['callbackURL', callbackURL],
    ['discoveryURL', input.discoveryURL],
    ['authorizationEndpoint', input.authorizationEndpoint],
    ['tokenEndpoint', input.tokenEndpoint],
    ['jwksURI', input.jwksURI],
    ['issuer', input.issuer],
    // The UserInfo request carries the access token in an Authorization header.
    ['userInfoEndpoint', input.userInfoEndpoint],
    // The logout request carries the id_token as `id_token_hint`.
    ['endSessionEndpoint', input.endSessionEndpoint],
    ['postLogoutRedirectURI', input.postLogoutRedirectURI],
  ]
  for (const [label, value] of endpoints) {
    if (value) {
      assertSecureEndpoint(label, value)
    }
  }

  const defaultRedirectPath = input.defaultRedirectPath ?? '/'
  if (!isSafeReturnPath(defaultRedirectPath)) {
    throw new ErrOIDCConfiguration(
      errMessage(
        `Cannot configure OIDC: defaultRedirectPath "${defaultRedirectPath}" must be a same-site absolute path`,
      )
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  const secureCookie = input.secureCookie ?? defaultSecureCookie(callback.href)
  // __Host- binds the cookie to the exact origin with Path=/ and no Domain, which the handler already satisfies
  // unless a domain is configured. The prefix is only legal on a Secure cookie.
  const stateCookieName = input.stateCookieName ?? cookieName('state', scheme, secureCookie, 'oidc', input.cookieDomain)

  const cookieViolation = remoteCookieViolation({ ...input, stateCookieName, secureCookie })
  if (cookieViolation !== undefined) {
    throw new ErrOIDCConfiguration(
      errMessage(`Cannot configure OIDC: ${cookieViolation}`)
        .reference('@caffeinejs/http', ErrOIDCConfiguration)
        .build(),
    )
  }

  return {
    ...input,
    clientID,
    clientSecret,
    sessionSecret,
    callbackURL,
    defaultRedirectPath,
    // The openid scope is REQUIRED — re-add it if the caller replaced the defaults.
    scopes: withRequiredScope(input.scopes ?? DEFAULT_SCOPES),
    secureCookie,
    // Always namespaced by strategy, not only when several are registered: two handlers on
    // default names would otherwise overwrite each other's cookies, and a deployment that
    // adds a second IdP later would break the first without touching its configuration.
    stateCookieName,
    roleClaimType: input.roleClaimType ?? 'roles',
    allowPlainPKCE: input.allowPlainPKCE ?? false,
    clockTolerance: input.clockTolerance ?? 1 * Minute,
    httpTimeout,
    discoveryCacheTTL: input.discoveryCacheTTL ?? 1 * Hour,
    tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? 'auto',
    showPii: input.showPii ?? false,
    challengeMode: input.challengeMode ?? 'auto',
    getClaimsFromUserInfoEndpoint: input.getClaimsFromUserInfoEndpoint ?? false,
    saveTokens: input.saveTokens ?? false,
    localUsers: input.localUsers ?? false,
  }
}

export class OIDCAuthenticationOptionsBuilder {
  readonly #options: Partial<OIDCAuthenticationOptions> = {}

  clientID(id: string): this {
    this.#options.clientID = id
    return this
  }

  clientSecret(secret: string): this {
    this.#options.clientSecret = secret
    return this
  }

  discoveryURL(url: string): this {
    this.#options.discoveryURL = url
    return this
  }

  authorizationEndpoint(url: string): this {
    this.#options.authorizationEndpoint = url
    return this
  }

  tokenEndpoint(url: string): this {
    this.#options.tokenEndpoint = url
    return this
  }

  jwksURI(uri: string): this {
    this.#options.jwksURI = uri
    return this
  }

  issuer(issuer: string): this {
    this.#options.issuer = issuer
    return this
  }

  callbackURL(url: string): this {
    this.#options.callbackURL = url
    return this
  }

  /**
   * Where the browser goes after sign-in when it asked for no path on this origin. Defaults to `/`; written without the
   * base path.
   */
  defaultRedirectPath(path: string): this {
    this.#options.defaultRedirectPath = path
    return this
  }

  scopes(...scopes: string[]): this {
    this.#options.scopes = scopes
    return this
  }

  /** With an array, the first secret seals and any of them opens. */
  sessionSecret(secret: CookieSecret): this {
    this.#options.sessionSecret = secret
    return this
  }

  stateCookieName(name: string): this {
    this.#options.stateCookieName = name
    return this
  }

  /** Sends the state cookie only over HTTPS. Defaults to whether `callbackURL` is an `https:` URL. */
  secureCookie(secure: boolean): this {
    this.#options.secureCookie = secure
    return this
  }

  cookieDomain(domain: string): this {
    this.#options.cookieDomain = domain
    return this
  }

  /** Keeps the cookies apart per top-level site (CHIPS). Requires a secure cookie. */
  cookiePartitioned(partitioned = true): this {
    this.#options.cookiePartitioned = partitioned
    return this
  }

  cookiePriority(priority: CookiePriority): this {
    this.#options.cookiePriority = priority
    return this
  }

  /** The claim type that carries the user's roles, such as `groups`. Defaults to `'roles'`. */
  roleClaimType(type: string): this {
    this.#options.roleClaimType = type
    return this
  }

  /** Accepts a provider that offers only the `plain` PKCE method, which does not protect an intercepted code. */
  allowPlainPKCE(allow: boolean): this {
    this.#options.allowPlainPKCE = allow
    return this
  }

  clockTolerance(tolerance: Duration): this {
    this.#options.clockTolerance = tolerance
    return this
  }

  httpTimeout(timeout: Duration): this {
    this.#options.httpTimeout = timeout
    return this
  }

  /** How long a discovery document is used before it is fetched again. */
  discoveryCacheTTL(ttl: Duration): this {
    this.#options.discoveryCacheTTL = ttl
    return this
  }

  tokenEndpointAuthMethod(method: TokenEndpointAuthMethod | 'auto'): this {
    this.#options.tokenEndpointAuthMethod = method
    return this
  }

  onTokenValidated(cb: OIDCAuthenticationOptions['onTokenValidated']): this {
    this.#options.onTokenValidated = cb
    return this
  }

  onFail(cb: OIDCAuthenticationOptions['onFail']): this {
    this.#options.onFail = cb
    return this
  }

  onChallenge(cb: OIDCAuthenticationOptions['onChallenge']): this {
    this.#options.onChallenge = cb
    return this
  }

  onForbid(cb: OIDCAuthenticationOptions['onForbid']): this {
    this.#options.onForbid = cb
    return this
  }

  claimMapper(mapper: OIDCAuthenticationOptions['claimMapper']): this {
    this.#options.claimMapper = mapper
    return this
  }

  /** Drops claim types after mapping. */
  removeClaims(...types: string[]): this {
    this.#options.claimActions = {
      ...this.#options.claimActions,
      remove: [...(this.#options.claimActions?.remove ?? []), ...types],
    }
    return this
  }

  /** Puts personal data in logged error messages. Never turn it on in production. */
  showPii(show: boolean): this {
    this.#options.showPii = show
    return this
  }

  /** Whether a challenge redirects or answers 401. Defaults to `'auto'`, which redirects only a browser navigation. */
  challengeMode(mode: RemoteChallengeMode): this {
    this.#options.challengeMode = mode
    return this
  }

  /**
   * The path that starts a sign-in, written as the browser sees it: base path included, unlike the cookie scheme's
   * `loginPath`.
   */
  loginPath(path: string): this {
    this.#options.loginPath = path
    return this
  }

  /** Adds claims from the UserInfo endpoint. The claims of the id_token win on a conflict. */
  getClaimsFromUserInfoEndpoint(get = true): this {
    this.#options.getClaimsFromUserInfoEndpoint = get
    return this
  }

  /** Replaces the endpoint discovery advertises. */
  userInfoEndpoint(url: string): this {
    this.#options.userInfoEndpoint = url
    return this
  }

  /** Signs in the application's user linked to the provider's user, when there is one. */
  localUsers(on = true): this {
    this.#options.localUsers = on
    return this
  }

  /** Keeps the provider's tokens on the signed-in ticket. A cookie sign-in scheme then needs a session store. */
  saveTokens(save = true): this {
    this.#options.saveTokens = save
    return this
  }

  /** Where the provider sends the user after sign-out. It must be registered with the provider. */
  postLogoutRedirectURI(url: string): this {
    this.#options.postLogoutRedirectURI = url
    return this
  }

  /** Replaces the endpoint discovery advertises. */
  endSessionEndpoint(url: string): this {
    this.#options.endSessionEndpoint = url
    return this
  }

  prompt(prompt: NonNullable<OIDCAuthenticationOptions['prompt']>): this {
    this.#options.prompt = prompt
    return this
  }

  /** The account to suggest at the provider, such as an email typed on an earlier screen. */
  loginHint(hint: string): this {
    this.#options.loginHint = hint
    return this
  }

  /** Requested authentication context class references, most preferred first. */
  acrValues(...values: string[]): this {
    this.#options.acrValues = values
    return this
  }

  /** How long ago the user may have signed in at the provider. An older sign-in is refused. */
  maxAge(maxAge: Duration): this {
    this.#options.maxAge = maxAge
    return this
  }

  /** Extra parameters of the authorization URL, such as `ui_locales`. */
  extraAuthorizationParams(params: Record<string, string>): this {
    this.#options.extraAuthorizationParams = {
      ...this.#options.extraAuthorizationParams,
      ...params,
    }
    return this
  }

  /** Adjusts the query of the authorization URL before the redirect, such as its `prompt`. */
  onRedirectToProvider(cb: OIDCAuthenticationOptions['onRedirectToProvider']): this {
    this.#options.onRedirectToProvider = cb
    return this
  }

  /** The scheme the callback signs the user in to. */
  signInScheme(name: string): this {
    this.#options.signInScheme = name
    return this
  }

  /** Runs before the user is signed in, and may return another ticket to sign in. */
  onTicketReceived(cb: NonNullable<OIDCAuthenticationOptions['onTicketReceived']>): this {
    this.#options.onTicketReceived = cb
    return this
  }

  jwksResolver(resolver: OIDCAuthenticationOptions['jwksResolver']): this {
    this.#options.jwksResolver = resolver
    return this
  }

  /** @param scheme - The strategy name. Give each strategy its own, or they share cookie names and keys. */
  build(scheme: string): ResolvedOIDCAuthenticationOptions {
    return resolveOIDCOptions(this.#options as OIDCAuthenticationOptions, scheme)
  }
}
