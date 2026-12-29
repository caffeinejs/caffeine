import type { BootstrapKit } from '@caffeinejs/application'
import type { Container, ContextKey, NamedToken } from '@caffeinejs/di'

import type { IContext } from './context.js'
import type { RequestHookMethods, ServerHookMethods } from './core/lifecycle/lifecycle.js'
import type { RouteMatcherFactory } from './core/matcher/matcher.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import type { BodyParserMethods } from './core/server/body_parser.js'
import type { ServerAddress } from './server.js'

/**
 * The server a plugin is used on, scoped to where it is used: the whole server, a router or a controller. What the
 * plugin mounts, adds and hooks covers that scope's routes and what is nested in it.
 *
 * @throws ErrConfiguration from an operation called once the plugin has returned, except `mount` in an `onRoute` hook.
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
   * The key of the current request's {@link IContext} in the async context:
   * `storage.getStore()?.get(server.contextKey)`, with the container's `ContextStorage`. `undefined` in code no request
   * started.
   */
  readonly contextKey: ContextKey<IContext>

  /**
   * Serves routers nested in this scope, from its {@link prefix}, under its guards and plugins. A router already served
   * at that place is served once.
   */
  mount(...routers: AnyRouter[]): this

  /**
   * Adds a plugin, or the plugin a container key is bound to, on this scope. It runs once the calling plugin returns.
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
   * Serves routers as {@link ScopedServer.mount} does, registered at once: `onRoute` hooks run for their routes too, so
   * a hook that mounts on every route it sees mounts without end.
   *
   * @throws ErrConfiguration for a router that uses a plugin.
   */
  mount(...routers: AnyRouter[]): this
}

/**
 * What an HTTP application hands a plugin and its other start-up callbacks. The container has initialized: resolve from
 * it, and bind nothing.
 */
export interface HTTPSetupContext<C = unknown> extends BootstrapKit<C> {
  container: Container

  /**
   * Whether `.install(...)` recorded a feature under this name, the framework's built-ins included. A plugin
   * that depends on a feature's bindings asks it when it runs.
   */
  hasFeature(name: string): boolean

  /**
   * The server this plugin is used on, scoped to where it is used. A callback that runs before the server exists, such
   * as `.server(...)`, gets a context without it.
   */
  server: ScopedServer<C>
}

/**
 * A server plugin: a function run at start-up for each place it is used at, on a server, a router or a controller. What
 * it mounts and hooks through `context.server` covers that place.
 *
 * @example
 * ```ts
 * app.use(({ server }) => {
 *   server.mount(new Router('/ping').get('/', () => 'pong'))
 * })
 * ```
 */
export type HTTPPlugin<C = unknown> = (context: HTTPSetupContext<C>) => void | Promise<void>

/**
 * Sets a plugin's options through its builder, handed the {@link HTTPSetupContext} the plugin runs with: a setting can
 * come from the configuration or from the container.
 */
export type HTTPPluginConfigurer<B, C = unknown> = (builder: B, context: HTTPSetupContext<C>) => void
