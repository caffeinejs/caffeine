import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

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
import { ErrOAuthConfiguration } from '../internal/remote/errors.js'
import type { RemoteChallengeMode } from '../internal/remote/remote.js'
import type { AuthenticationTicket, RemoteAuthenticationTokens } from '../ticket.js'

type PartialBy<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>

type DefaultedKey =
  | 'defaultRedirectPath'
  | 'scopes'
  | 'stateCookieName'
  | 'secureCookie'
  | 'roleClaimType'
  | 'httpTimeout'
  | 'showPii'
  | 'challengeMode'
  | 'usePKCE'
  | 'subjectClaim'
  | 'tokenEndpointAuthMethod'
  | 'saveTokens'
  | 'localUsers'

/** The options of an OAuth 2.0 strategy, with every default filled in. */
export interface ResolvedOAuth2AuthenticationOptions {
  clientID: string
  clientSecret: string

  authorizationEndpoint: string
  tokenEndpoint: string
  userInfoEndpoint: string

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
  httpTimeout: Duration
  showPii: boolean
  challengeMode: RemoteChallengeMode
  /** The path that starts a sign-in, base path included; `<callback path>/login` by default. */
  loginPath?: string

  /** Sends PKCE with the `S256` method, on by default; turn it off only for a provider that rejects it. */
  usePKCE: boolean

  /** The user info field that identifies the user, `id` by default; it must be one the user cannot change. */
  subjectClaim: string

  /**
   * How the client authenticates to the token endpoint, `client_secret_post` by default; prefer `client_secret_basic`
   * where the provider accepts it.
   */
  tokenEndpointAuthMethod: TokenEndpointAuthMethod

  tokenRequestHeaders?: Record<string, string>
  userInfoHeaders?: Record<string, string>

  /**
   * `map` names the user info field each claim comes from, as `{ name: 'login' }`, and `remove` drops claim types after
   * it; a field that is not mapped becomes no claim.
   */
  claimActions?: { map?: Record<string, string>; remove?: string[] }

  /**
   * Returns the user info that claims are mapped from, so it can add what the endpoint leaves out; pass `signal` to
   * every call it makes.
   */
  enrichUserInfo?: (
    userInfo: Record<string, unknown>,
    tokens: RemoteAuthenticationTokens,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>

  /** The scheme the callback signs the user in to, the default authenticate scheme unless set. */
  signInScheme?: string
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
  onTokenValidated?: (
    ctx: IContext,
    userInfo: Record<string, unknown>,
    tokens: RemoteAuthenticationTokens,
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
  /** Builds every claim from the user info, `sub` included; of `claimActions`, only `remove` still applies. */
  claimMapper?: (userInfo: Record<string, unknown>) => Claim[]
}

export type OAuth2AuthenticationOptions = PartialBy<ResolvedOAuth2AuthenticationOptions, DefaultedKey>

export function resolveOAuth2Options(
  input: OAuth2AuthenticationOptions,
  scheme: string,
): ResolvedOAuth2AuthenticationOptions {
  const required: Array<[string, CookieSecret | undefined]> = [
    ['clientID', input.clientID],
    ['clientSecret', input.clientSecret],
    ['sessionSecret', input.sessionSecret],
    ['callbackURL', input.callbackURL],
    ['authorizationEndpoint', input.authorizationEndpoint],
    ['tokenEndpoint', input.tokenEndpoint],
    ['userInfoEndpoint', input.userInfoEndpoint],
  ]
  for (const [label, value] of required) {
    if (!value) {
      throw new ErrOAuthConfiguration(
        errMessage(`Cannot configure OAuth2: ${label} is required`)
          .reference('@caffeinejs/http', ErrOAuthConfiguration)
          .build(),
      )
    }
  }

  const secretViolation = sessionSecretViolation(input.sessionSecret!)
  if (secretViolation !== undefined) {
    throw new ErrOAuthConfiguration(
      errMessage(`Cannot configure OAuth2: ${secretViolation}`)
        .reference('@caffeinejs/http', ErrOAuthConfiguration)
        .build(),
    )
  }

  const httpTimeout = resolveHTTPTimeout(input.httpTimeout, 'OAuth2', ErrOAuthConfiguration)

  // The callback carries the authorization code and the endpoints carry the token and the
  // access token; over plain http every one of them is interceptable.
  for (const label of ['callbackURL', 'authorizationEndpoint', 'tokenEndpoint', 'userInfoEndpoint'] as const) {
    assertSecureEndpoint(label, input[label]!)
  }

  const defaultRedirectPath = input.defaultRedirectPath ?? '/'
  if (!isSafeReturnPath(defaultRedirectPath)) {
    throw new ErrOAuthConfiguration(
      errMessage(
        `Cannot configure OAuth2: defaultRedirectPath "${defaultRedirectPath}" must be a same-site absolute path`,
      )
        .reference('@caffeinejs/http', ErrOAuthConfiguration)
        .build(),
    )
  }

  const secureCookie = input.secureCookie ?? defaultSecureCookie(input.callbackURL!)
  const stateCookieName =
    input.stateCookieName ?? cookieName('state', scheme, secureCookie, 'oauth2', input.cookieDomain)

  const cookieViolation = remoteCookieViolation({ ...input, stateCookieName, secureCookie })
  if (cookieViolation !== undefined) {
    throw new ErrOAuthConfiguration(
      errMessage(`Cannot configure OAuth2: ${cookieViolation}`)
        .reference('@caffeinejs/http', ErrOAuthConfiguration)
        .build(),
    )
  }

  const roleClaimType = input.roleClaimType ?? 'roles'
  const subjectClaim = input.subjectClaim ?? 'id'

  // The claim mapping is an allowlist (see `defaultMapClaims`), so an unconfigured strategy would produce
  // a principal with no claims at all — authenticated, but invisible to every policy that looks for `sub`.
  // Seeding the subject keeps the zero-config path working without reopening the door: the mapping is
  // chosen here from `subjectClaim`, never named by the provider.
  const claimActions =
    input.claimMapper === undefined
      ? { ...input.claimActions, map: { sub: subjectClaim, ...input.claimActions?.map } }
      : input.claimActions

  // Mapping the provider's own field into the role claim is how a user-controlled profile value becomes a
  // role. It may still be done deliberately — an `enrichUserInfo` that resolves org membership server-side
  // is the legitimate case — but it must be written down as a claimMapper rather than fall out of a rename.
  const mappedRole = claimActions?.map?.[roleClaimType]
  if (mappedRole !== undefined && input.claimMapper === undefined) {
    throw new ErrOAuthConfiguration(
      errMessage(
        `Cannot configure OAuth2: claimActions.map sends the user info field "${mappedRole}" into the role ` +
          `claim "${roleClaimType}", which lets the provider choose the caller's roles — use a claimMapper ` +
          'if that is intended',
      )
        .reference('@caffeinejs/http', ErrOAuthConfiguration)
        .build(),
    )
  }

  return {
    ...input,
    roleClaimType,
    subjectClaim,
    claimActions,
    clientID: input.clientID!,
    clientSecret: input.clientSecret!,
    sessionSecret: input.sessionSecret!,
    callbackURL: input.callbackURL!,
    authorizationEndpoint: input.authorizationEndpoint!,
    tokenEndpoint: input.tokenEndpoint!,
    userInfoEndpoint: input.userInfoEndpoint!,
    defaultRedirectPath,
    scopes: input.scopes ?? [],
    secureCookie,
    stateCookieName,
    httpTimeout,
    showPii: input.showPii ?? false,
    challengeMode: input.challengeMode ?? 'auto',
    usePKCE: input.usePKCE ?? true,
    tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? 'client_secret_post',
    saveTokens: input.saveTokens ?? false,
    localUsers: input.localUsers ?? false,
  }
}

export class OAuth2AuthenticationOptionsBuilder {
  readonly #options: Partial<OAuth2AuthenticationOptions> = {}

  clientID(id: string): this {
    this.#options.clientID = id
    return this
  }

  clientSecret(secret: string): this {
    this.#options.clientSecret = secret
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

  userInfoEndpoint(url: string): this {
    this.#options.userInfoEndpoint = url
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

  roleClaimType(type: string): this {
    this.#options.roleClaimType = type
    return this
  }

  httpTimeout(timeout: Duration): this {
    this.#options.httpTimeout = timeout
    return this
  }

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

  /** Turn it off only for a provider that rejects the PKCE parameters. */
  usePKCE(use: boolean): this {
    this.#options.usePKCE = use
    return this
  }

  /** The user info field that identifies the user. It must be one the user cannot change. */
  subjectClaim(field: string): this {
    this.#options.subjectClaim = field
    return this
  }

  /** How the client authenticates to the token endpoint. Use `client_secret_basic` for a provider that accepts it. */
  tokenEndpointAuthMethod(method: TokenEndpointAuthMethod): this {
    this.#options.tokenEndpointAuthMethod = method
    return this
  }

  tokenRequestHeaders(headers: Record<string, string>): this {
    this.#options.tokenRequestHeaders = { ...this.#options.tokenRequestHeaders, ...headers }
    return this
  }

  userInfoHeaders(headers: Record<string, string>): this {
    this.#options.userInfoHeaders = { ...this.#options.userInfoHeaders, ...headers }
    return this
  }

  /**
   * Names the user info field each claim comes from, as `{ name: 'login' }`. A field that is not mapped becomes no
   * claim.
   */
  mapClaims(map: Record<string, string>): this {
    this.#options.claimActions = {
      ...this.#options.claimActions,
      map: { ...this.#options.claimActions?.map, ...map },
    }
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

  enrichUserInfo(fn: OAuth2AuthenticationOptions['enrichUserInfo']): this {
    this.#options.enrichUserInfo = fn
    return this
  }

  /** The scheme the callback signs the user in to. */
  signInScheme(name: string): this {
    this.#options.signInScheme = name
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

  /** Runs before the user is signed in, and may return another ticket to sign in. */
  onTicketReceived(cb: NonNullable<OAuth2AuthenticationOptions['onTicketReceived']>): this {
    this.#options.onTicketReceived = cb
    return this
  }

  onTokenValidated(cb: OAuth2AuthenticationOptions['onTokenValidated']): this {
    this.#options.onTokenValidated = cb
    return this
  }

  onFail(cb: OAuth2AuthenticationOptions['onFail']): this {
    this.#options.onFail = cb
    return this
  }

  onChallenge(cb: OAuth2AuthenticationOptions['onChallenge']): this {
    this.#options.onChallenge = cb
    return this
  }

  onForbid(cb: OAuth2AuthenticationOptions['onForbid']): this {
    this.#options.onForbid = cb
    return this
  }

  claimMapper(mapper: OAuth2AuthenticationOptions['claimMapper']): this {
    this.#options.claimMapper = mapper
    return this
  }

  build(scheme: string): ResolvedOAuth2AuthenticationOptions {
    return resolveOAuth2Options(this.#options as OAuth2AuthenticationOptions, scheme)
  }

  /** The options as they were set, neither checked nor completed with defaults. */
  toOptions(): OAuth2AuthenticationOptions {
    return this.#options as OAuth2AuthenticationOptions
  }
}
