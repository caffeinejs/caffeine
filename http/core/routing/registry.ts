import { ErrApplicationNotReady } from '@caffeinejs/application'

import type { RouteOptions } from './options.js'
import type { IRoute, IRouteGroup } from './route.js'

/** Adds one server's routes, as its engine is built; nothing else writes the registry. */
export const kRecordServer: unique symbol = Symbol('@caffeinejs/http:registry.record')
/** Marks the registry complete, once every server is built. */
export const kCompleteRegistry: unique symbol = Symbol('@caffeinejs/http:registry.complete')

/**
 * Every route of every server the application runs: the application's own and each listener's, the routes plugins
 * mounted included. It is read-only: a route is added by mounting it.
 *
 * Readable once the application has bootstrapped. An entry holds the compiled route itself, not plain data: pick the
 * fields to show before serializing one.
 *
 * Resolve it from the container: `container.get(RouteRegistry)`.
 */
export class RouteRegistry {
  readonly #servers: ServerRoutes[] = []
  #complete = false

  /**
   * The application's own server first, then each listener in install order.
   *
   * @throws ErrApplicationNotReady before every server is built.
   */
  get servers(): readonly ServerRoutes[] {
    if (!this.#complete) {
      throw new ErrApplicationNotReady('read the route registry')
    }

    return this.#servers
  }

  [kRecordServer](server: ServerRoutes): void {
    this.#servers.push(server)
  }

  [kCompleteRegistry](): void {
    this.#complete = true
  }
}

/** One server's routes. */
export interface ServerRoutes {
  /** The listener's name; `undefined` for the application's own server. */
  readonly server: string | undefined
  /** The server's `.basePath(...)`, `''` when it set none. Every route's {@link RegisteredRoute.url} is under it. */
  readonly basePath: string
  readonly routes: readonly RegisteredRoute[]
}

/** One route, as its server registered it. */
export interface RegisteredRoute {
  /** The methods this route answers at `url`, with the HEAD the server adds for a GET unless another route has it. */
  readonly methods: readonly string[]
  /** The path the route registered under, without the server's base path. */
  readonly url: string
  readonly route: Readonly<IRoute>
  readonly group: Readonly<IRouteGroup>
  /** What the route and its groups declared, and what `onRoute` hooks wrote for it on this server. */
  readonly options: Readonly<Partial<RouteOptions>>
}
