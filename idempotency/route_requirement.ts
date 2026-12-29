/** Written by the `idempotency()` plugin on each route it serves. */
export const kIdempotencyClaimed: unique symbol = Symbol.for('@caffeinejs/idempotency:claimed')

// The part of http's `RouteDefinition` the check reads: the package's root never imports http, an optional peer.
interface DeclaringRoute {
  readonly options: object
}

/**
 * What `Idempotency()` binds for http to refuse, at start-up, a route that declares idempotency and that no
 * `idempotency()` plugin serves.
 */
export const idempotencyRouteRequirement = {
  declares: 'idempotency',
  plugin: 'idempotency()',
  unmet(route: DeclaringRoute): boolean {
    const options = route.options as { idempotency?: unknown; [kIdempotencyClaimed]?: true }
    return options.idempotency !== undefined && options.idempotency !== false && options[kIdempotencyClaimed] !== true
  },
  solutions: [
    'Register the plugin on the application: ".use(idempotency(i => i.scope(...)))"',
    'Or, for a route a listener serves, register it on that listener: ".listener(name, l => l.use(idempotency(...)))"',
    'Or register it on the router or controller holding the route',
  ],
} as const
