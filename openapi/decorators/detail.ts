import type { RouteDetail, RouteGroupDetail } from '@caffeinejs/http'

import type {
  Extensions,
  MediaTypeObject,
  ParameterObject,
  RequestBodyObject,
  ResponseObject,
  SecurityRequirementObject,
  ServerObject,
} from '../spec/spec.js'

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /**
     * What only an OpenAPI document reads about a route. What describes the route to any reader, such as its summary,
     * goes in its detail. A route's value replaces its router's whole value. `false` leaves the routes out of every
     * document; they are still served.
     */
    openapi?: OpenAPIRouteOptions | false
  }

  interface RouteValidationSchema {
    /**
     * Omits the route from every OpenAPI document, as `@Operation({ hidden: true })` does; the route is still served
     * and validated.
     */
    hide?: boolean
  }
}

/** The `openapi` route option. Its `x-…` keys are copied onto the operation. */
export interface OpenAPIRouteOptions extends Extensions {
  /** Servers the operation lives on, when they differ from the document's. */
  servers?: ServerObject[]
  /** Replaces the security requirement derived from `@Authorize` / `@Roles` / `@AllowAnonymous`. */
  security?: SecurityRequirementObject[]
  /** Merged over the derived parameters, matched by `(name, in)`. Use it to add a description or an example. */
  parameters?: Array<Partial<ParameterObject> & Pick<ParameterObject, 'name' | 'in'>>
  /** Merged over the derived request body. */
  requestBody?: Partial<RequestBodyObject>
  /**
   * Merged over the derived responses, per status. A status present here but not in `@Schema` is added to the
   * document, which is how an operation documents a status whose body has no schema.
   */
  responses?: Record<number | string, ResponseDetail>
}

/**
 * What `@Operation` adds to a route: fields of its detail, and those of its `openapi` route option.
 *
 * Every field here is something routing and JSON Schema genuinely cannot express. Nothing that `@Schema`,
 * `@Status`, `@Produces`, `@Authorize` or the `$p` pickers already state belongs in this type — the generator
 * reads those directly.
 */
export interface OperationDetail
  extends
    Pick<RouteDetail, 'summary' | 'description' | 'operationId' | 'tags' | 'deprecated' | 'externalDocs'>,
    OpenAPIRouteOptions {
  /** Omits the operation from the document entirely. */
  hidden?: boolean
}

/** A response, as authored on `@Operation`. `description` is optional here and defaulted by the generator. */
export interface ResponseDetail extends Omit<Partial<ResponseObject>, 'content'> {
  content?: Record<string, MediaTypeObject>
}

/**
 * What `@APIGroup` adds to a controller: the tag its routes belong to, plus what applies to each of them.
 *
 * A tag declared here also produces the document's top-level `tags[]` entry, so the description is written once rather
 * than repeated on each operation. Its `x-…` keys are copied onto that entry. Its `summary` is written under 3.2.0
 * only.
 *
 * `security`, `servers` and `responses` reach a route only when the route sets no OpenAPI option of its own: one whose
 * `@Operation` states any of `responses`, `parameters`, `requestBody`, `security`, `servers` or an `x-…` key takes none
 * of the three.
 */
export interface APIGroupDetail
  extends
    Pick<RouteGroupDetail, 'name' | 'summary' | 'description' | 'deprecated' | 'externalDocs'>,
    Pick<OpenAPIRouteOptions, 'security' | 'servers' | 'responses'>,
    Extensions {
  /** Omits every route of the controller from the document. */
  hidden?: boolean
}

const OPTION_FIELDS = new Set(['servers', 'security', 'parameters', 'requestBody', 'responses'])

/**
 * The fields of `detail` that make an `openapi` route option, or `undefined` when it sets none. Any other key is left
 * out: a route's option replaces its group's, so one this package does not know must not count as one.
 */
export function openAPIOptionOf(detail: OpenAPIRouteOptions): OpenAPIRouteOptions | undefined {
  const fields = Object.entries(detail).filter(
    ([key, value]) => value !== undefined && (OPTION_FIELDS.has(key) || key.startsWith('x-')),
  )

  return fields.length === 0 ? undefined : Object.fromEntries(fields)
}
