import {
  Application,
  ErrApplicationNotReady,
  kAddConfigurer,
  type ApplicationOptions,
  type FeatureConfigurer,
  type RunInfo,
} from '@caffeinejs/application'
import type { ContextKey, NamedToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { CookieBuilder } from './core/cookie/cookie.js'
import { resolveCorrelationIDProvider, type CorrelationIDSource } from './core/correlation/correlation.js'
import { ErrConfiguration } from './core/error/common.js'
import { ErrorHandlingBuilder } from './core/error/error.js'
import { hookPlugin } from './core/lifecycle/batch.js'
import type {
  HookFn,
  HookName,
  RequestHookMethods,
  ServerHookMethods,
  ServerHooks,
} from './core/lifecycle/lifecycle.js'
import { Listeners, type HTTPFeatureConfigureKit, type ListenerConfigurer } from './core/listener/listener.js'
import { listenerServers } from './core/listener/servers.js'
import { ControllerRouteSource } from './core/routing/decorated.js'
import { buildRouting, RouteRegistry, type RouteSource } from './core/routing/index.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import { FluentRouteSource } from './core/routing/programmatic/source.js'
import type { RoutesOf } from './core/routing/programmatic/types.js'
import type { IRouteGroup } from './core/routing/route.js'
import type { BodyMode } from './core/routing/spec.js'
import { AuthorizationBuilder } from './core/security/authz/index.js'
import type {
  BodyOf,
  BodyParserMethods,
  BodyParserArgs,
  BodyParserSource,
  BodyParserType,
} from './core/server/body_parser.js'
import type { Context } from './core/server/context.js'
import { configurationError, USE_ADAPTER } from './core/server/error.js'
import {
  bindContext,
  fetchAdapter,
  isServerAdapter,
  kHosting,
  type AnyServerAdapter,
  type FetchAdapter,
  type HostedServer,
  type AdapterInstance,
  type AdapterListen,
  type AdapterSettings,
} from './core/server/hosting.js'
import type { HTTPPlugin, HTTPSetupContext } from './plugin.js'
import type { IServer, ServerAddress, ServerConfigurer, ServerCustomizer } from './server.js'
import { ServerDefinition, type BasePathConfigurer } from './server_definition.js'
import { ServerSet } from './servers.js'

/** {@link RunInfo} widened with where the HTTP server bound. */
export interface WebRunInfo extends RunInfo {
  /** Where the server is listening, from {@link WebApplication.address}. */
  readonly address: ServerAddress
}

/**
 * What `run()` resolves to: with the address under an adapter that listens, without it under none, and with it
 * optional when the adapter is not known, as on a bare `WebApplication`.
 */
export type RunInfoOf<A extends AnyServerAdapter> = [AdapterListen<A>] extends [never]
  ? RunInfo
  : unknown extends AdapterListen<A>
    ? RunInfo & { readonly address?: ServerAddress }
    : WebRunInfo

export interface WebApplicationOptions<
  TConfig = unknown,
  A extends AnyServerAdapter = FetchAdapter,
> extends ApplicationOptions<TConfig> {
  /**
   * What serves the application: `node()` from `@caffeinejs/http-node`, `bun()` from `@caffeinejs/http-bun`. Unset:
   * none, and the runtime is handed {@link WebApplication.fetch}.
   */
  adapter?: A
}

/**
 * The HTTP application: an {@link Application} whose lifecycle steps build, start and tear down its servers, on the
 * runtime its adapter serves: `createWebApplication({ adapter: node() })`. Under no adapter it answers through
 * {@link fetch}. `setup()` builds routing and the servers; `start()` starts them, unless a host serves the
 * application; `stop()` tears them down.
 * `Application` handles the container, features, and lifecycle hooks.
 *
 * Configures fluently, and is itself the running instance — there is no separate builder. Features (container
 * binders) are installed with `.install(...)`, in any order; server plugins are used with `.use(...)`, in the order
 * that matters:
 *
 * ```ts
 * createWebApplication()
 *   .install(Authentication(auth => auth.addJWTBearer(b => b.secret(SECRET))))
 *   .use(authentication())
 *   .use(staticFiles(s => s.serve('public')))
 * ```
 */
export class WebApplication<ROUTES = never, DEPS = never, C = unknown, A extends AnyServerAdapter = AnyServerAdapter>
  extends Application<C>
  implements
    IServer<AdapterInstance<A>>,
    RequestHookMethods<Record<never, never>, C>,
    ServerHookMethods<C>,
    BodyParserMethods
{
  /** Phantom — names the routes mounted on this application, for `RoutesOf`. Never assigned, never read. */
  declare readonly __routes?: ROUTES

  /** Phantom — names what the mounted routers injected, for `DepsOf`. Never assigned, never read. */
  declare readonly __deps?: DEPS

  /** What serves every server of the application. */
  readonly #adapter: AnyServerAdapter
  /** What `.serverCallback(...)` registered, in call order. */
  readonly #customizers: ServerCustomizer<C, never>[] = []
  /** What the first `run(options)` or `runHosted()` asked for, read as the servers start. */
  #run: { readonly hosted: boolean; readonly options: object | undefined } | undefined
  /** The slot every engine sets in each request's frame, read by the request-scoped `IContext` binding. */
  readonly #contextKey: ContextKey<Context>
  /** What the application's own server is built from: what its fluent methods registered. */
  readonly #own = new ServerDefinition<C>()
  /** Every server, the application's own first, once {@link setup} has read them. */
  #servers: ServerSet | undefined
  /** What {@link listener} and the features added, in that order of calls. */
  readonly #listeners = new Listeners<C>()
  /** The listeners, once {@link setup} has built them. */
  #listenerServers: ReadonlyMap<string, IServer> | undefined
  /** What `.correlationID(...)` set; the last call wins. */
  #correlationID: CorrelationIDSource | undefined
  #routeGroups: IRouteGroup<Context>[] = []
  #built = false
  /** Every server's routes, filled as each is built. */
  readonly #registry = new RouteRegistry()

  // Held as fields: `.errorHandling(...)` and `.cookie(...)` hand their callbacks to the instances installed below.
  readonly #errorHandling = new ErrorHandlingBuilder<C>()
  readonly #cookieBuilder = new CookieBuilder<C>()

  /** @throws ErrConfiguration when `adapter` is not a server adapter. */
  constructor(options: WebApplicationOptions<C, A> = {}) {
    super(options)

    if (options.adapter !== undefined && !isServerAdapter(options.adapter)) {
      throw configurationError(
        'Cannot create the application: "adapter" is not a server adapter',
        USE_ADAPTER,
        'Install @caffeinejs/http and @caffeinejs/http-node or @caffeinejs/http-bun at the same exact version, so both load one copy of @caffeinejs/http',
        'Leave adapter out to answer through app.fetch',
      )
    }

    this.#adapter = options.adapter ?? fetchAdapter

    // Installed unconditionally, so their names are dedupe-protected and `hasFeature` answers for them. The
    // order here is configure order only: each binds what its server half runs on, and the engine installs those
    // halves ahead of everything `.use(...)` registers, error handling first, then cookies. Cookies are read lazily,
    // so no plugin that reads one has an order to get right, and the cookie writer's `onSend` hook leads every
    // later plugin's.
    this.install(this.#errorHandling)
    this.install(this.#cookieBuilder)

    // Graceful shutdown is `Application`'s own unconditional feature — inherited, not duplicated here.

    this.#contextKey = bindContext(this.container)
    this.container.bind(RouteRegistry, t => t.toValue(this.#registry).internal())
  }

  /**
   * Where the server is listening, or `undefined` until {@link run}, or the host after {@link runHosted}, has bound a
   * socket. Reports what the socket actually got, so it is the way to reach an application started on port `0`.
   */
  get address(): ServerAddress | undefined {
    return this.#servers?.own?.address
  }

  /**
   * What serves the application's own server on its runtime: Node's server under `node()`, Bun's under `bun()` once
   * `run()` has started it, `undefined` under no adapter.
   *
   * @throws ErrApplicationNotReady before {@link bootstrap} has built the server.
   */
  get instance(): AdapterInstance<A> {
    // The server came from this application's own adapter, whose instance is `AdapterInstance<A>`.
    return this.#ownServer().instance as AdapterInstance<A>
  }

  /**
   * The listeners {@link listener} and the features added, by name and in the order they were added: empty when none
   * was. Each one's `address` is where to point a client at its routes, and its `instance` what serves them.
   *
   * @throws ErrApplicationNotReady before {@link bootstrap} has built them.
   */
  get listeners(): ReadonlyMap<string, IServer<AdapterInstance<A>>> {
    if (this.#listenerServers === undefined) {
      throw new ErrApplicationNotReady('reach the listeners')
    }

    // Every listener came from this application's own adapter.
    return this.#listenerServers as ReadonlyMap<string, IServer<AdapterInstance<A>>>
  }

  /**
   * Every route group the application declared, compiled, whichever server serves it: the mounted routers' and the
   * controllers'. What a plugin adds, with `context.server.mount(...)` or `$route`, is not among them.
   *
   * @throws ErrApplicationNotReady before {@link ready} has built them.
   */
  get routeGroups(): IRouteGroup<Context>[] {
    if (!this.started) {
      throw new ErrApplicationNotReady('read the route groups')
    }

    return this.#routeGroups
  }

  /**
   * Sends `request` to the application's own server, as {@link IServer.request} describes. Bound to the application,
   * so it can be handed on alone.
   *
   * While {@link close} drains, it is answered 503, unless `return503OnClosing` is `false`; once the server is torn
   * down, it rejects.
   *
   * @throws ErrApplicationNotReady before {@link ready} has built the server.
   * @throws ErrApplicationClosed once {@link close} has torn the server down.
   */
  readonly request = async (request: Request | string | URL, options?: RequestInit): Promise<Response> =>
    this.#ownServer().request(request, options)

  /**
   * Answers `request` as the application's own server does, as {@link IServer.fetch} describes: what a fetch runtime
   * is handed, `export default { fetch: app.fetch }`. Bound to the application, so it can be handed on alone.
   *
   * Under an adapter that listens, `fetch` is {@link request}, and rejects as it does once the server is torn down.
   * Under no adapter it keeps answering 503.
   *
   * Features that take in work, such as Kafka, start only when {@link run} or {@link runHosted} is called. Under no
   * adapter `run()` opens no socket: call it before handing `fetch` to the runtime.
   *
   * @throws ErrApplicationNotReady before {@link bootstrap} has built the server.
   * @throws ErrApplicationClosed under an adapter that listens, once {@link close} has torn the server down.
   */
  readonly fetch = (request: Request, ...runtime: unknown[]): Response | Promise<Response> =>
    this.#ownServer().fetch(request, ...runtime)

  /**
   * Adds a plugin, or the plugin a container key is bound to, to the application's own server. Everything `use` and the
   * `on…` methods add runs in the order these calls are written, at each hook point, after the framework's own head
   * slots (error handling, cookies).
   *
   * A plugin is a function run once at start-up with the setup context. A key is resolved by the container then, and
   * carries no arguments: a package's plugin takes its settings at the call, `use(csrf(c => ...))`. A key is typed with
   * the application's configuration, as the plugin it is bound to is.
   *
   * ```ts
   * const kAuditPlugin = token<HTTPPlugin<AppConfig>>('audit')
   *
   * app.use(authentication())
   * app.use(kAuditPlugin)
   * ```
   *
   * Nothing is deduplicated: used twice, a plugin runs twice. A feature is not a plugin: install it with
   * {@link Application.install}.
   *
   * It covers the application's own server alone. A listener has its own: `.listener(name, l => l.use(...))`.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  use(plugin: HTTPPlugin<C> | NamedToken<HTTPPlugin<C>>): this {
    this.assertConfigurable()
    this.#own.uses.add(plugin)
    return this
  }

  /**
   * Adds a parser for request bodies of `type` to the application's own server: see
   * {@link BodyParserMethods.bodyParser}. A listener has its own: `.listener(name, l => l.bodyParser(...))`.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  bodyParser<M extends BodyMode = 'buffer'>(
    type: BodyParserType,
    parser: BodyParserSource<BodyOf<M>>,
    ...options: BodyParserArgs<M>
  ): this {
    return this.use(({ server }) => {
      server.bodyParser<M>(type, parser, ...options)
    })
  }

  /**
   * Removes the parser the application's own server has for each `type`: see
   * {@link BodyParserMethods.removeBodyParser}.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  removeBodyParser(type: BodyParserType): this {
    return this.use(({ server }) => {
      server.removeBodyParser(type)
    })
  }

  /**
   * Removes every parser of the application's own server: see {@link BodyParserMethods.removeAllBodyParsers}.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  removeAllBodyParsers(): this {
    return this.use(({ server }) => {
      server.removeAllBodyParsers()
    })
  }

  /**
   * Adds a hook that runs once the request is routed, for a request no route matched too, with `ctx.route` undefined.
   * Like every `on…` method, it adds to the application's own server, at its place among the `.use(...)` calls: a
   * request hook covers every route the server serves, and a server hook runs at its point, `wrap` for every
   * request as soon as its context exists, `onRoute` once for each route, `onReady`, `onListen`, `onBeforeClose` and `onClose` once. A listener takes its own, `.listener(name, l => l.onRequest(...))`. A hook
   * runs at its point, answers with `ctx.body(...)`, and fails by throwing. This one may also return a function the rest
   * of the request runs in: see {@link RequestHookMethods.onRequest}.
   *
   * ```ts
   * // With `started: number` declared on ContextVariableMap.
   * createWebApplication()
   *   .onRequest(ctx => { ctx.vars.set('started', performance.now()) })
   *   .onResponse(ctx => metrics.observe(ctx))
   *   .onReady(({ logger }) => logger.info('ready'))
   * ```
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onRequest(fn: HookFn<'onRequest', C>): this {
    return this.#hook('onRequest', fn)
  }

  /**
   * Adds a hook to the application's own server that runs once the body is read, before the request is validated,
   * and may replace the body with what it returns.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onBeforeValidation(fn: HookFn<'onBeforeValidation', C>): this {
    return this.#hook('onBeforeValidation', fn)
  }

  /**
   * Adds a hook to the application's own server that runs right before the handler, once the request is validated.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onBeforeHandler(fn: HookFn<'onBeforeHandler', C>): this {
    return this.#hook('onBeforeHandler', fn)
  }

  /**
   * Adds a hook to the application's own server that runs right before a value is written as JSON, whoever answered
   * with it, and may replace that value with what it returns.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onBeforeSerialization(fn: HookFn<'onBeforeSerialization', C>): this {
    return this.#hook('onBeforeSerialization', fn)
  }

  /**
   * Adds a hook to the application's own server that runs before the answer goes out, and may replace its body.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onSend(fn: HookFn<'onSend', C>): this {
    return this.#hook('onSend', fn)
  }

  /**
   * Adds a hook to the application's own server that runs once the answer has left. It does not run for an aborted
   * request.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onResponse(fn: HookFn<'onResponse', C>): this {
    return this.#hook('onResponse', fn)
  }

  /**
   * Adds a hook to the application's own server that observes a failure, and cannot handle it. Answer a failure with
   * {@link errorHandling}.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onError(fn: HookFn<'onError', C>): this {
    return this.#hook('onError', fn)
  }

  /**
   * Adds a hook to the application's own server that runs when a request ends before its answer has left whole, in
   * place of `onResponse`. It runs at once, while the handler or an `onRequest` hook may still run: release what a
   * request holds in `onRequestEnd`.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onRequestAborted(fn: HookFn<'onRequestAborted', C>): this {
    return this.#hook('onRequestAborted', fn)
  }

  /**
   * Adds a hook to the application's own server that runs last for every request, after `onResponse` or
   * `onRequestAborted`. A handler that timed out, answered early or was cut may still be running.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onRequestEnd(fn: HookFn<'onRequestEnd', C>): this {
    return this.#hook('onRequestEnd', fn)
  }

  /**
   * Adds a synchronous hook to the application's own server that runs once for each route, before it serves.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onRoute(fn: HookFn<'onRoute', C>): this {
    return this.#hook('onRoute', fn)
  }

  /**
   * Adds a synchronous function to the application's own server that runs for every request as soon as its context exists,
   * and returns what the whole request runs in: guards, hooks, handler, answer and error handlers. See
   * {@link ServerHooks.wrap}.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  wrap(fn: HookFn<'wrap', C>): this {
    return this.#hook('wrap', fn)
  }

  /**
   * Adds a hook to the application's own server that runs once it is built, before it serves a request.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onReady(fn: HookFn<'onReady', C>): this {
    return this.#hook('onReady', fn)
  }

  /**
   * Adds a hook that runs in the background once the servers listen: see {@link ServerHookMethods.onListen}.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onListen(fn: HookFn<'onListen', C>): this {
    return this.#hook('onListen', fn)
  }

  /**
   * Adds a hook to the application's own server that runs once when it begins to close, while requests in flight
   * still run: see {@link ServerHookMethods.onBeforeClose}.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onBeforeClose(fn: HookFn<'onBeforeClose', C>): this {
    return this.#hook('onBeforeClose', fn)
  }

  /**
   * Adds a hook to the application's own server that runs once it has stopped serving and answered every request in
   * flight.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onClose(fn: HookFn<'onClose', C>): this {
    return this.#hook('onClose', fn)
  }

  /**
   * Adds a listener: a server of its own, on its own port, serving the routers mounted on it with `l.mount(...)` and
   * the controllers bound to it with `@BindTo(name)`, and nothing else. It starts after the application's own server
   * and closes after it.
   *
   * The name is taken at once. `configure` runs at start-up, once the container has initialized, with the builder
   * and the setup context, so it reads the configuration:
   *
   * ```ts
   * createWebApplication({ config })
   *   .listener('admin', (l, { config }) =>
   *     l
   *       .server(() => ({ bodyLimit: config.app.adminBodyLimit }))
   *       .use(healthProbes())
   *       .mount(new Router('/jobs').get('/', () => listJobs())),
   *   )
   * ```
   *
   * Under no adapter there is no socket: the runtime serves each listener's `app.listeners.get(name).fetch` itself. A
   * feature adds one from its configure step with `listenersOf(kit).add(name, configure)`.
   *
   * @throws ErrConfiguration when a listener of that name is already added.
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  listener(name: string, configure?: ListenerConfigurer<C, AdapterSettings<A>>): this {
    this.assertConfigurable()
    this.#listeners.add(name, configure as ListenerConfigurer<C, object> | undefined)
    return this
  }

  /**
   * Auto-installs authorization when authentication was installed and `Authorization(...)` never was — so a
   * protected route still gets a default policy — after the {@link bootstrap} callback and before the base
   * class captures the feature list. Neither installed means authorization stays off, by design.
   */
  protected override beforeConfigure(): void {
    if (this.hasFeature('auth') && !this.hasFeature('authz')) {
      this.install(new AuthorizationBuilder())
    }
  }

  /** The base kit, and the listener list a feature adds to through `listenersOf(kit)`. */
  protected override configureKit(): HTTPFeatureConfigureKit {
    return { ...super.configureKit(), listeners: this.#listeners as Listeners }
  }

  /**
   * Configures the server the application builds at {@link ready}: its own. A listener takes its settings from
   * `.listener(name, l => l.server(...))`.
   *
   * `configure` resolves against the setup context and returns the application's settings, and
   * what its adapter takes besides: under `node()`, `listen` and Node's `http`, `https` or `http2` options.
   *
   * Calls accumulate: the settings shallow-merge section by section in call order. A configuration node handed
   * over as a section is copied, never mutated.
   *
   * ```ts
   * .server(({ config }) => ({ bodyLimit: config.app.bodyLimit, handlerTimeout: 30 * Second }))
   * ```
   *
   * @throws ErrApplicationStarted when {@link ready} has already started.
   */
  server(configure: ServerConfigurer<AdapterSettings<A>, C>): this {
    this.assertConfigurable()
    this.#own.server.push(configure as ServerConfigurer<object, C>)
    return this
  }

  /**
   * Hands `callback` the setup context, so the application's configuration, and then the server its adapter built, to
   * configure it: under `node()` right after it is constructed and before it listens; under `bun()` right after
   * `Bun.serve` started it, since Bun builds and listens in one call. The application's own server alone, never a
   * listener's. Calls accumulate and run in call order; a failure fails start-up and closes the server.
   *
   * ```ts
   * .serverCallback(({ config }, server) => {
   *   server.setTimeout(config.app.socketTimeout)
   * })
   * ```
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   * @throws ErrConfiguration under no adapter, which builds no server.
   */
  serverCallback(
    callback: [AdapterInstance<A>] extends [undefined] ? never : ServerCustomizer<C, NonNullable<AdapterInstance<A>>>,
  ): this {
    this.assertConfigurable()

    if (this.#adapter === fetchAdapter) {
      throw configurationError(
        'Cannot call serverCallback: the application has no adapter, so no server to hand over',
        USE_ADAPTER,
        'Remove the serverCallback call',
      )
    }

    this.#customizers.push(callback as ServerCustomizer<C, never>)
    return this
  }

  /**
   * Serves the whole application under `basePath`, for one placed behind a gateway or a proxy that forwards a
   * path prefix with the request. A listener is served from its root.
   *
   * The server takes the base off a request's path before routing, so everything the application declares stays
   * written as if it were served from the root: routes from any source, plugin routes such as the health probes, and
   * fallback-policy exceptions. `ctx.req.path` is that path, `ctx.req.url` that path with
   * its query, and `ctx.req.basePath` is what was taken off. The redirects this package builds — a sign-in challenge,
   * its return URL, a denied access — add the base back; one a handler builds itself writes
   * `ctx.req.basePath + '/somewhere'`.
   *
   * A request without the base is routed as it is, and its `ctx.req.basePath` is `''`. The base must end on a
   * segment boundary (`/api` matches `/api/pets`, never `/apix`) and is compared with the path as sent:
   * case-sensitively, and percent-encoded.
   *
   * `basePath` may be a callback, resolved once at {@link ready} against the same context `.server(...)` gets.
   * Resolving to `undefined`, `''` or `'/'` means no base path. The last call wins.
   *
   * ```ts
   * .basePath('/api')
   * .basePath(({ config }) => config.app.basePath)
   * ```
   *
   * @throws ErrApplicationStarted when {@link ready} has already started.
   * @throws ErrConfiguration from {@link ready}, when the base path starts with "//" or "/\" once rooted, or holds a
   *   control character.
   */
  basePath(basePath: string | BasePathConfigurer<C>): this {
    this.assertConfigurable()
    this.#own.basePath = typeof basePath === 'string' ? () => basePath : basePath
    return this
  }

  /**
   * Sets what gives each request its correlation ID, `ctx.req.id`: the ID its problems and the framework's log
   * lines about it carry. One provider serves every server of the application, its listeners included. Unset, an
   * ID is a random UUID.
   *
   * Takes a function, a {@link CorrelationIDProvider}, or the container key of one, resolved once at
   * {@link bootstrap}. A class given as a key extends `CorrelationIDProvider`: any other function is called as the
   * provider.
   *
   * ```ts
   * .correlationID(ctx => ctx.req.header('traceparent')?.split('-')[1] ?? crypto.randomUUID())
   * .correlationID(TenantCorrelationIDProvider)
   * ```
   *
   * The provider runs on the first read of `ctx.req.id`, and what it throws reaches that read. It never reads
   * `ctx.req.id` itself. A server takes the ID from the header its `requestIDHeader` names instead, when the request
   * carries a non-empty one. The last call wins.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   * @throws ErrNoResolutionForKey from {@link bootstrap}, when nothing is bound to the key.
   */
  correlationID(provider: CorrelationIDSource): this {
    this.assertConfigurable()
    this.#correlationID = provider
    return this
  }

  /**
   * Configures the cookies every application gets: the secret or the signer signed cookies use, the defaults every
   * cookie starts from, and whether servers handle cookies at all. The feature is registered either way, so this
   * only overrides the defaults — and it is registered ahead of every plugin, so where in the chain the call is
   * written makes no difference.
   *
   * ```ts
   * .cookie((k, { config }) => k.config(config.app.cookie))
   * .cookie(k => k.secret([current, previous]))   // rotation: the first signs, either verifies
   * .cookie(k => k.signer(MyCookieSigner))        // a container key, resolved as each server starts
   * ```
   *
   * @throws ErrApplicationStarted when {@link ready} has already started.
   */
  cookie(configure: FeatureConfigurer<CookieBuilder<C>, C>): this {
    this.assertConfigurable()
    this.#cookieBuilder[kAddConfigurer](configure)
    return this
  }

  /**
   * Enrols the application's global error handlers. The feature is registered either way and installs ahead of
   * every plugin, so where in the chain the call is written makes no difference, and an application that never
   * calls it still renders a thrown `ErrHTTP` as an RFC 9457 problem, in the format the request's `Accept` asks for.
   *
   * A `@Catch` class renders errors application-wide only once it is named here. One nobody names stays bound
   * in the container, reachable through `@CatchWith` on a controller or route.
   *
   * ```ts
   * .errorHandling(e => e.globalHandlers(HTTPErrorHandler, FallbackErrorHandler))
   * ```
   *
   * @throws ErrApplicationStarted when {@link ready} has already started.
   */
  errorHandling(configure: FeatureConfigurer<ErrorHandlingBuilder<C>, C>): this {
    this.assertConfigurable()
    this.#errorHandling[kAddConfigurer](configure)
    return this
  }

  /**
   * Mounts programmatic routers, whose routes are then compiled and registered exactly like a controller's.
   *
   * Routing is built once, during start-up, so this has to be called before the application is ready.
   *
   * ```ts
   * app.mount(pets, orders)
   * await app.bootstrap()
   * ```
   *
   * The application comes back carrying the mounted routers' routes in its type, so `RoutesOf<typeof app>` is the
   * whole surface a generated client calls on the application's own server.
   */
  mount<const RS extends ReadonlyArray<AnyRouter>>(
    ...routers: RS
  ): WebApplication<ROUTES | RoutesOf<RS[number]>, DEPS | NonNullable<RS[number]['__deps']>, C, A>
  mount(...routers: AnyRouter[]): this {
    if (this.#built) {
      throw new ErrConfiguration(
        errMessage('Cannot mount a router: routing has already been built')
          .solutions(
            'Call "mount()" before the application is started',
            'From a plugin, mount it on the server the plugin registers on: "context.server.mount(...)"',
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    this.#own.routers.push(...routers)

    return this
  }

  /**
   * Readies the application if needed and starts its servers. Under an adapter that listens, `options` merges over the
   * `listen` that `.server(...)` returned, these winning key by key, and resolves with where it listens; each listener
   * starts after it, on its own settings alone. Under an adapter that does not listen, it takes no options.
   *
   * Runs once: a second call is refused rather than joined, since it would otherwise lose its listen options.
   *
   * @throws ErrApplicationRunning when `run()` or {@link runHosted} has already been called, whatever became of that
   *   call.
   * @throws ErrApplicationClosed once {@link close} has been called, including while `run()` was still booting or
   *   running the features.
   */
  override run(options?: AdapterListen<A>): Promise<RunInfoOf<A>> {
    // The first call's: a second one is refused, and must not change what the first listens with while it boots.
    this.#run ??= { hosted: false, options: options as object | undefined }
    // runInfo() is overridden, so what base run() resolves to carries the address of a server that listens.
    return super.run() as Promise<RunInfoOf<A>>
  }

  /**
   * Runs the application without listening, for one its host serves, such as Watt in factory mode: the rest is what
   * {@link run} does. Features such as Kafka take in work, and the application is marked started and accepting traffic.
   *
   * It opens no socket: the host serves {@link instance}, by listening on it or by handing it requests in process. A
   * host that cannot calls {@link close}, since the features already run. No {@link listener} opens its port, one a
   * feature added included. Under no adapter, it is `run()`.
   *
   * ```ts
   * export async function create() {
   *   await app.runHosted()
   *   return app.instance
   * }
   * ```
   *
   * Runs once, and in place of `run()`.
   *
   * @throws ErrConfiguration under an adapter that has no server before it listens, such as `bun()`. Leave the adapter
   *   out, and hand {@link fetch} to the runtime.
   * @throws ErrApplicationRunning when `run()` or `runHosted()` has already been called, whatever became of that call.
   * @throws ErrApplicationClosed once {@link close} has been called, including while it was still booting or running the
   *   features.
   */
  runHosted(): Promise<RunInfo> {
    // The first call's, as in run(): a refused second call must not open or keep closed what the first asked for.
    this.#run ??= { hosted: true, options: undefined }
    return super.run()
  }

  protected override async setup(): Promise<void> {
    // One context for everything built from here on. `log` is the configured logger by now. It has no `server`: each
    // server hands its plugins one of its own, scoped to where they are registered.
    const context: Omit<HTTPSetupContext, 'server'> = {
      container: this.container,
      config: this.configSnapshot,
      store: this.configStore,
      logger: this.log,
      hasFeature: name => this.hasFeature(name),
    }

    // The application's own server first, then each listener.
    const definitions = [this.#own, ...this.#listeners.build(context as Omit<HTTPSetupContext<C>, 'server'>)]

    const routing = buildRouting<Context>(routeSources(definitions), context)
    const servers = new ServerSet(definitions as unknown as ServerDefinition[])
    this.#servers = servers

    // Every declared group compiles here, before any server is built, so a route that cannot compile fails before
    // anything has started; what a plugin mounts compiles as its server is built. Each server serves the routers
    // mounted on it and the controllers bound to it; the application's own, the unbound controllers too.
    this.#routeGroups = servers.select(routing)
    this.#built = true

    await servers.setup({
      context,
      compileRouteGroup: routing.compileRouteGroup,
      registry: this.#registry,
      contextKey: this.#contextKey,
      correlationID: resolveCorrelationIDProvider(this.#correlationID, this.container),
      hosting: settings => this.#adapter[kHosting](settings),
      customize: async (serverContext, instance) => {
        for (const customize of this.#customizers) {
          await customize(serverContext as HTTPSetupContext<C>, instance as never)
        }
      },
    })

    this.#listenerServers = listenerServers(servers.named!)
  }

  protected override async start(): Promise<void> {
    if (this.#run?.hosted === true) {
      if (this.#adapter !== fetchAdapter && this.instance == null) {
        throw configurationError(
          'Cannot run the application for its host: the adapter has no server to hand over before it listens',
          'Call run() instead, and let the adapter listen',
          'Leave adapter out and hand app.fetch to the runtime',
        )
      }
      return
    }

    // The application's own server first: under Watt, the first listen to complete is the one it takes over.
    await this.#servers?.run(this.#run?.options)
  }

  protected override runInfo(): RunInfo & { address?: ServerAddress } {
    // Read once `start()` has resolved: a server that listens has an address until it is torn down, one that does not
    // has none.
    const address = this.address

    return address === undefined ? super.runInfo() : { ...super.runInfo(), address }
  }

  // Tolerates a server that was never built: `close()` runs `drain()` and `stop()` whether or not `bootstrap()` got
  // that far.
  protected override async drain(): Promise<void> {
    await this.#servers?.drain()
  }

  protected override async stop(): Promise<void> {
    const failures = (await this.#servers?.teardown()) ?? []

    if (failures.length === 1) {
      throw failures[0]
    }

    if (failures.length > 1) {
      throw new AggregateError(failures, 'Cannot close every server')
    }
  }

  protected override async forceStop(): Promise<void> {
    await this.#servers?.forceTeardown()
  }

  /** @throws ErrApplicationNotReady before {@link setup} has built the server. */
  #ownServer(): HostedServer {
    const server = this.#servers?.own

    if (server === undefined) {
      throw new ErrApplicationNotReady('reach the server')
    }

    return server
  }

  #hook(name: HookName, fn: HookFn<HookName, C>): this {
    this.assertConfigurable()
    this.#own.uses.add(hookPlugin(name, fn as HookFn<HookName>))
    return this
  }
}

/**
 * Creates the HTTP application, served by the web-standards engine on the runtime its adapter serves, and listening
 * once `run()` is called:
 *
 * ```ts
 * import { node } from '@caffeinejs/http-node'
 *
 * const app = createWebApplication({ config, adapter: node() }).mount(pets)
 * const { address } = await app.run({ port: 3000 })
 * ```
 *
 * Under no adapter it has no socket of its own: hand `app.fetch` to the runtime once it is ready, as
 * `export default { fetch: app.fetch }`. Features that take in work, such as Kafka, start only when `run()` or
 * `runHosted()` is called; without an adapter, `run()` opens no socket. A setting only a listening adapter takes is refused at start-up.
 *
 * The adapter's type is inferred from `adapter`. Naming `TConfig` alone turns that inference off, as naming any type
 * argument does: the application then takes any adapter's settings and types `app.instance` as `unknown`. Name the
 * adapter too for its own types, `createWebApplication<AppConfig, NodeAdapter>({ config, adapter: node() })`.
 */
export function createWebApplication<TConfig = unknown>(
  options?: ApplicationOptions<TConfig> & { readonly adapter?: undefined },
): WebApplication<never, never, TConfig, FetchAdapter>
export function createWebApplication<TConfig = unknown, A extends AnyServerAdapter = AnyServerAdapter>(
  options: ApplicationOptions<TConfig> & { readonly adapter: A },
): WebApplication<never, never, TConfig, A>
export function createWebApplication<TConfig, A extends AnyServerAdapter>(
  options?: WebApplicationOptions<TConfig, A>,
): WebApplication<never, never, TConfig, A> {
  return new WebApplication(options)
}

/**
 * Where routes come from: the controllers, and what each server in `definitions` has mounted. A route declared any
 * way is compiled the same and registered the same.
 */
function routeSources<C>(definitions: readonly ServerDefinition<C>[]): RouteSource<Context>[] {
  return [
    new ControllerRouteSource<Context>(),
    ...definitions.map(
      definition =>
        new FluentRouteSource<Context>(definition.routers, {
          server: definition.name,
          levels: definition.levels,
          parents: definition.parents,
        }),
    ),
  ]
}
