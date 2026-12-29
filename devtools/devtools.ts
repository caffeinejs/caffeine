import {
  FeatureBuilder,
  kFeatureName,
  RunInfoContrib,
  type BootstrapKit,
  type Feature,
  type FeatureConfigureKit,
  type FeatureConfigurer,
} from '@caffeinejs/application'
import type { ConfigStore } from '@caffeinejs/application/config'
import { ApplicationAvailability, ApplicationHealth } from '@caffeinejs/application/health'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import type { Container } from '@caffeinejs/di'
import {
  AuthenticationSchemeProvider,
  authentication,
  ErrHTTPMisdirectedRequest,
  ErrHTTPUnsupportedMediaType,
  kAuthzOpts,
  listenersOf,
  RouteRegistry,
  Router,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type IContext,
  type NodeContextPlatform,
  type RouteAuthzOptions,
} from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

import { configRouter } from './config/config.route.js'
import { ConfigTool, configTool } from './config/config.tool.js'
import { diRouter } from './di/di.route.js'
import { diTool } from './di/di.tool.js'
import { ErrDevToolsConfiguration, ErrDevToolsInProduction } from './errors.js'
import { eventsRouter } from './events/events.route.js'
import { EventsTool, eventsTool } from './events/events.tool.js'
import { healthRouter } from './health/health.route.js'
import { HealthTool, healthTool } from './health/health.tool.js'
import { infoRouter } from './info/info.route.js'
import { InfoTool, infoTool } from './info/info.tool.js'
import { refreshablesRouter } from './refreshables/refreshables.route.js'
import { RefreshablesTool, refreshablesTool } from './refreshables/refreshables.tool.js'
import { routesRouter } from './routes/routes.route.js'
import { RoutesTool, routesTool } from './routes/routes.tool.js'
import { runtimeRouter } from './runtime/runtime.route.js'
import { RuntimeTool, runtimeTool } from './runtime/runtime.tool.js'
import type { ToolInfo } from './tool.js'

/** What the devtools' own server listens on, and where the devtools are served on it. */
export interface DevToolsConfig {
  /** The address the devtools listen on. Default `127.0.0.1`. */
  host: string
  /** `0` for a port the system picks. Default `9090`. */
  port: number
  /** Default `/devtools`. */
  path: string
}

/** What one devtools mount serves, resolved. */
interface DevToolsOptions {
  readonly path: string
  /** What every devtools route requires; `undefined` leaves them to the server's own gate and fallback policy. */
  readonly authorize: RouteAuthzOptions | undefined
  readonly showConfigValues: boolean
  readonly redact: readonly string[]
  readonly allowProduction: boolean
}

/** What `GET /devtools` answers: every tool, with a link to each of its resources. */
export const DevToolsIndexSchema = $t.Object({
  tools: $t.Array(
    $t.Object({
      id: $t.String(),
      title: $t.String(),
      description: $t.String(),
      /** One per resource and method; a path parameter stays in the link as written: `/devtools/di/bindings/:id`. */
      links: $t.Array($t.Object({ method: $t.String(), href: $t.String() })),
    }),
  ),
})

export type DevToolsIndex = InferSchema<typeof DevToolsIndexSchema>

/** The default name of the server `DevTools()` adds. */
export const DEVTOOLS_LISTENER = 'devtools'

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 9090
const DEFAULT_PATH = '/devtools'

const kResolve: unique symbol = Symbol('@caffeinejs/devtools:resolve')

/** Configures what the devtools serve and who may reach them. */
export class DevToolsPluginBuilder {
  #path: string | undefined
  #authorize: RouteAuthzOptions | undefined
  #showConfigValues = false
  readonly #redact: string[] = []
  #allowProduction = false

  /** Where the devtools are served, `/devtools` by default. */
  path(path: string): this {
    this.#path = path
    return this
  }

  /**
   * What every devtools route requires, as `router.authorize(...)` takes it. It needs `Authentication(...)` installed
   * on the application.
   */
  authorize(options: RouteAuthzOptions = {}): this {
    this.#authorize = options
    return this
  }

  /**
   * Shows configuration values, which are left out by default. Name with {@link redact} each secret that neither
   * `$t.Secret` nor its key marks.
   */
  showConfigValues(): this {
    this.#showConfigValues = true
    return this
  }

  /**
   * Masks the configuration values under these dotted paths. `*` stands for one segment and `**` for one or more:
   * `redact('stripe.*', 'db.url')`.
   */
  redact(...paths: string[]): this {
    this.#redact.push(...paths)
    return this
  }

  /**
   * Lets the devtools start in production, which is refused otherwise. Protect them with {@link authorize}, or serve
   * them where only your network reaches.
   */
  allowProduction(): this {
    this.#allowProduction = true
    return this
  }

  /** @internal */
  [kResolve](fallbackPath: string | undefined): DevToolsOptions {
    return {
      path: assertPath(this.#path ?? fallbackPath ?? DEFAULT_PATH),
      authorize: this.#authorize,
      showConfigValues: this.#showConfigValues,
      redact: [...this.#redact],
      allowProduction: this.#allowProduction,
    }
  }
}

/** Configures the devtools and the server of their own they are served on. */
export class DevToolsBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'devtools'

  readonly #options = new DevToolsPluginBuilder()
  #config: Partial<DevToolsConfig> | undefined
  #listener: string | undefined
  #host: string | undefined
  #port: number | undefined
  #resolved: DevToolsOptions | undefined
  #address: { host: string; port: number } | undefined

  /** Takes the settings from the configuration: `d.config(config.app.devtools)`. A fluent setter wins over them. */
  config(config: Partial<DevToolsConfig>): this {
    this.#config = config
    return this
  }

  /**
   * The name of the devtools' server in `app.listeners`, {@link DEVTOOLS_LISTENER} by default. Name it otherwise when
   * the application already has a listener of that name.
   */
  listener(name: string): this {
    this.#listener = name
    return this
  }

  /**
   * The address the devtools' server listens on. Set {@link authorize} when it is not a loopback one: anyone who
   * reaches it reads the devtools.
   */
  host(host: string): this {
    this.#host = host
    return this
  }

  /** The port the devtools' server listens on, `0` for one the system picks. */
  port(port: number): this {
    this.#port = port
    return this
  }

  /** See {@link DevToolsPluginBuilder.path}. */
  path(path: string): this {
    this.#options.path(path)
    return this
  }

  /** See {@link DevToolsPluginBuilder.authorize}. */
  authorize(options: RouteAuthzOptions = {}): this {
    this.#options.authorize(options)
    return this
  }

  /** See {@link DevToolsPluginBuilder.showConfigValues}. */
  showConfigValues(): this {
    this.#options.showConfigValues()
    return this
  }

  /** See {@link DevToolsPluginBuilder.redact}. */
  redact(...paths: string[]): this {
    this.#options.redact(...paths)
    return this
  }

  /** See {@link DevToolsPluginBuilder.allowProduction}. */
  allowProduction(): this {
    this.#options.allowProduction()
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const options = this.#options[kResolve](this.#config?.path)
    assertNotProduction(options, 'Serve devtools on a host and port only your network reaches, with "host(...)"')

    const address = {
      host: assertHost(this.#host ?? this.#config?.host ?? DEFAULT_HOST),
      port: assertPort(this.#port ?? this.#config?.port ?? DEFAULT_PORT),
    }
    this.#resolved = options
    this.#address = address

    // Attached before the container initializes, so its start-up is recorded.
    const events = new EventsTool(kit.container.hooks)

    listenersOf<C, { listen: typeof address }>(kit).add(this.#listener ?? DEVTOOLS_LISTENER, l => {
      l.server(() => ({ listen: { ...address } }))

      // A listener has no gate unless one is registered on it, and a route the fallback policy or `authorize(...)`
      // protects with no gate over it is refused at start-up. So the gate goes wherever authentication is installed,
      // and `authorize(...)` without it fails as the gate does, naming the feature.
      l.use(context => {
        if (options.authorize !== undefined || context.hasFeature('auth')) {
          // Named, and without the OIDC routes: they belong to the application's own gate, the first to install.
          context.server.use(authentication(g => g.name('devtools').oidcRoutes(false)))
        }
      })

      l.use(devToolsPlugin(options, events))
    })
  }

  protected override bootstrap(kit: BootstrapKit<C>): void {
    const { host, port } = this.#address!

    if (this.#resolved!.authorize === undefined && !isLoopback(host)) {
      kit.logger.warn(
        { host, port },
        'Devtools answer anyone who reaches this address: protect them with "authorize(...)" or listen on 127.0.0.1',
      )
    }
  }
}

/**
 * Serves the devtools on a server of their own, which only this machine reaches by default.
 *
 * @throws ErrDevToolsInProduction at start-up in production when `allowProduction()` was not called.
 * @throws ErrDevToolsConfiguration at start-up for a malformed option.
 * @throws ErrFeatureNotInstalled at start-up when `authorize(...)` is set and `Authentication(...)` is not installed.
 */
export function DevTools<C = unknown>(configure?: FeatureConfigurer<DevToolsBuilder<C>, C>): Feature<C> {
  return new DevToolsBuilder<C>(configure as FeatureConfigurer<never, C> | undefined)
}

/**
 * Serves the devtools on a server that already exists: `.use(devTools())`. Prefer {@link DevTools}, which keeps them
 * off the port the application serves its users on.
 *
 * @throws ErrDevToolsInProduction at start-up in production when `allowProduction()` was not called.
 * @throws ErrDevToolsConfiguration at start-up for a malformed option.
 */
export function devTools<C = unknown>(configure?: HTTPPluginConfigurer<DevToolsPluginBuilder, C>): HTTPPlugin<C> {
  return context => {
    const builder = new DevToolsPluginBuilder()
    configure?.(builder, context)

    const options = builder[kResolve](undefined)
    assertNotProduction(options, 'Serve devtools on a server of their own instead: ".install(DevTools())"')

    return devToolsPlugin<C>(options)(context)
  }
}

function devToolsPlugin<C>(options: DevToolsOptions, events?: EventsTool): HTTPPlugin<C> {
  return context => {
    if (options.allowProduction && isProduction()) {
      context.logger.warn({ path: options.path }, 'Devtools are running in production')
    }

    const router = new Router(options.path).detail({ internal: true }).use(devToolsGuard)

    if (options.authorize !== undefined) {
      router.authorize(options.authorize)
    }

    router.mount(
      // Linked where they serve: under the scope's path.
      indexRouter(context.container.get(RouteRegistry), `${context.server.prefix}${options.path}`, TOOLS),
      ...builtInRouters(context.container, context.store as ConfigStore<unknown>, options, events),
    )

    context.server.mount(router)
  }
}

const TOOLS: readonly ToolInfo[] = [
  infoTool,
  healthTool,
  diTool,
  configTool,
  routesTool,
  refreshablesTool,
  eventsTool,
  runtimeTool,
]

function builtInRouters(
  container: Container,
  store: ConfigStore<unknown>,
  options: DevToolsOptions,
  events: EventsTool | undefined,
) {
  return [
    infoRouter(new InfoTool(store, container.get(RunInfoContrib))),
    healthRouter(new HealthTool(container.get(ApplicationHealth), container.get(ApplicationAvailability))),
    diRouter(container),
    configRouter(new ConfigTool(store, { showValues: options.showConfigValues, redact: options.redact })),
    routesRouter(
      new RoutesTool(
        container.get(RouteRegistry),
        container.getOptional(AuthenticationSchemeProvider),
        container.getOptional(kAuthzOpts),
      ),
    ),
    refreshablesRouter(new RefreshablesTool(container)),
    eventsRouter(events ?? new EventsTool(container.hooks)),
    runtimeRouter(new RuntimeTool()),
  ] as const
}

/** `GET /devtools`: every tool, linked to each route it serves, as the application registered them. */
function indexRouter(registry: RouteRegistry, path: string, tools: readonly ToolInfo[]) {
  return new Router('')
    .get('')
    .schema({ response: { 200: DevToolsIndexSchema } })
    .handler((): DevToolsIndex => {
      const routes = registry.servers.flatMap(server => server.routes)

      return {
        tools: tools.map(tool => {
          const root = `${path}/${tool.id}`
          const links = new Map<string, { method: string; href: string }>()

          for (const route of routes) {
            if (route.url === root || route.url.startsWith(`${root}/`)) {
              const method = route.methods[0]!
              links.set(`${method} ${route.url}`, { method, href: route.url })
            }
          }

          return { id: tool.id, title: tool.title, description: tool.description, links: [...links.values()] }
        }),
      }
    })
}

/**
 * Every route of the built-in tools, relative to the devtools path, to type a client: `brewer<DevToolsRoutes>(url)`.
 */
export type DevToolsRoutes = ReturnType<typeof indexRouter> | ReturnType<typeof builtInRouters>[number]

/** What every devtools request must pass: a loopback name on a loopback address, and JSON when it changes something. */
const devToolsGuard: HTTPPlugin = ({ server }) => {
  server.onRequest(ctx => {
    ctx.header('cache-control', 'no-store')
    assertLoopbackHost(ctx)

    if (CHANGING.has(ctx.req.method) && !isJSON(ctx.req.header('content-type'))) {
      throw new ErrHTTPUnsupportedMediaType('Cannot read the request body: it is not "application/json"')
    }
  })
}

const CHANGING = new Set(['POST', 'PUT', 'PATCH'])

// Only the types a cross-site form cannot send without a preflight, which keeps a changing request same-origin.
function isJSON(contentType: string | undefined): boolean {
  const type = (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase()

  return type === 'application/json' || (type.startsWith('application/') && type.endsWith('+json'))
}

const SERVED_PATH = /^(\/[A-Za-z0-9._~-]+)+$/

function assertNotProduction(options: DevToolsOptions, solution: string): void {
  if (!options.allowProduction && isProduction()) {
    throw new ErrDevToolsInProduction(solution)
  }
}

function assertPath(path: string): string {
  if (!SERVED_PATH.test(path)) {
    throw configuration(
      `Cannot serve devtools at "${path}": the path must be one or more "/segment"s`,
      'Write it as "/devtools" or "/_admin/devtools", without a trailing slash',
    )
  }

  return path
}

function assertHost(host: string): string {
  if (host.trim() === '') {
    throw configuration('Cannot listen for devtools: the host is empty', 'Write it as "127.0.0.1"')
  }

  return host
}

function assertPort(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw configuration(
      `Cannot listen for devtools on port "${port}": a port is a whole number from 0 to 65535`,
      'Write it as 9090, or 0 for a port the system picks',
    )
  }

  return port
}

function configuration(message: string, ...solutions: string[]): ErrDevToolsConfiguration {
  return new ErrDevToolsConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/devtools', ErrDevToolsConfiguration)
      .build(),
  )
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.') || host.startsWith('::ffff:127.')
}

/**
 * Refuses a request that reached a loopback address under any other host name, as one from a DNS rebinding page does.
 * It checks no request that came in on another address.
 *
 * @throws ErrHTTPMisdirectedRequest for a loopback request whose `Host` is not a loopback name.
 */
export function assertLoopbackHost(ctx: IContext): void {
  const local = localAddressOf(ctx) ?? loopbackPeerOf(ctx)

  if (local === undefined || !isLoopback(local)) {
    return
  }

  const host = ctx.req.header('host') ?? ''
  let name: string
  try {
    name = new URL(`http://${host}`).hostname
  } catch {
    name = ''
  }

  if (name !== '[::1]' && name !== 'localhost' && !name.endsWith('.localhost') && !/^127\.\d+\.\d+\.\d+$/.test(name)) {
    throw new ErrHTTPMisdirectedRequest(`Cannot answer for host "${host}": this server answers loopback names alone`)
  }
}

/** The peer of a request under `bun()`, when it is a loopback address. */
function loopbackPeerOf(ctx: IContext): string | undefined {
  const platform = ctx.platform as { name: string; runtime?: readonly unknown[] }
  // Bun hands its server first in `ctx.platform.runtime`.
  const server = platform.name === 'fetch' ? platform.runtime?.[0] : undefined
  const requestIP = (server as { requestIP?: (request: Request) => { address: string } | null } | undefined)?.requestIP

  if (typeof requestIP !== 'function') {
    return undefined
  }

  // A request from a loopback peer can only have come in on a loopback address.
  const peer = requestIP.call(server, ctx.req.raw)?.address
  return peer !== undefined && isLoopback(peer) ? peer : undefined
}

// Node hands its request on the platform; a raw request with a socket carries it elsewhere. An HTTP/2 socket proxy
// throws once its session is gone.
function localAddressOf(ctx: IContext): string | undefined {
  try {
    const platform = ctx.platform as { name: string }

    return platform.name === 'node'
      ? (platform as NodeContextPlatform).incoming.socket?.localAddress
      : (ctx.req.raw as { socket?: { localAddress?: string } } | undefined)?.socket?.localAddress
  } catch {
    return undefined
  }
}
