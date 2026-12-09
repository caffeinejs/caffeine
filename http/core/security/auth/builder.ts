import { FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { isValidKey, Provider, type InjectionToken, type NamedToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { IContext } from '../../../context.js'
import type { PrincipalMapper } from '../identity.js'
import { BasicAuthenticationHandler } from './basic/basic.js'
import { BasicAuthenticationOptionsBuilder } from './basic/basic_options.js'
import {
  SCHEME_CONFIG,
  applyScheme,
  refresh,
  type AuthConfig,
  type AuthSchemeConfig,
  type BasicSchemeConfig,
  type CookieSchemeConfig,
  type JWTSchemeConfig,
  type OAuthSchemeConfig,
  type OIDCSchemeConfig,
  type OpaqueSchemeConfig,
  type SchemeAppliers,
  type SchemeKind,
} from './config.js'
import { CookieAuthenticationHandler } from './cookie/cookie.js'
import { CookieAuthenticationOptionsBuilder } from './cookie/cookie_options.js'
import { RememberMeTokenStore } from './cookie/remember_me_token_store.js'
import { CredentialsService, type CredentialsServiceOptions } from './credentials/credentials.js'
import { PasswordHasher, ScryptPasswordHasher } from './credentials/password_hasher.js'
import { UserProvider } from './credentials/user_provider.js'
import type { AuthSchemeDescriptor, AuthSchemeFlows } from './descriptor.js'
import { ErrAuthConfiguration, ErrAuthSchemeNotFound } from './errors.js'
import { ForwardAuthenticationHandler } from './forward/forward.js'
import { AuthenticationGates } from './gates.js'
import { type AuthenticationHandler, isSignInHandler } from './handler.js'
import { RemoteAuthenticationHandler } from './internal/remote/remote.js'
import { JWTAuthenticationHandler } from './jwt/jwt.js'
import { JWTAuthenticationOptionsBuilder } from './jwt/jwt_options.js'
import { JWTService } from './jwt/jwt_service.js'
import { jwtServiceKey } from './jwt/keys.js'
import { kAuthSchemeDescriptors } from './keys.js'
import {
  githubOAuth2Preset,
  OAuth2AuthenticationHandler,
  type OAuth2AuthenticationOptions,
  OAuth2AuthenticationOptionsBuilder,
} from './oauth/index.js'
import type { GithubPresetOptions } from './oauth/provider/github.js'
import { GOOGLE_ISSUER, OIDCAuthenticationHandler, OIDCAuthenticationOptionsBuilder } from './oidc/index.js'
import type { OAuthCallbackHandler, OIDCMeta } from './oidc/index.js'
import { OIDCRoutesRef } from './oidc/oidc_routes_ref.js'
import { OpaqueTokenAuthenticationHandler } from './opaque/opaque.js'
import { OpaqueTokenAuthenticationOptionsBuilder } from './opaque/opaque_options.js'
import { OpaqueTokenStore } from './opaque/opaque_token_store.js'
import { RefreshTokenService } from './refresh/refresh.js'
import { type RefreshTokenOptions, RefreshTokenOptionsBuilder } from './refresh/refresh_options.js'
import { RefreshTokenStore } from './refresh/refresh_token_store.js'
import { AuthenticationSchemeProvider } from './scheme_provider.js'
import { AuthenticationService } from './service.js'

export interface AuthenticationOptions {
  defaultAuthenticateScheme: string
  defaultChallengeScheme?: string
  defaultForbidScheme?: string
}

/**
 * A scheme the application asked for, before anything was built.
 *
 * Nothing is constructed inside the `addX(...)` callback: the callback is held here and run while the feature
 * configures, which is after configuration has resolved. That is what lets a JWT secret or an OIDC client secret
 * come from the environment — the handler is built from the merged options, once.
 */
interface SchemeRegistration {
  name: string
  kind: SchemeKind
  /** @param configured - What the configuration tree carries for this scheme. */
  build(configured: AuthSchemeConfig | undefined): BuiltScheme
}

interface BuiltScheme {
  handler: AuthenticationHandler
  /**
   * How the scheme expects its credential, for whoever documents the routes it protects. Unset for the OAuth-family
   * kinds, whose credential is their sign-in scheme's, known only once the defaults resolve.
   */
  descriptor?: AuthSchemeDescriptor
  /** How an OAuth-family strategy's sign-in is obtained, which its descriptor carries on top of its sign-in scheme's. */
  obtainedBy?: ObtainedBy
  /** Set by the OAuth-family kinds: they answer on a callback route, which the server has to register. */
  callback?: OAuthCallbackHandler
}

/** The part of a descriptor that says how a credential is obtained rather than how it travels. */
type ObtainedBy = Pick<AuthSchemeDescriptor, 'flows' | 'openIdConnectURL'>

/** What building one kind of scheme takes: the options builder it starts from, the configuration it accepts, and
 * the handler its options make. */
interface SchemeKindSpec<B, K extends object> {
  options(): B
  config: SchemeAppliers<B, K>
  build(name: string, options: B): BuiltScheme
}

const JWT_KIND: SchemeKindSpec<JWTAuthenticationOptionsBuilder, JWTSchemeConfig> = {
  options: () => new JWTAuthenticationOptionsBuilder(),
  config: SCHEME_CONFIG.jwt,
  build: (name, options) => ({
    handler: new JWTAuthenticationHandler(name, options.build()),
    descriptor: { kind: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  }),
}

const BASIC_KIND: SchemeKindSpec<BasicAuthenticationOptionsBuilder, BasicSchemeConfig> = {
  options: () => new BasicAuthenticationOptionsBuilder(),
  config: SCHEME_CONFIG.basic,
  build: (name, options) => ({
    handler: new BasicAuthenticationHandler(name, options.build()),
    descriptor: { kind: 'http', scheme: 'basic' },
  }),
}

const COOKIE_KIND: SchemeKindSpec<CookieAuthenticationOptionsBuilder, CookieSchemeConfig> = {
  options: () => new CookieAuthenticationOptionsBuilder(),
  config: SCHEME_CONFIG.cookie,
  build: (name, options) => {
    const resolved = options.build()

    return {
      handler: new CookieAuthenticationHandler(name, resolved),
      descriptor: { kind: 'apiKey', in: 'cookie', name: resolved.cookieName },
    }
  },
}

const OPAQUE_KIND: SchemeKindSpec<OpaqueTokenAuthenticationOptionsBuilder, OpaqueSchemeConfig> = {
  options: () => new OpaqueTokenAuthenticationOptionsBuilder(),
  config: SCHEME_CONFIG.opaque,
  build: (name, options) => {
    const resolved = options.build()

    return {
      handler: new OpaqueTokenAuthenticationHandler(name, resolved),
      descriptor: {
        kind: 'http',
        scheme: (resolved.scheme ?? 'Bearer').toLowerCase(),
        description: 'Opaque token, verified against a server-side store',
      },
    }
  },
}

const OIDC_KIND: SchemeKindSpec<OIDCAuthenticationOptionsBuilder, OIDCSchemeConfig> = {
  options: () => new OIDCAuthenticationOptionsBuilder(),
  config: SCHEME_CONFIG.oidc,
  build: (name, options) => {
    const resolved = options.build(name)
    const handler = new OIDCAuthenticationHandler(name, resolved)

    // Only a discovery URL describes the sign-in as OpenID Connect; a provider configured with explicit
    // endpoints is an OAuth 2.0 authorization-code flow as far as any consumer can tell.
    const obtainedBy =
      resolved.discoveryURL !== undefined
        ? { openIdConnectURL: resolved.discoveryURL }
        : { flows: authorizationCodeFlow(resolved.authorizationEndpoint, resolved.tokenEndpoint, resolved.scopes) }

    return { handler, callback: handler, obtainedBy }
  },
}

/**
 * Plain OAuth 2.0, and the presets over it.
 *
 * @param preset - Folded into the raw options before they are resolved: a preset supplies the endpoints, the
 * subject claim and the scope defaults that resolution requires.
 */
function oauthKind(
  preset: (options: OAuth2AuthenticationOptions) => OAuth2AuthenticationOptions = options => options,
): SchemeKindSpec<OAuth2AuthenticationOptionsBuilder, OAuthSchemeConfig> {
  return {
    options: () => new OAuth2AuthenticationOptionsBuilder(),
    config: SCHEME_CONFIG.oauth,
    build: (name, options) => {
      // Raw options, not `build(name)`: the handler constructor is the single resolution point, so resolving here
      // as well would validate and default the options twice.
      const handler = new OAuth2AuthenticationHandler(name, preset(options.toOptions()))

      // Read back off the handler: it resolved the raw options, so this is what the flow actually uses.
      const { authorizationEndpoint, tokenEndpoint, scopes } = handler.options

      return {
        handler,
        callback: handler,
        obtainedBy: { flows: authorizationCodeFlow(authorizationEndpoint, tokenEndpoint, scopes) },
      }
    },
  }
}

export class AuthenticationBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'auth'

  readonly #schemes: Map<string, InjectionToken<AuthenticationHandler> | AuthenticationHandler> = new Map()
  readonly #options: Partial<AuthenticationOptions> = {}
  readonly #oidcHandlers: OAuthCallbackHandler[] = []
  // How each scheme expects credentials, recorded here because this is the one place that knows: `addStrategy`
  // receives a handler it cannot interrogate, and by configure time everything is a Provider wrapper.
  readonly #descriptors: Map<string, AuthSchemeDescriptor> = new Map()
  // How each OAuth-family strategy's sign-in is obtained, kept until its sign-in scheme is known.
  readonly #obtainedBy: Map<string, ObtainedBy> = new Map()
  // Declared but not yet built, in call order — the order the schemes are registered in still decides which is
  // the implicit default when only one exists.
  readonly #registrations: SchemeRegistration[] = []

  #config: Partial<AuthConfig> | undefined
  #mapper: PrincipalMapper | NamedToken<PrincipalMapper> | undefined
  #credentials: CredentialsServiceOptions | undefined
  #refreshConfigure: ((options: RefreshTokenOptionsBuilder) => void) | undefined
  #refresh: RefreshTokenOptions | undefined

  /**
   * Reads the default schemes, each scheme's own options, the credentials block and the refresh block from a
   * node of the configuration tree, e.g. `config.app.auth`.
   *
   * Configuration is applied **over** what the scheme's `addX(...)` callback set, so a secret written in code
   * is a default the environment can redirect. Each scheme is matched by the name it was registered under —
   * see {@link AuthConfig} for how that name has to be spelled for an environment variable to reach it.
   *
   * ```ts
   * .install(Authentication((a, { config }) => a.config(config.app.auth).addJWTBearer('jwt', j => j.issuer('local'))))
   * ```
   */
  config(config: Partial<AuthConfig>): this {
    this.#config = config
    return this
  }

  /**
   * Registers a handler of the application's own, or the container key one resolves from.
   *
   * @throws ErrAuthConfiguration when a scheme is already registered under `name`.
   */
  addStrategy(name: string, handler: AuthenticationHandler): this
  addStrategy(name: string, key: InjectionToken<AuthenticationHandler>): this
  addStrategy(name: string, keyOrHandler: InjectionToken<AuthenticationHandler> | AuthenticationHandler): this {
    this.#reserve(name)
    this.#schemes.set(name, keyOrHandler)

    // Built, a cookie scheme says how it takes its credential as `addCookie` does: the gate then refuses it on a
    // server whose cookies are off.
    if (keyOrHandler instanceof CookieAuthenticationHandler) {
      this.#describe(name, { kind: 'apiKey', in: 'cookie', name: keyOrHandler.options.cookieName })
    }

    return this
  }

  /**
   * Records a scheme to be built once configuration has resolved.
   *
   * The scheme's slot is reserved now even though the handler does not exist yet: registration order decides
   * which scheme is the implicit default when only one exists, and a `Map` keeps a key's original position
   * when its value is replaced later.
   */
  #register<B, K extends object>(
    name: string,
    kind: SchemeKind,
    spec: SchemeKindSpec<B, K>,
    configure: (options: B) => void,
  ): this {
    this.#reserve(name)
    this.#registrations.push({
      name,
      kind,
      // Code first, configuration over it, and only then the build: building last is what puts each scheme's own
      // validation on the merged options, not on the half that was written in code.
      build: configured => {
        const options = spec.options()

        configure(options)
        // An OAuth 2.0 scheme reads `tokenEndpointAuthMethod` off the wider OpenID Connect union.
        applyScheme(options, spec.config, configured as K | undefined)

        return spec.build(name, options)
      },
    })
    this.#schemes.set(name, undefined as unknown as AuthenticationHandler)
    return this
  }

  /**
   * A second scheme under a name would replace the first without a word, whichever kind either of them is.
   *
   * Unique names are also what keeps the OAuth strategies' sealed cookies apart: each derives its keys from its
   * name, so two sharing one could open each other's sessions, even across protocols.
   */
  #reserve(name: string): void {
    if (this.#schemes.has(name)) {
      throw new ErrAuthConfiguration(
        errMessage(`Cannot configure authentication: a scheme is already registered under the name "${name}"`)
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }
  }

  /**
   * Records how `name` expects credentials. Called by the `addX` methods, which are the only ones that know;
   * a scheme registered through a bare `addStrategy` stays undescribed, unless it is a built
   * `CookieAuthenticationHandler`.
   */
  #describe(name: string, descriptor: AuthSchemeDescriptor): void {
    this.#descriptors.set(name, descriptor)
  }

  addJWTBearer(opts: (opts: JWTAuthenticationOptionsBuilder) => void): this
  addJWTBearer(name: string, opts: (opts: JWTAuthenticationOptionsBuilder) => void): this
  addJWTBearer(
    optsOrName: ((opts: JWTAuthenticationOptionsBuilder) => void) | string,
    options?: (opts: JWTAuthenticationOptionsBuilder) => void,
  ): this {
    const name = typeof optsOrName === 'string' ? optsOrName : 'Bearer'
    const optsFn = typeof optsOrName === 'string' ? options : optsOrName
    if (!optsFn) {
      throw new ErrAuthConfiguration(
        errMessage('Options are required').reference('@caffeinejs/http', ErrAuthConfiguration).build(),
      )
    }

    return this.#register(name, 'jwt', JWT_KIND, optsFn)
  }

  addBasic(opts: (opts: BasicAuthenticationOptionsBuilder) => void): this
  addBasic(name: string, opts: (opts: BasicAuthenticationOptionsBuilder) => void): this
  addBasic(
    optsOrName: ((opts: BasicAuthenticationOptionsBuilder) => void) | string,
    options?: (opts: BasicAuthenticationOptionsBuilder) => void,
  ): this {
    const name = typeof optsOrName === 'string' ? optsOrName : 'Basic'
    const optsFn = typeof optsOrName === 'string' ? options : optsOrName
    if (!optsFn) {
      throw new ErrAuthConfiguration(
        errMessage('Options are required').reference('@caffeinejs/http', ErrAuthConfiguration).build(),
      )
    }

    return this.#register(name, 'basic', BASIC_KIND, optsFn)
  }

  /**
   * Registers a session-cookie scheme, named `Cookie` unless given one.
   *
   * The cookie is an **encrypted JWT** — `dir` + `A256GCM` under a key derived per scheme and purpose, so the
   * principal's claims are not readable by whoever holds the cookie — and it is `HttpOnly`, so script cannot
   * reach it either. `sameSite`, `secure` and `maxAge` are the tunable parts.
   *
   * Prefer this for a browser-first application, including a single-page application and its API on one
   * origin: the challenge adapts to the caller, so an anonymous **navigation** is redirected to `loginPath`
   * while an anonymous `fetch` gets 401 with the login URL in the body, and one scheme serves both. The
   * browser sends the cookie on same-origin `fetch` on its own, so the API needs no second credential.
   *
   * Prefer {@link addJWTBearer} instead when the caller cannot hold a cookie — a cross-origin front end, a
   * mobile client, or a machine calling the API with `Authorization: Bearer`. The two can be registered
   * together, with {@link forward} choosing per request.
   *
   * Sign-in is `AuthenticationService.persist`, not a method here: verify the credentials in a route (see
   * {@link addCredentials}) and persist the resulting principal.
   */
  addCookie(opts: (opts: CookieAuthenticationOptionsBuilder) => void): this
  addCookie(name: string, opts: (opts: CookieAuthenticationOptionsBuilder) => void): this
  addCookie(
    optsOrName: ((opts: CookieAuthenticationOptionsBuilder) => void) | string,
    options?: (opts: CookieAuthenticationOptionsBuilder) => void,
  ): this {
    const name = typeof optsOrName === 'string' ? optsOrName : 'Cookie'
    const optsFn = typeof optsOrName === 'string' ? options : optsOrName
    if (!optsFn) {
      throw new ErrAuthConfiguration(
        errMessage('Options are required').reference('@caffeinejs/http', ErrAuthConfiguration).build(),
      )
    }

    return this.#register(name, 'cookie', COOKIE_KIND, optsFn)
  }

  /**
   * Registers the credential module: a `CredentialsService` (for login endpoints) plus a default
   * `PasswordHasher` (`ScryptPasswordHasher`), used unless the application binds its own. The user must bind a
   * `UserProvider` implementation to the container. Not a scheme — pair it with `addCookie` for session login.
   */
  addCredentials(options: CredentialsServiceOptions = {}): this {
    this.#credentials = options
    return this
  }

  addOpaqueToken(): this
  addOpaqueToken(opts: (opts: OpaqueTokenAuthenticationOptionsBuilder) => void): this
  addOpaqueToken(name: string, opts?: (opts: OpaqueTokenAuthenticationOptionsBuilder) => void): this
  addOpaqueToken(
    optsOrName?: ((opts: OpaqueTokenAuthenticationOptionsBuilder) => void) | string,
    options?: (opts: OpaqueTokenAuthenticationOptionsBuilder) => void,
  ): this {
    const name = typeof optsOrName === 'string' ? optsOrName : 'OpaqueToken'
    const optsFn = typeof optsOrName === 'string' ? options : optsOrName

    // The options callback is optional: `store` defaults to the `OpaqueTokenStore` token, so the
    // zero-arg form works once the user has bound their store to the container.
    return this.#register(name, 'opaque', OPAQUE_KIND, optsFn ?? noOptions)
  }

  addOIDC(name: string, configure: (opts: OIDCAuthenticationOptionsBuilder) => void): this {
    return this.#register(name, 'oidc', OIDC_KIND, configure)
  }

  addOIDCGoogle(name: string, configure: (opts: OIDCAuthenticationOptionsBuilder) => void): this {
    return this.addOIDC(name, opts => {
      opts.discoveryURL(GOOGLE_ISSUER).issuer(GOOGLE_ISSUER)
      configure(opts)
    })
  }

  /**
   * Registers a plain OAuth 2.0 strategy, for providers that do not implement OpenID Connect.
   *
   * Prefer `addOIDC` wherever a provider supports it: a signed id_token is a stronger identity
   * assertion than a JSON body fetched with a bearer token.
   */
  addOAuth2(name: string, configure: (opts: OAuth2AuthenticationOptionsBuilder) => void): this {
    return this.#register(name, 'oauth', oauthKind(), configure)
  }

  addGithub(
    name: string,
    configure: (opts: OAuth2AuthenticationOptionsBuilder) => void,
    preset: GithubPresetOptions = {},
  ): this {
    return this.#register(
      name,
      'github',
      oauthKind(options => githubOAuth2Preset({ ...options, ...preset })),
      configure,
    )
  }

  forward(name: string, selector: (ctx: IContext) => string | Promise<string>): this {
    const handler = new ForwardAuthenticationHandler(selector)
    return this.addStrategy(name, handler)
  }

  default(name: string): this {
    this.#options.defaultAuthenticateScheme = name
    return this
  }

  defaultChallenge(name: string): this {
    this.#options.defaultChallengeScheme = name
    return this
  }

  defaultForbid(name: string): this {
    this.#options.defaultForbidScheme = name
    return this
  }

  /**
   * Maps every authenticated principal before the request sees it.
   *
   * @param mapper - The function itself, or the named token one is bound under. A class cannot be the key: a
   * mapper is a function, and a function handed over here is taken to be the mapper.
   */
  mapUser(mapper: PrincipalMapper | NamedToken<PrincipalMapper>): this {
    this.#mapper = mapper
    return this
  }

  /**
   * Enables the bearer refresh-token grant. Binds a {@link RefreshTokenService} (issue / refresh /
   * revoke) that signs access tokens with the default JWT scheme's shared service and persists refresh
   * tokens in the container-bound {@link RefreshTokenStore}. Requires a JWT bearer scheme.
   */
  addRefreshTokens(configure: (options: RefreshTokenOptionsBuilder) => void): this {
    this.#refreshConfigure = configure
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    this.#doConfigure(kit)
  }

  /**
   * Builds each declared scheme from its merged options, then wires everything into the container.
   *
   * Per scheme, in this order: run the application's own callback (code values), replay whatever configuration
   * resolved over the top, then `build()`. Building last is what makes each scheme's own validation —
   * `assertSecureEndpoint`, the session-secret length check, "authorizationEndpoint is required" — see the
   * *merged* options rather than only the half that was written in code.
   */
  #buildSchemes(): void {
    for (const registration of this.#registrations) {
      const built = registration.build(this.#config?.schemes?.[registration.name])

      if (built.descriptor !== undefined) {
        this.#describe(registration.name, built.descriptor)
      }
      if (built.obtainedBy !== undefined) {
        this.#obtainedBy.set(registration.name, built.obtainedBy)
      }
      this.#schemes.set(registration.name, built.handler)

      if (built.callback !== undefined) {
        this.#oidcHandlers.push(built.callback)
      }
    }

    if (this.#refreshConfigure !== undefined) {
      const builder = new RefreshTokenOptionsBuilder()
      this.#refreshConfigure(builder)
      applyScheme(builder, refresh, this.#config?.refresh)
      this.#refresh = builder.build()
    }

    if (this.#credentials !== undefined && this.#config?.credentials !== undefined) {
      this.#credentials = { ...this.#credentials, ...stripUndefined(this.#config.credentials) }
    }
  }

  /**
   * The claim type the application's own users' roles are read with, whichever way they sign in: password, a linked
   * provider login, or a remember-me restore. `credentials.roleClaimType` from configuration or `addCredentials(...)`,
   * even when no password sign-in is registered.
   */
  #localRoleClaimType(): string {
    return this.#credentials?.roleClaimType ?? this.#config?.credentials?.roleClaimType ?? 'roles'
  }

  #doConfigure(kit: FeatureConfigureKit<C>): void {
    this.#buildSchemes()
    this.#assertCookieIsolation()

    // Configuration over code, the same order the schemes themselves are merged in.
    const opts: Partial<AuthenticationOptions> = {
      ...this.#options,
      ...stripUndefined({
        defaultAuthenticateScheme: this.#config?.defaultAuthenticateScheme,
        defaultChallengeScheme: this.#config?.defaultChallengeScheme,
        defaultForbidScheme: this.#config?.defaultForbidScheme,
      }),
    }
    const firstScheme = this.#schemes.keys().next().value as string | undefined

    const schemeCount = this.#schemes.size
    const defaultScheme = opts.defaultAuthenticateScheme ?? (schemeCount === 1 ? firstScheme : undefined)
    if (!defaultScheme) {
      throw new ErrAuthConfiguration(
        errMessage(
          schemeCount === 0
            ? 'Cannot configure authentication: no strategies are registered'
            : 'Cannot configure authentication: multiple strategies are registered and no default scheme is set',
        )
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }
    const options: AuthenticationOptions = {
      defaultAuthenticateScheme: defaultScheme,
      defaultChallengeScheme: opts.defaultChallengeScheme,
      defaultForbidScheme: opts.defaultForbidScheme,
    }

    // The three defaults are used for every request that names no scheme of its own, so one that resolves to
    // nothing fails all of them. Known now, refused now.
    for (const name of [defaultScheme, options.defaultChallengeScheme, options.defaultForbidScheme]) {
      if (name !== undefined && !this.#schemes.has(name)) {
        throw new ErrAuthSchemeNotFound(name, [...this.#schemes.keys()])
      }
    }

    const schemes = new Map<string, Provider<AuthenticationHandler>>()
    for (const [name, keyOrHandler] of this.#schemes) {
      // A key of any spelling — a class, a named token — resolves from the container. Only what is left is the
      // handler itself.
      const handler: Provider<AuthenticationHandler> = isValidKey<AuthenticationHandler>(keyOrHandler)
        ? wrapLazily(kit.container, keyOrHandler)
        : { get: () => keyOrHandler }
      schemes.set(name, handler)
    }

    const mapper =
      this.#mapper === undefined
        ? undefined
        : typeof this.#mapper === 'string' || typeof this.#mapper === 'symbol'
          ? wrapLazily(kit.container, this.#mapper as InjectionToken<PrincipalMapper>)
          : { get: () => this.#mapper as PrincipalMapper }
    const schemeProvider = new AuthenticationSchemeProvider(schemes, options)
    const service = new AuthenticationService(schemeProvider, mapper)

    // Iterate the raw registrations, not `schemes`: those hold Provider wrappers, and an
    // instanceof against the wrapper never matches — which left every forwarded handler
    // without a scheme provider. Reading the raw value also avoids `provider.get()`, which
    // would eagerly instantiate every container-bound handler at configure time.
    for (const keyOrHandler of this.#schemes.values()) {
      if (keyOrHandler instanceof ForwardAuthenticationHandler) {
        keyOrHandler.setSchemeProvider(schemeProvider)
        keyOrHandler.setService(service)
      }

      // Resolve each opaque-token store to a Provider and inject it. Reading the raw registration
      // (not the wrapped `schemes` map) and deferring `.get()` keeps container-bound stores lazy,
      // exactly as the Forward wiring above does. A missing `store` defaults to the
      // `OpaqueTokenStore` abstract-class token.
      if (keyOrHandler instanceof OpaqueTokenAuthenticationHandler) {
        const store = keyOrHandler.options.store ?? OpaqueTokenStore
        const provider: Provider<OpaqueTokenStore> = isValidKey<OpaqueTokenStore>(store)
          ? wrapLazily<OpaqueTokenStore>(kit.container, store)
          : { get: () => store }
        keyOrHandler.setStore(provider)
      }

      // Durable cookie remember-me needs a server-side token store and a user provider to reload the
      // user on refresh. Wrap both lazily like the stores above (a `has()` check cannot see the
      // `.extends()` polymorphic binding users register for these abstract tokens); an unbound token
      // surfaces as a resolution error the first time remember-me is used.
      if (keyOrHandler instanceof CookieAuthenticationHandler && keyOrHandler.options.rememberMe) {
        keyOrHandler.setRememberDeps(
          wrapLazily<RememberMeTokenStore>(kit.container, RememberMeTokenStore),
          wrapLazily<UserProvider>(kit.container, UserProvider),
          this.#localRoleClaimType(),
        )
      }

      // A strategy that signs in the application's own users looks them up through the bound user provider, and reads
      // their roles the way password sign-in does.
      if (keyOrHandler instanceof RemoteAuthenticationHandler && keyOrHandler.options.localUsers) {
        keyOrHandler.setUserProvider(wrapLazily<UserProvider>(kit.container, UserProvider), this.#localRoleClaimType())
      }
    }

    // The scheme provider carries the resolved options — the default authenticate, challenge and forbid
    // schemes, and the registered names — so binding it is the whole of publishing them.
    kit.container.bind(AuthenticationService, t => t.toValue(service).internal())
    kit.container.bind(AuthenticationSchemeProvider, t => t.toValue(schemeProvider).internal())
    kit.container.bind(kAuthSchemeDescriptors, t => t.toValue(this.#descriptors).internal())
    // Unconditional: with no gate registered at all, the start-up check still has a list to find none in.
    kit.container.bind(AuthenticationGates, t => t.toValue(new AuthenticationGates()).internal())

    // Share each JWT scheme's service (verify + sign) for injection into token-issuing controllers.
    // Every JWT scheme is reachable via its keyed token; the default JWT scheme (or the first, if the
    // default is not a JWT scheme) is also bound under the bare `JWTService` token for the common case.
    const jwtSchemes = [...this.#schemes].filter(
      (entry): entry is [string, JWTAuthenticationHandler] => entry[1] instanceof JWTAuthenticationHandler,
    )
    for (const [name, handler] of jwtSchemes) {
      kit.container.bind(jwtServiceKey(name), t => t.toValue(handler.service))
    }
    if (jwtSchemes.length > 0) {
      const preferred = jwtSchemes.find(([name]) => name === defaultScheme) ?? jwtSchemes[0]
      kit.container.bind(JWTService, t => t.toValue(preferred[1].service))
    }

    if (this.#credentials !== undefined) {
      // The default hasher registers only when nothing else answers to PasswordHasher, so a user-bound one wins
      // whether it was bound before or after this. CredentialsService is a public binding (controllers inject it);
      // it resolves the user-bound UserProvider and the PasswordHasher, and the configured options ride along in the
      // closure (a value that is not a container key, so a plain DI injection cannot carry it).
      const options = this.#credentials
      kit.container.bind(PasswordHasher, t =>
        t.toClass(ScryptPasswordHasher).conditional(c => c.missing(PasswordHasher)),
      )
      kit.container.bind(CredentialsService, t =>
        t.toFunction(
          (provider: UserProvider, hasher: PasswordHasher) => new CredentialsService(provider, hasher, options),
          [UserProvider, PasswordHasher],
        ),
      )
    }

    if (this.#refresh !== undefined) {
      if (jwtSchemes.length === 0) {
        throw new ErrAuthConfiguration(
          errMessage(
            'Cannot configure refresh tokens: no JWT scheme is registered (add a JWT bearer scheme via addJWTBearer)',
          )
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }

      // Signs with the shared (default) JWTService bound above and persists in the user-bound
      // RefreshTokenStore; the resolver/TTLs ride along in the closure (not container keys).
      const options = this.#refresh
      kit.container.bind(RefreshTokenService, t =>
        t.toFunction(
          (jwt: JWTService, store: RefreshTokenStore) => new RefreshTokenService(jwt, store, options),
          [JWTService, RefreshTokenStore],
        ),
      )
    }

    if (this.#oidcHandlers.length > 0) {
      this.#assertOIDCIsolation()

      const meta: OIDCMeta = {
        handlers: this.#oidcHandlers.map(h => ({ callbackPath: h.callbackPath, handler: h })),
      }

      // Bound only here, so "no OIDC strategy was configured" is expressed as the binding not existing rather
      // than as a flag to read back and check. The first authentication gate to install claims the routes
      // through the ref.
      kit.container.bind(OIDCRoutesRef, t => t.toValue(new OIDCRoutesRef(meta)).internal())
    }

    this.#wireSignIn(service, schemeProvider, defaultScheme)
  }

  /**
   * Gives every OAuth-family strategy the scheme its callback signs users in to — its `signInScheme`, or else the
   * default authenticate scheme — and describes the strategy by that scheme's credential.
   *
   * A strategy keeps no session of its own, so one whose sign-in scheme cannot keep one would sign nobody in: refused
   * here, before any request. A scheme registered by container key cannot be looked at yet, and is checked by the
   * strategy on first use.
   *
   * @throws ErrAuthSchemeNotFound when the sign-in scheme is not registered.
   * @throws ErrAuthConfiguration when the sign-in scheme forwards or keeps no session, or when the strategy saves
   * tokens and its cookie sign-in scheme has no session store.
   */
  #wireSignIn(
    service: AuthenticationService,
    schemeProvider: AuthenticationSchemeProvider,
    defaultScheme: string,
  ): void {
    for (const [strategyName, strategy] of this.#schemes) {
      if (!(strategy instanceof RemoteAuthenticationHandler)) {
        continue
      }

      const name = strategy.options.signInScheme ?? defaultScheme
      if (!this.#schemes.has(name)) {
        throw new ErrAuthSchemeNotFound(name, [...this.#schemes.keys()])
      }

      const target = this.#schemes.get(name)
      if (!isValidKey(target)) {
        const reason =
          target instanceof ForwardAuthenticationHandler
            ? 'it forwards to a scheme chosen per request'
            : isSignInHandler(target)
              ? undefined
              : 'it keeps no session'

        if (reason !== undefined) {
          throw new ErrAuthConfiguration(
            errMessage(
              `Cannot configure authentication: OAuth strategy "${strategyName}" cannot sign in to "${name}": ${reason}`,
            )
              .solutions(
                'Name a cookie scheme with "signInScheme(...)" on the strategy',
                'Or register one with "addCookie(...)" and make it the default with "default(...)"',
              )
              .reference('@caffeinejs/http', ErrAuthConfiguration)
              .build(),
          )
        }
      }

      if (
        strategy.options.saveTokens &&
        target instanceof CookieAuthenticationHandler &&
        target.options.sessionStore === undefined
      ) {
        throw new ErrAuthConfiguration(
          errMessage(
            `Cannot configure authentication: OAuth strategy "${strategyName}" saves tokens, but its sign-in scheme "${name}" has no session store`,
          )
            .solutions(`Give "${name}" a store with "sessionStore(...)"`, 'Or turn "saveTokens" off')
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }

      strategy.setSignIn(service, name, schemeProvider.schemeFor(name)!)

      // The strategy's credential is its sign-in scheme's; how one is obtained rides along. A sign-in scheme that
      // says nothing of itself still leaves a cookie credential, so a gate refuses a server whose cookies are off.
      this.#describe(strategyName, {
        ...(this.#descriptors.get(name) ?? { kind: 'apiKey', in: 'cookie' }),
        ...this.#obtainedBy.get(strategyName),
      })
    }
  }

  /**
   * Rejects configurations where two OIDC strategies would collide.
   *
   * Every check here is for a failure that is silent at runtime: colliding cookies look like
   * failed sign-ins, and a duplicate callback path resolves to whichever route registered first.
   * Both are cheap to detect at startup and expensive to diagnose in production.
   *
   * Note that two strategies sharing an *issuer* is allowed: one identity provider with two
   * client registrations is a normal setup, and it is safe once cookies, callback paths and
   * derived keys are distinct.
   */
  #assertOIDCIsolation(): void {
    // A callback path and a sign-in path are both routes, so they are kept apart from each other as well. The
    // cookies are kept apart across every kind of scheme, by `#assertCookieIsolation`.
    const paths = new Map<string, string>()
    const seen = new Map<string, Map<string, string>>([
      ['callbackPath', paths],
      ['loginPath', paths],
    ])

    for (const handler of this.#oidcHandlers) {
      const values: Array<[string, string]> = [
        ['callbackPath', handler.callbackPath],
        ['loginPath', handler.loginPath],
      ]

      for (const [label, value] of values) {
        const owners = seen.get(label)!
        const owner = owners.get(value)
        if (owner !== undefined) {
          throw new ErrAuthConfiguration(
            errMessage(
              `Cannot configure authentication: OIDC strategies "${owner}" and "${handler.schemeName}" ` +
                `share the ${label} "${value}"`,
            )
              .reference('@caffeinejs/http', ErrAuthConfiguration)
              .build(),
          )
        }
        owners.set(value, handler.schemeName)
      }
    }
  }

  /**
   * Rejects two schemes writing cookies of one name, whatever their kinds: each would overwrite the other's, which
   * reads as random sign-outs. A cookie scheme writes its session cookie, and its remember-me cookie when that is on;
   * an OAuth-family strategy writes a family of state cookies under one name.
   *
   * An OAuth-family handler the application builds and hands to `addStrategy` is not checked: it gets no sign-in or
   * callback route either, so it never signs anyone in.
   */
  #assertCookieIsolation(): void {
    const cookies = new Map<string, string>()
    const states = new Map<string, string>()

    const claim = (owners: Map<string, string>, scheme: string, label: string, name: string): void => {
      const owner = owners.get(name)
      if (owner !== undefined) {
        throw new ErrAuthConfiguration(
          errMessage(
            `Cannot configure authentication: strategies "${owner}" and "${scheme}" share the ${label} "${name}"`,
          )
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }
      owners.set(name, scheme)
    }

    for (const [scheme, handler] of this.#schemes) {
      if (handler instanceof CookieAuthenticationHandler) {
        claim(cookies, scheme, 'session cookie name', handler.options.cookieName!)

        if (handler.options.rememberMe === true) {
          claim(cookies, scheme, 'remember-me cookie name', handler.options.rememberMeCookieName!)
        }
      }
    }

    for (const handler of this.#oidcHandlers) {
      claim(states, handler.schemeName, 'state cookie name', handler.stateCookieName)
    }
  }
}

/**
 * Wraps a key in a provider that looks its binding up on the first `get()`. Nothing is registered while features
 * configure, so the lookup waits until a request asks for the instance.
 */
function wrapLazily<T>(container: FeatureConfigureKit['container'], key: InjectionToken<T>): Provider<T> {
  let provider: Provider<T> | undefined

  return {
    get: () => {
      provider ??= container.wrap(key)
      return provider.get()
    },
  }
}

/** Stands in for an omitted options callback: the scheme runs on its own defaults plus whatever is configured. */
function noOptions(): void {
  // Nothing to set.
}

/**
 * Drops the keys a slice published as `undefined`, so spreading it over the code values overrides only what
 * configuration actually carried. A present-but-undefined key would erase the code value instead.
 */
function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/**
 * Builds the authorization-code flow of an {@link AuthSchemeDescriptor}, or nothing when the endpoints are not
 * both known — a half-described flow is worse than an absent one, because a consumer would render a broken
 * "Authorize" button rather than omit it.
 */
function authorizationCodeFlow(
  authorizationEndpoint: string | undefined,
  tokenEndpoint: string | undefined,
  scopes: readonly string[] | undefined,
): AuthSchemeFlows | undefined {
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) {
    return undefined
  }

  return {
    authorizationCode: {
      authorizationURL: authorizationEndpoint,
      tokenURL: tokenEndpoint,
      scopes: scopes ?? [],
    },
  }
}
