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
import type { HookFn, HookName, RequestHookMethods, ServerHookMethods } from './core/lifecycle/lifecycle.js'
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
 * The HTTP application, served on its adapter's runtime, or through {@link fetch} under no adapter. Install features
 * with `.install(...)` in any order, and use plugins with `.use(...)` in the order they must run.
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
   * Where the server is listening, or `undefined` while it is not. Read it to reach an application started on port `0`.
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
   * The listeners {@link listener} and the features added, by name. A listener's `address` is where its routes are
   * served.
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
   * Every route group the application declared, compiled, its listeners' included. What a plugin mounts is not among
   * them.
   *
   * @throws ErrApplicationNotReady before {@link bootstrap} has built them.
   */
  get routeGroups(): IRouteGroup<Context>[] {
    if (!this.started) {
      throw new ErrApplicationNotReady('read the route groups')
    }

    return this.#routeGroups
  }

  /**
   * Sends `request` to the application's own server without a socket: see {@link IServer.request}. Bound to the
   * application, so it can be handed on alone.
   *
   * @throws ErrApplicationNotReady before {@link bootstrap} has built the server.
   * @throws ErrApplicationClosed once {@link close} has torn the server down.
   */
  readonly request = async (request: Request | string | URL, options?: RequestInit): Promise<Response> =>
    this.#ownServer().request(request, options)

  /**
   * Answers `request` as a fetch runtime calls it: `export default { fetch: app.fetch }`. Call {@link run} first:
   * features that take in work, such as Kafka, start only then.
   *
   * @throws ErrApplicationNotReady before {@link bootstrap} has built the server.
   * @throws ErrApplicationClosed under an adapter that listens, once {@link close} has torn the server down.
   */
  readonly fetch = (request: Request, ...runtime: unknown[]): Response | Promise<Response> =>
    this.#ownServer().fetch(request, ...runtime)

  /**
   * Adds a plugin, or the plugin a container key is bound to, to the application's own server. Plugins and `on…` hooks
   * run in the order they are added, and a plugin used twice runs twice.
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
   * It may return a function the rest of the request runs in: see {@link RequestHookMethods.onRequest}.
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
   * Adds a hook that runs when a request ends before its answer has left whole, in place of `onResponse`. The handler
   * may still be running: release what a request holds in `onRequestEnd`.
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
   * Adds a synchronous hook that runs for every request as soon as its context exists. Use its `ctx`: nothing
   * request-scoped can be injected yet.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  onContext(fn: HookFn<'onContext', C>): this {
    return this.#hook('onContext', fn)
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
   * Adds a listener: a server on its own port, serving only the routers mounted on it and the controllers bound to it
   * with `@BindTo(name)`. No plugin or hook of the application's own server covers it, authentication included.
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
   * Installs authorization when the application installed authentication without it, so a protected route has a default
   * policy.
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
   * Configures the application's own server with what `configure` returns: the server's settings and what its adapter
   * takes. Several calls merge section by section, a later one winning.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  server(configure: ServerConfigurer<AdapterSettings<A>, C>): this {
    this.assertConfigurable()
    this.#own.server.push(configure as ServerConfigurer<object, C>)
    return this
  }

  /**
   * Hands `callback` the server the adapter built, to configure it: before it listens under `node()`, once it has
   * started under `bun()`. Only the application's own server is handed over, never a listener's.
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
   * Serves the application under `basePath`, for one behind a proxy that forwards a path prefix. Routes stay declared
   * as if served from the root, and `undefined`, `''` or `'/'` means no base path.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   * @throws ErrConfiguration from {@link bootstrap}, when the base path is not made of path segments only.
   */
  basePath(basePath: string | BasePathConfigurer<C>): this {
    this.assertConfigurable()
    this.#own.basePath = typeof basePath === 'string' ? () => basePath : basePath
    return this
  }

  /**
   * Sets the provider of correlation IDs, `ctx.req.id`, for every server of the application. The default one gives
   * random UUIDs.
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
   * Configures the cookies of every server: the secret or the signer, the defaults, and whether cookies are on at all.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  cookie(configure: FeatureConfigurer<CookieBuilder<C>, C>): this {
    this.assertConfigurable()
    this.#cookieBuilder[kAddConfigurer](configure)
    return this
  }

  /**
   * Names the application's global error handlers. A `@Catch` class renders errors application-wide only once it is
   * named here.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  errorHandling(configure: FeatureConfigurer<ErrorHandlingBuilder<C>, C>): this {
    this.assertConfigurable()
    this.#errorHandling[kAddConfigurer](configure)
    return this
  }

  /**
   * Mounts routers on the application's own server. The application comes back with their routes in its type, for
   * `RoutesOf<typeof app>`.
   *
   * @throws ErrConfiguration once the application has built its routes.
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
   * Readies the application if needed and starts its servers. `options` are laid over the `listen` settings of its own
   * server, and never reach a listener.
   *
   * @throws ErrApplicationRunning when `run()` or {@link runHosted} has already been called.
   * @throws ErrApplicationClosed once {@link close} has been called.
   */
  override run(options?: AdapterListen<A>): Promise<RunInfoOf<A>> {
    // The first call's: a second one is refused, and must not change what the first listens with while it boots.
    this.#run ??= { hosted: false, options: options as object | undefined }
    // runInfo() is overridden, so what base run() resolves to carries the address of a server that listens.
    return super.run() as Promise<RunInfoOf<A>>
  }

  /**
   * Runs the application without listening, for one its host serves, such as Watt: the features run, and the host
   * serves {@link instance}. No {@link listener} opens its port.
   *
   * @throws ErrConfiguration under an adapter that has no server before it listens, such as `bun()`.
   * @throws ErrApplicationRunning when {@link run} or `runHosted()` has already been called.
   * @throws ErrApplicationClosed once {@link close} has been called.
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
 * Creates the HTTP application, served by its adapter once `run()` is called, or through `app.fetch` under none. To
 * name `TConfig`, name the adapter too: `createWebApplication<AppConfig, NodeAdapter>({ config, adapter: node() })`.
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

/** Where routes come from: the controllers, and what each server in `definitions` has mounted. */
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
