import { FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import {
  $i,
  type BindingSpec,
  type InjectionToken,
  isValidKey,
  type NamedToken,
  type Provider,
  Scopes,
  token,
} from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { IContext } from '../../../context.js'
import { isPlainFunction } from '../../../plain_function.js'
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
import { type AuthenticationHandler, isSignInHandler } from './handler.js'
import { RemoteAuthenticationHandler } from './internal/remote/remote.js'
import { JWTAuthenticationHandler } from './jwt/jwt.js'
import { JWTAuthenticationOptionsBuilder } from './jwt/jwt_options.js'
import { JWTService } from './jwt/jwt_service.js'
import { jwtServiceKey } from './jwt/keys.js'
import { kAuthSchemeDescriptors } from './keys.js'
import {
  GithubAuthenticationOptionsBuilder,
  OAuth2AuthenticationHandler,
  OAuth2AuthenticationOptionsBuilder,
} from './oauth/index.js'
import { GOOGLE_ISSUER, OIDCAuthenticationHandler, OIDCAuthenticationOptionsBuilder } from './oidc/index.js'
import type { OAuthCallbackHandler } from './oidc/index.js'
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

/** A scheme the application asked for, built once the configuration has resolved. */
interface SchemeRegistration {
  name: string
  kind: SchemeKind
  /** @param configured - What the configuration tree carries for this scheme. */
  build(configured: AuthSchemeConfig | undefined): BuiltScheme
}

interface BuiltScheme {
  handler: AuthenticationHandler
  /** How the scheme expects its credential, unset for the OAuth-family kinds, which take their sign-in scheme's. */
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

/** Plain OAuth 2.0, and the providers over it. */
function oauthKind<B extends OAuth2AuthenticationOptionsBuilder>(
  options: () => B,
): SchemeKindSpec<B, OAuthSchemeConfig> {
  return {
    options,
    config: SCHEME_CONFIG.oauth,
    build: (name, options) => {
      // Raw options, not `build(name)`: the handler constructor is the single resolution point, so resolving here
      // as well would validate and default the options twice.
      const handler = new OAuth2AuthenticationHandler(name, options.toOptions())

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
  // receives a handler it cannot interrogate.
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
   * Reads the default schemes, each scheme's options, and the `credentials` and `refresh` blocks from a node of the
   * configuration tree, such as `config.app.auth`. A value in the node wins over the one set on this builder.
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

  /** Records a scheme to be built once the configuration has resolved. */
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
    // Takes the name's place now, so that the schemes keep the order they were registered in.
    this.#schemes.set(name, undefined as unknown as AuthenticationHandler)
    return this
  }

  /**
   * Refuses a second scheme under a name, which would replace the first and, for an OAuth strategy, share its cookie
   * keys.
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

  /** Records how the scheme `name` expects its credential. */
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
   * Registers a session-cookie scheme, named `Cookie` unless given one. Verify the user's credentials in a route, then
   * sign the user in with `AuthenticationService.persist`.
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
   * Binds a {@link CredentialsService} for login endpoints, and {@link ScryptPasswordHasher} unless the application
   * binds its own {@link PasswordHasher}. The application must bind a {@link UserProvider}.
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
   * Registers a plain OAuth 2.0 strategy, for a provider that does not implement OpenID Connect. Prefer `addOIDC`
   * wherever a provider supports it.
   */
  addOAuth2(name: string, configure: (opts: OAuth2AuthenticationOptionsBuilder) => void): this {
    return this.#register(
      name,
      'oauth',
      oauthKind(() => new OAuth2AuthenticationOptionsBuilder()),
      configure,
    )
  }

  addGithub(name: string, configure: (opts: GithubAuthenticationOptionsBuilder) => void): this {
    return this.#register(
      name,
      'github',
      oauthKind(() => new GithubAuthenticationOptionsBuilder()),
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
   * Enables the bearer refresh-token grant by binding a {@link RefreshTokenService}. Requires a JWT bearer scheme, and
   * a {@link RefreshTokenStore} bound in the container.
   */
  addRefreshTokens(configure: (options: RefreshTokenOptionsBuilder) => void): this {
    this.#refreshConfigure = configure
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    this.#doConfigure(kit)
  }

  /** Builds each declared scheme from the values set in code and the ones from the configuration. */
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

  /** The claim type the roles of the application's own users are read with, however they sign in. */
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

    this.#checkSignIn(defaultScheme)

    // The key each scheme's handler resolves under: the application's own, or one made here for a built handler.
    const keys = new Map<string, InjectionToken<AuthenticationHandler>>()
    for (const [name, keyOrHandler] of this.#schemes) {
      keys.set(
        name,
        isValidKey<AuthenticationHandler>(keyOrHandler)
          ? keyOrHandler
          : token<AuthenticationHandler>(Symbol(`caffeinejs.authentication.scheme.${name}`)),
      )
    }

    for (const [name, keyOrHandler] of this.#schemes) {
      if (!isValidKey<AuthenticationHandler>(keyOrHandler)) {
        kit.container.bind(keys.get(name)!, t =>
          this.#wire(t, keyOrHandler, keys, defaultScheme).lifetime(Scopes.SINGLETON).internal(),
        )
      }
    }

    // The scheme provider carries the resolved options — the default authenticate, challenge and forbid
    // schemes, and the registered names — so binding it is the whole of publishing them.
    const names = [...keys.keys()]
    kit.container.bind(AuthenticationSchemeProvider, t =>
      t
        .toFunction(
          (...handlers: Provider<AuthenticationHandler>[]) =>
            new AuthenticationSchemeProvider(new Map(names.map((name, i) => [name, handlers[i]])), options),
          [...keys.values()].map(key => $i.provide(key)),
        )
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )

    const mapper = this.#mapper
    kit.container.bind(AuthenticationService, t =>
      t
        .toSelf([
          AuthenticationSchemeProvider,
          typeof mapper === 'string' || typeof mapper === 'symbol'
            ? $i.provide(mapper)
            : $i.just(mapper === undefined ? undefined : { get: () => mapper }),
        ])
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )
    kit.container.bind(kAuthSchemeDescriptors, t => t.toValue(this.#descriptors).internal())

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
      kit.container.bind(JWTService, t => t.toValue(preferred[1].service).lifetime(Scopes.SINGLETON))
    }

    if (this.#credentials !== undefined) {
      // The default hasher registers only when nothing else answers to PasswordHasher, so a user-bound one wins
      // whether it was bound before or after this. CredentialsService is a public binding (controllers inject it);
      // it resolves the user-bound UserProvider and the PasswordHasher.
      const options = this.#credentials
      kit.container.bind(PasswordHasher, t =>
        t
          .toClass(ScryptPasswordHasher)
          .lifetime(Scopes.SINGLETON)
          .conditional(c => c.missing(PasswordHasher)),
      )
      kit.container.bind(CredentialsService, t =>
        t.toSelf([UserProvider, PasswordHasher, $i.just(options)]).lifetime(Scopes.SINGLETON),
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

      // Signs with the shared (default) JWTService bound above and persists in the user-bound RefreshTokenStore.
      const options = this.#refresh
      kit.container.bind(RefreshTokenService, t =>
        t.toSelf([JWTService, RefreshTokenStore, $i.just(options)]).lifetime(Scopes.SINGLETON),
      )
    }

    if (this.#oidcHandlers.length > 0) {
      this.#assertOIDCIsolation()

      // Bound only here, so "no OIDC strategy was configured" is expressed as the binding not existing rather
      // than as a flag to read back and check. The first authentication gate to install claims the routes
      // through the ref.
      kit.container.bind(OIDCRoutesRef, t =>
        t
          .toFunction(
            (...handlers: OAuthCallbackHandler[]) =>
              new OIDCRoutesRef({
                handlers: handlers.map(handler => ({ callbackPath: handler.callbackPath, handler })),
              }),
            this.#oidcHandlers.map(
              h => keys.get(h.schemeName)! as InjectionToken<AuthenticationHandler & OAuthCallbackHandler>,
            ),
          )
          .lifetime(Scopes.SINGLETON)
          .internal(),
      )
    }
  }

  /** Binds a built handler with what it needs from the container, handed over through its setters. */
  #wire(
    t: BindingSpec<AuthenticationHandler, InjectionToken<AuthenticationHandler>>,
    handler: AuthenticationHandler,
    keys: ReadonlyMap<string, InjectionToken<AuthenticationHandler>>,
    defaultScheme: string,
  ): BindingSpec<AuthenticationHandler, InjectionToken<AuthenticationHandler>> {
    if (handler instanceof ForwardAuthenticationHandler) {
      return t.toFunction(
        (schemeProvider, service) => {
          handler.setSchemeProvider(schemeProvider)
          handler.setService(service)
          return handler
        },
        [AuthenticationSchemeProvider, AuthenticationService],
      )
    }

    if (handler instanceof OpaqueTokenAuthenticationHandler) {
      const store = handler.options.store ?? OpaqueTokenStore
      return t.toFunction(
        provider => {
          handler.setStore(provider)
          return handler
        },
        [isValidKey<OpaqueTokenStore>(store) ? $i.provide(store) : $i.just({ get: () => store })],
      )
    }

    // Durable remember-me needs a server-side token store, and a user provider to reload the user on refresh.
    if (handler instanceof CookieAuthenticationHandler) {
      const { rememberMe, validatePrincipal } = handler.options
      const validatorKey = isPlainFunction(validatePrincipal) ? undefined : validatePrincipal

      if (rememberMe || validatorKey !== undefined) {
        return t.toFunction(
          (store, users, validator) => {
            if (store !== undefined && users !== undefined) {
              handler.setRememberDeps(store, users, this.#localRoleClaimType())
            }
            if (validator !== undefined) {
              handler.setPrincipalValidator(validator)
            }
            return handler
          },
          [
            rememberMe ? $i.provide(RememberMeTokenStore) : $i.just(undefined),
            rememberMe ? $i.provide(UserProvider) : $i.just(undefined),
            validatorKey === undefined ? $i.just(undefined) : $i.provide(validatorKey),
          ],
        )
      }
    }

    if (handler instanceof RemoteAuthenticationHandler) {
      const scheme = handler.options.signInScheme ?? defaultScheme
      return t.toFunction(
        (service, target, users) => {
          handler.setSignIn(service, scheme, target)
          // A strategy that signs in the application's own users reads their roles the way password sign-in does.
          if (users !== undefined) {
            handler.setUserProvider(users, this.#localRoleClaimType())
          }
          return handler
        },
        [
          AuthenticationService,
          $i.provide(keys.get(scheme)!),
          handler.options.localUsers ? $i.provide(UserProvider) : $i.just(undefined),
        ],
      )
    }

    return t.toValue(handler)
  }

  /**
   * Refuses an OAuth-family strategy whose sign-in scheme cannot keep its session, and describes the strategy by that
   * scheme's credential.
   *
   * @throws ErrAuthSchemeNotFound when the sign-in scheme is not registered.
   * @throws ErrAuthConfiguration when the sign-in scheme forwards or keeps no session, or when the strategy saves
   *   tokens and its cookie sign-in scheme has no session store.
   */
  #checkSignIn(defaultScheme: string): void {
    for (const [strategyName, strategy] of this.#schemes) {
      if (!(strategy instanceof RemoteAuthenticationHandler)) {
        continue
      }

      const name = strategy.options.signInScheme ?? defaultScheme
      if (!this.#schemes.has(name)) {
        throw new ErrAuthSchemeNotFound(name, [...this.#schemes.keys()])
      }

      const target = this.#schemes.get(name)
      // A scheme registered by container key cannot be looked at yet: the strategy checks it on first use.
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

      // The strategy's credential is its sign-in scheme's; how one is obtained rides along. A sign-in scheme that
      // says nothing of itself still leaves a cookie credential, so a gate refuses a server whose cookies are off.
      this.#describe(strategyName, {
        ...(this.#descriptors.get(name) ?? { kind: 'apiKey', in: 'cookie' }),
        ...this.#obtainedBy.get(strategyName),
      })
    }
  }

  /** Refuses OAuth-family strategies that share a callback or a sign-in path. */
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

  /** Refuses two schemes writing cookies of one name, since each would overwrite the other's. */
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

/** Stands in for an omitted options callback: the scheme runs on its own defaults plus whatever is configured. */
function noOptions(): void {
  // Nothing to set.
}

/** Drops the keys whose value is `undefined`, which would erase the code value when spread over it. */
function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/** The authorization-code flow of an {@link AuthSchemeDescriptor}, or nothing when either endpoint is unknown. */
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
