import type { BootstrapKit } from '@caffeinejs/application'
import type { Container, ContextKey, InjectionToken } from '@caffeinejs/di'

import type { IContext } from './context.js'
import type { RequestHookMethods, ServerHookMethods } from './core/lifecycle/lifecycle.js'
import type { RouteMatcherFactory } from './core/matcher/matcher.js'
import type {
  MiddlewareFactory,
  MiddlewareFn,
  MiddlewareOptions,
  MiddlewarePath,
  MiddlewareResolvable,
  Next,
  UsedMiddleware,
  UsedMiddlewareFn,
} from './core/middleware/middleware.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import type { ServerAddress } from './server.js'

/**
 * The server a plugin is used on, seen from where it is used: what `context.server` is while a plugin's `register` or
 * a `useFn` factory runs. Its scope is the server, one place a router is mounted at, or one controller: what the plugin
 * mounts, adds and hooks covers that scope's routes and everything nested in it, never a sibling's.
 *
 * An `on…` method adds at this plugin's position: a request hook covers the scope's routes, and a server hook runs at
 * its point, handed the context the plugin registered with: `onRoute` once for each route of the scope, `onReady` and
 * `onClose` once per server.
 *
 * Its operations work only while that plugin's `register` or that `useFn` factory runs, and are refused after; its
 * identity stays readable.
 *
 * @throws ErrConfiguration from every operation called outside that registration, a context kept past it included.
 */
export interface ScopedServer<C = unknown> extends RequestHookMethods<Record<never, never>, C>, ServerHookMethods<C> {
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
   * empties.
   */
  readonly contextKey: ContextKey<IContext>

  /**
   * Serves routers, compiled as `app.mount(...)` compiles them: the same guards, authorization, start-up checks and
   * routers' own plugins, and listed in a generated OpenAPI document unless a group is marked
   * `detail('http', { internal: true })`. The groups stay out of `app.routeGroups`, and a router mounted twice in
   * one place, or one the server already serves there, is served once.
   *
   * They nest under this scope's {@link prefix}: on the server the server serves them as mounted; on a router they
   * start from its path, guards and plugins; on a controller from its path and declarations, as a router nested in a
   * router starts from its parent's. A router nested in itself by `.mount(router)` or by this `mount`, the same router
   * again, is refused at start-up; one reached again through `.mount(path, router)` is not.
   */
  mount(...routers: AnyRouter[]): this

  /**
   * Adds a middleware or a plugin, taking what `app.use(...)` takes. What it adds runs at this plugin's position, in
   * the order this plugin calls; a target that is itself a plugin runs once the calling plugin returns. On a router or
   * a controller a path is relative to it: `use('/jobs', mw)` on a router at `/admin` covers `/admin/jobs`. Plugins
   * used through `context.server.use(...)` or `context.server.useFn(...)` nest at most 16 deep.
   *
   * @throws ErrConfiguration when a path is not a literal prefix.
   */
  use(target: HTTPPlugin<C>): this
  use<V = Record<never, never>, Conf = Record<never, never>, R = void>(
    target: UsedMiddlewareFn<V, Conf, R>,
    options?: MiddlewareOptions,
  ): this
  use(target: InjectionToken<HTTPPlugin<C>>): this
  use(target: MiddlewareResolvable<C>, options?: MiddlewareOptions): this
  use<V = Record<never, never>, Conf = Record<never, never>, R = void>(
    path: MiddlewarePath,
    target: UsedMiddlewareFn<V, Conf, R>,
    options?: MiddlewareOptions,
  ): this
  use(path: MiddlewarePath, target: MiddlewareResolvable<C>, options?: MiddlewareOptions): this

  /**
   * Adds a factory run once at start-up with the setup context, as `app.useFn(...)` does, at this plugin's position.
   *
   * @throws ErrConfiguration when a path is not a literal prefix.
   */
  useFn(target: HTTPPluginFactory<C>): this
  useFn(target: MiddlewareFactory<C>, options?: MiddlewareOptions): this
  useFn(path: MiddlewarePath, target: MiddlewareFactory<C>, options?: MiddlewareOptions): this
}

/**
 * What an HTTP application hands everything it builds at start-up: a plugin's `register`, a `useFn` factory, a
 * feature's server hook.
 *
 * Built once the container has initialized, so `container.get(...)` is legal, and `logger` is the one the logger
 * feature configured.
 */
export interface HTTPSetupContext<C = unknown> extends BootstrapKit<C> {
  container: Container

  /**
   * Whether `.install(...)` recorded a feature under this name, the framework's built-ins included. A plugin
   * that depends on a feature's bindings asks it in `register(context)`.
   */
  hasFeature(name: string): boolean

  /**
   * The server this plugin is used on, scoped to where it is used: what it mounts, adds and hooks covers that scope.
   * Defined in every plugin's `register` and `useFn` factory; a callback that runs before the server exists, such as
   * `.server(...)`, gets a context without it.
   */
  server: ScopedServer<C>
}

/**
 * What `useFn(factory)` takes. Runs once per place at start-up with the setup context; its body may mount and add with
 * `context.server`; it returns a plugin, a middleware or nothing, and one that returns nothing installs no middleware.
 * `use()` does not take one: a function given to `use()` is a middleware.
 */
export type HTTPPluginFactory<C = unknown> = (
  context: HTTPSetupContext<C>,
) =>
  | HTTPPlugin<C>
  | UsedMiddleware<C>
  | MiddlewareFn
  | void
  | Promise<HTTPPlugin<C> | UsedMiddleware<C> | MiddlewareFn | void>

/**
 * A server plugin: an object with a `register` method, what `use()` takes besides a middleware. A package's plugin
 * comes from a function that returns one: `app.use(authentication())`.
 *
 * `register` runs once per place it is used at, at start-up, awaited before the next entry, and is never
 * deduplicated: used twice, it registers twice. It is handed the {@link HTTPSetupContext}: `context.container`
 * resolves, `context.hasFeature(name)` lets a plugin that depends on a feature refuse a missing one with
 * `ErrFeatureNotInstalled`, and `context.server`, the server it is used on, mounts routers, adds middleware and plugins
 * and adds hooks. What it adds runs at its position among everything `use()` registers there.
 *
 * Where it is used decides what `context.server` reaches:
 *
 * - With `.use(...)` on the application, or `.listener(name, l => l.use(...))`, it covers that server.
 * - With `router.use(...)`, it registers on each server the router is mounted on, once per place: what it mounts nests
 *   under the router, and what it adds runs in front of the router's routes.
 * - With `@Use(...)` on a controller, it registers on the server serving the controller: what it mounts nests under the
 *   controller, and what it adds runs in front of the controller's routes.
 *
 * A class may write `register` as a method or as a field. A singleton class used by class or key registers once per
 * place on one instance, a transient one on a new instance per place. A plugin class bound per request is refused at
 * start-up; one that injects a request-scoped value other than through a `Provider` fails there with the container's
 * own out-of-scope error. A request-scoped binding whose class has no `register` method on its prototype, one made with
 * `toValue` or `toFunction` or a class that writes `register` as a field, is taken for a middleware, its `register`
 * never run. So is such a transient binding whose dependencies reach request scope, even through a `Provider`.
 *
 * ```ts
 * app.use({ register({ server }) { server.mount(new Router('/ping').get('/', () => 'pong')) } })
 * ```
 */
export interface HTTPPlugin<C = unknown> {
  register: (context: HTTPSetupContext<C>) => void | Promise<void>
  /** Makes the plugin a middleware too: it runs per request where the plugin is used, as a middleware's does. */
  handle?(ctx: IContext, next: Next): void
}

/**
 * Authors a plugin's options through its builder, handed the same {@link HTTPSetupContext} the plugin registers
 * with — so a plugin's settings can come from the application's configuration or from something it resolves out of
 * the container.
 *
 * Runs while the plugin registers, after `container.init()`, so `container.get(...)` is legal and
 * `container.bind(...)` is not. A feature's callback is `FeatureConfigurer` from `@caffeinejs/application` instead,
 * which runs earlier and binds rather than resolves.
 *
 * ```ts
 * .use(HTTPCaching((b, { container }) => b.store(container.get(RedisCache))))
 * ```
 */
export type HTTPPluginConfigurer<B, C = unknown> = (builder: B, context: HTTPSetupContext<C>) => void
