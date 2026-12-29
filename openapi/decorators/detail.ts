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
     * What only an OpenAPI document reads about a route, in place of the whole value its router sets. `false` leaves
     * the route out of every document, and it is still served.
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
  /** Merged over the derived responses, per status. A status that `@Schema` does not declare is added. */
  responses?: Record<number | string, ResponseDetail>
}

/** What `@Operation` takes: what describes the route to any reader, and the fields of its `openapi` option. */
export interface OperationDetail
  extends
    Pick<RouteDetail, 'summary' | 'description' | 'operationId' | 'tags' | 'deprecated' | 'externalDocs'>,
    OpenAPIRouteOptions {
  /** Omits the operation from every document. */
  hidden?: boolean
}

/** A response as an application writes it, whose `description` is optional. */
export interface ResponseDetail extends Omit<Partial<ResponseObject>, 'content'> {
  content?: Record<string, MediaTypeObject>
}

/**
 * What `@APIGroup` takes: the tag of a controller's routes, and what applies to each of them. A route that sets an
 * OpenAPI option of its own takes none of `security`, `servers` and `responses` from here.
 */
export interface APIGroupDetail
  extends
    Pick<RouteGroupDetail, 'name' | 'summary' | 'description' | 'deprecated' | 'externalDocs'>,
    Pick<OpenAPIRouteOptions, 'security' | 'servers' | 'responses'>,
    Extensions {
  /** Omits every route of the controller from every document. */
  hidden?: boolean
}

const OPTION_FIELDS = new Set(['servers', 'security', 'parameters', 'requestBody', 'responses'])

/** The fields of `detail` that belong in an `openapi` route option, or `undefined` when it sets none. */
export function openAPIOptionOf(detail: OpenAPIRouteOptions): OpenAPIRouteOptions | undefined {
  const fields = Object.entries(detail).filter(
    ([key, value]) => value !== undefined && (OPTION_FIELDS.has(key) || key.startsWith('x-')),
  )

  return fields.length === 0 ? undefined : Object.fromEntries(fields)
}
