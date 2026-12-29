import { RouteOptions } from '../routing/options.js'

export interface CSRFRouteConfig {
  exempt: boolean
}

declare module '../routing/options.js' {
  interface RouteOptions {
    /**
     * Whether `csrf()` leaves this route out of the cross-origin check. A route's own mark wins over its group's and
     * over `exclude(...)`.
     */
    csrf?: CSRFRouteConfig
  }
}

/**
 * Leaves a route, or every route of a controller, out of cross-origin protection, such as a webhook receiver.
 * `@CSRFExempt(false)` on a method keeps it protected in an exempt controller or under an excluded path.
 */
export function CSRFExempt(exempt = true) {
  return RouteOptions({ csrf: { exempt } })
}
