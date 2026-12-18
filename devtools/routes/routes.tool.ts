import type { AuthenticationSchemeProvider, AuthorizationOptions, RouteInventory } from '@caffeinejs/http'

import type { ToolInfo } from '../tool.js'
import type { SecurityRecord, ServerRoutesRecord } from './routes.schema.js'

export const routesTool: ToolInfo = {
  id: 'routes',
  title: 'Routes',
  description: 'Every route of every server, and what each one requires',
}

/** Reads every server's routes and what protects them, as the application registered them. */
export class RoutesTool {
  readonly #inventory: RouteInventory
  readonly #schemes: AuthenticationSchemeProvider | undefined
  readonly #authz: AuthorizationOptions | undefined

  constructor(
    inventory: RouteInventory,
    schemes: AuthenticationSchemeProvider | undefined,
    authz: AuthorizationOptions | undefined,
  ) {
    this.#inventory = inventory
    this.#schemes = schemes
    this.#authz = authz
  }

  /** Every server's routes, or only those of the server `only` names: `''` for the application's own. */
  servers(only: string | undefined): ServerRoutesRecord[] {
    return only === undefined ? this.#servers() : this.#servers().filter(entry => entry.server === only)
  }

  security(): SecurityRecord {
    return {
      authentication: {
        schemes: [...(this.#schemes?.schemeNames ?? [])],
        defaultScheme: this.#schemes?.defaultAuthenticateScheme || undefined,
      },
      authorization: {
        fallbackPolicy: this.#authz?.fallbackPolicy?.name,
        defaultPolicy: this.#authz?.authorizeDecoratorDefaultPolicy.name,
      },
      gates: this.#servers().map(entry => ({
        server: entry.server,
        gates: [...new Set(entry.routes.flatMap(route => route.security.authentication.gate ?? []))],
      })),
    }
  }

  #servers(): ServerRoutesRecord[] {
    return this.#inventory.servers.map(entry => ({ ...entry, server: entry.server ?? '' }) as ServerRoutesRecord)
  }
}
