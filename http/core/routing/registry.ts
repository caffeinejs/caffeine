import { ErrApplicationNotReady } from '@caffeinejs/application'

import type { Route } from './route.js'

/** Adds one server's routes, as its engine is built; nothing else writes the registry. */
export const kRecordServer: unique symbol = Symbol('@caffeinejs/http:registry.record')
/** Marks the registry complete, once every server is built. */
export const kCompleteRegistry: unique symbol = Symbol('@caffeinejs/http:registry.complete')

/**
 * Every route of every server the application runs, readable once it has bootstrapped: `container.get(RouteRegistry)`.
 * An entry holds the route's schemas and guards, so pick the fields to show before serializing one.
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

export interface ServerRoutes {
  /** The listener's name; `undefined` for the application's own server. */
  readonly server: string | undefined
  /** The server's `.basePath(...)`, `''` when it set none. Every route's {@link Route.url} is under it. */
  readonly basePath: string
  readonly routes: readonly Route[]
}
