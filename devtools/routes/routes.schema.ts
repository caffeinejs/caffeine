import { $t, type InferSchema } from '@caffeinejs/application/schema'

const Strings = $t.Array($t.String())

/** One route, by what it declares. */
export const RouteSchema = $t.Object({
  methods: Strings,
  url: $t.String(),
  handler: $t.Optional($t.String()),
  group: $t.Optional($t.String()),
  produces: $t.Optional($t.String()),
  consumes: Strings,
  status: $t.Optional($t.Integer()),
  /** A duration, in milliseconds. */
  timeout: $t.Optional($t.Number()),
  /** A size, in bytes. */
  bodyLimit: $t.Optional($t.Number()),
  schema: $t.Object({
    params: $t.Boolean(),
    querystring: $t.Boolean(),
    headers: $t.Boolean(),
    body: $t.Boolean(),
    response: $t.Boolean(),
  }),
  security: $t.Object({
    authentication: $t.Object({
      skipped: $t.Boolean(),
      /** The schemes the route names; empty when it leaves the choice to its gate. */
      schemes: Strings,
      allowAnonymous: $t.Boolean(),
    }),
    authorization: $t.Object({
      protected: $t.Boolean(),
      fallback: $t.Boolean(),
      policies: Strings,
      roleGroups: $t.Array(Strings),
      defaultPolicy: $t.Boolean(),
    }),
    guards: Strings,
    /**
     * `exempt`: the route is marked exempt. `safe`: it answers safe methods alone, which are never checked. Absent
     * otherwise: whether a `csrf()` covers it is not reported.
     */
    csrf: $t.Optional($t.UnionEnum(['exempt', 'safe'])),
  }),
})

/** A server's routes. */
export const ServerRoutesSchema = $t.Object({
  /** The listener's name; `''` for the application's own server. */
  server: $t.String(),
  /** The server's `.basePath(...)`, `''` when it set none. */
  basePath: $t.String(),
  routes: $t.Array(RouteSchema),
})

/** What protects the application's routes as a whole. */
export const SecuritySchema = $t.Object({
  authentication: $t.Object({
    /** The registered schemes; empty when authentication is not installed. */
    schemes: Strings,
    defaultScheme: $t.Optional($t.String()),
  }),
  authorization: $t.Object({
    /** The policy a route that declares nothing answers to; absent when such a route is open. */
    fallbackPolicy: $t.Optional($t.String()),
    /** The policy a bare `@Authorize()` asks for. */
    defaultPolicy: $t.Optional($t.String()),
  }),
})

export type ServerRoutesRecord = InferSchema<typeof ServerRoutesSchema>
export type SecurityRecord = InferSchema<typeof SecuritySchema>
