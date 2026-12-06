import { token } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeineWebApplication } from '../error/common.js'
import type { RouteDefinition } from '../lifecycle/route_definition.js'

/**
 * A check every route must pass once every `onRoute` hook has run. A feature that serves what a route declares only
 * through a plugin binds one, so a route the plugin does not cover fails start-up instead of being served without it.
 *
 * Bind it under a key of your own, named `kRouteRequirements`: several features each bind one.
 *
 * ```ts
 * container.bind(kMyRequirement, t => t.toValue(requirement).names(kRouteRequirements))
 * ```
 */
export interface RouteRequirement {
  /** What the route declares, as the start-up error names it: `idempotency`. */
  readonly declares: string
  /** The plugin that serves it, as the start-up error names it: `idempotency()`. */
  readonly plugin: string
  /** Whether `route` declares what this covers and nothing on this server serves it. */
  unmet(route: RouteDefinition): boolean
  /** What the start-up error tells the reader to do, most likely fix first. */
  readonly solutions: readonly string[]
}

/** The name every {@link RouteRequirement} is bound under. Registered, so a feature can name it without importing http. */
export const kRouteRequirements = token<RouteRequirement>(Symbol.for('@caffeinejs/http:route-requirements'))

/** Thrown at start-up for routes that declare what a {@link RouteRequirement} covers, when no plugin serves them. */
export class ErrRouteRequirementUnmet extends ErrCaffeineWebApplication {
  constructor(requirement: RouteRequirement, routes: readonly string[]) {
    const one = routes.length === 1
    const named = routes
      .slice(0, 5)
      .map(route => `"${route}"`)
      .join(', ')
    const more = routes.length > 5 ? ` and ${routes.length - 5} more` : ''

    super(
      errMessage(
        `Cannot start application: ${one ? 'route' : 'routes'} ${named}${more} ${one ? 'declares' : 'declare'} ` +
          `${requirement.declares} and no ${requirement.plugin} plugin covers ${one ? 'it' : 'them'}`,
      )
        .solutions(...requirement.solutions)
        .reference('@caffeinejs/http', ErrRouteRequirementUnmet)
        .build(),
      'ERR_ROUTE_REQUIREMENT_UNMET',
    )
    this.name = 'ErrRouteRequirementUnmet'
  }
}

/**
 * Refuses the routes a requirement finds unmet, for the first requirement that finds any.
 *
 * @throws ErrRouteRequirementUnmet naming each one, one name per route: `GET|HEAD /x`.
 */
export function assertRequirements(
  routes: readonly {
    readonly definition: RouteDefinition
    readonly methods: readonly string[]
    readonly url: string
  }[],
  requirements: readonly RouteRequirement[],
): void {
  for (const requirement of requirements) {
    const unmet = routes
      .filter(({ definition }) => requirement.unmet(definition))
      .map(({ methods, url }) => `${methods.join('|')} ${url}`)

    if (unmet.length > 0) {
      throw new ErrRouteRequirementUnmet(requirement, unmet)
    }
  }
}
