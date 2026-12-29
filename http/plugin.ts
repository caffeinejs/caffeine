import type { BootstrapKit } from '@caffeinejs/application'
import type { Container, ContextKey, NamedToken } from '@caffeinejs/di'

import type { IContext } from './context.js'
import type { RequestHookMethods, ServerHookMethods } from './core/lifecycle/lifecycle.js'
import type { RouteMatcherFactory } from './core/matcher/matcher.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import type { BodyParserMethods } from './core/server/body_parser.js'
import type { ServerAddress } from './server.js'

/**
 * The server a plugin is used on, seen from where it is used: what `context.server` is while the plugin runs. Its scope is the server, one place a router is mounted at, or one controller: what the plugin
 * mounts, adds and hooks covers that scope's routes and everything nested in it, never a sibling's.
 *
 * An `on…` method adds at this plugin's position: a request hook covers the scope's routes, and a server hook runs at
 * its point, handed the context the plugin ran with: `wrap` for every request to the scope's routes as soon as its
 * context exists (on the server, requests no route matched too), `onRoute` once for each route of the scope, `onReady`,
 * `onListen`, `onBeforeClose` and `onClose` once per server.
 *
 * A body parser added here covers the scope's routes and what is nested in it, over the parsers of the scope above.
 *
 * Its operations work while that plugin runs, and `mount` also while the server registers its routes, from an `onRoute`
 * hook. After, they are refused; its identity stays readable.
 *
 * @throws ErrConfiguration from every operation called outside that registration, a context kept past it included.
 */
export interface ScopedServer<C = unknown>
  extends RequestHookMethods<Record<never, never>, C>, ServerHookMethods<C>, BodyParserMethods {
  /** The listener's name, as `.listener(name, ...)` added it; `undefined` for the application's own server. */
  readonly name: string | undefined

  /** The server's base path as `.basePath(...)` resolved it; `''` when it set none. */
  readonly basePath: string

  /**
   * Where this scope's routes start, after the base path: `''` for the server itself, and the router's or the
   * controller's full path otherwise. What `mount` adds nests under it.
   */
  readonly prefix: string

  /**
   * The factory the server matches routes with: `findMyWayMatcher` unless `.server(...)` replaced it. A plugin builds a
   * matcher of its own with it to ask how the server ranks routes.
   */
  readonly matcher: RouteMatcherFactory

  /** Where the server listens; `undefined` until it does, and once it has closed. */
  readonly address: ServerAddress | undefined

  /**
   * The slot of a request's frame that holds its context. With the container's `ContextStorage`,
   * `storage.getStore()?.get(server.contextKey)` is the request the current continuation belongs to: the one being
   * served, or one already answered while a `waitUntil` task it registered is still running. `undefined` once its
   * answer has gone, its end hooks and request scope are over and those tasks have settled, and in a continuation no
   * request started. A frame built with `with(server.contextKey, …)` holds its own value, which the server never
   * empties. A container with no context storage has no frames, and no use for it.
   */
  readonly contextKey: ContextKey<IContext>

  /**
   * Serves routers, compiled as `app.mount(...)` compiles them: the same guards, authorization, start-up checks and
   * routers' own plugins, and listed in a generated OpenAPI document unless a group is marked
   * `detail({ internal: true })`. The groups stay out of `app.routeGroups`, and a router mounted twice in
   * one place, or one the server already serves there, is served once.
   *
   * They nest under this scope's {@link prefix}: on the server the server serves them as mounted; on a router they
   * start from its path, guards and plugins; on a controller from its path and declarations, as a router nested in a
   * router starts from its parent's. A router nested in itself by `.mount(router)` or by this `mount`, the same router
   * again, is refused at start-up; one reached again through `.mount(path, router)` is not.
   */
  mount(...routers: AnyRouter[]): this

  /**
   * Adds a plugin, or the plugin a container key is bound to, at this plugin's position, in the order this plugin
   * calls; it runs once the calling plugin returns. On a router or a controller it covers that scope's routes. Plugins
   * used through `context.server.use(...)` nest at most 16 deep.
   */
  use(plugin: HTTPPlugin<C> | NamedToken<HTTPPlugin<C>>): this
}

/**
 * The server an `onRoute` hook is handed, scoped to the route's own place: its identity, and `mount`, which registers
 * the routers at once.
 */
export interface RouteScopeServer extends Pick<
  ScopedServer,
  'name' | 'basePath' | 'prefix' | 'matcher' | 'address' | 'contextKey'
> {
  /**
   * Serves routers as {@link ScopedServer.mount} does, registered at once: each route is compiled and run through
   * every `onRoute` hook before this returns. A router that uses a plugin is refused at start-up. A router mounted
   * under the route's own router, itself included, nests there as any other: a hook that mounts on every route it
   * sees, the mounted ones included, mounts without end.
   *
   * @throws ErrConfiguration for a router that uses a plugin, which cannot run once the server registers its routes.
   */
  mount(...routers: AnyRouter[]): this
}

/**
 * What an HTTP application hands everything it builds at start-up: a plugin, a feature's server hook.
 *
 * Built once the container has initialized, so `container.get(...)` is legal, and `logger` is the one the logger
 * feature configured.
 */
export interface HTTPSetupContext<C = unknown> extends BootstrapKit<C> {
  container: Container

  /**
   * Whether `.install(...)` recorded a feature under this name, the framework's built-ins included. A plugin
   * that depends on a feature's bindings asks it when it runs.
   */
  hasFeature(name: string): boolean

  /**
   * The server this plugin is used on, scoped to where it is used: what it mounts, adds and hooks covers that scope.
   * Defined in every plugin; a callback that runs before the server exists, such as `.server(...)`, gets a context
   * without it.
   */
  server: ScopedServer<C>
}

/**
 * A server plugin: a function run once per place it is used at, at start-up, awaited before the next entry, and never
 * deduplicated: used twice, it runs twice. A package's plugin comes from a function that returns one:
 * `app.use(authentication())`.
 *
 * It is handed the {@link HTTPSetupContext}: `context.container` resolves, `context.hasFeature(name)` lets a plugin that
 * depends on a feature refuse a missing one with `ErrFeatureNotInstalled`, and `context.server`, the server it is used
 * on, mounts routers, adds plugins and adds hooks. What it adds runs at its position among everything `use()`
 * registers there.
 *
 * Where it is used decides what `context.server` reaches:
 *
 * - With `.use(...)` on the application, or `.listener(name, l => l.use(...))`, it covers that server.
 * - With `router.use(...)`, it runs on each server the router is mounted on, once per place: what it mounts nests under
 *   the router, and the hooks it adds run in front of the router's routes.
 * - With `@Use(...)` on a controller, it runs on the server serving the controller: what it mounts nests under the
 *   controller, and the hooks it adds run in front of the controller's routes.
 *
 * ```ts
 * app.use(({ server }) => {
 *   server.mount(new Router('/ping').get('/', () => 'pong'))
 * })
 * ```
 */
export type HTTPPlugin<C = unknown> = (context: HTTPSetupContext<C>) => void | Promise<void>

/**
 * Authors a plugin's options through its builder, handed the same {@link HTTPSetupContext} the plugin runs
 * with — so a plugin's settings can come from the application's configuration or from something it resolves out of
 * the container.
 *
 * Runs while the plugin runs, after `container.init()`, so `container.get(...)` is legal and
 * `container.bind(...)` is not. A feature's callback is `FeatureConfigurer` from `@caffeinejs/application` instead,
 * which runs earlier and binds rather than resolves.
 *
 * ```ts
 * .use(HTTPCaching((b, { container }) => b.store(container.get(RedisCache))))
 * ```
 */
export type HTTPPluginConfigurer<B, C = unknown> = (builder: B, context: HTTPSetupContext<C>) => void
