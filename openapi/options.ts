import type { ReadonlyConfig } from '@caffeinejs/application/config'
import type { AnySchema } from '@caffeinejs/application/schema'
import type { Route, RouteAuthzOptions, RouteGroup } from '@caffeinejs/http'

import { DEFAULT_DOCUMENT_NAME } from './_default_name.js'
import type {
  ComponentsObject,
  ExternalDocumentationObject,
  InfoObject,
  OpenAPIDocument,
  OpenAPIVersion,
  SchemaObject,
  SecurityRequirementObject,
  SecuritySchemeObject,
  ServerObject,
  TagObject,
} from './spec/spec.js'

/** Which responses the generator adds that no schema declared. Both are on by default. */
export interface InferenceOptions {
  /** The responses of a request that fails validation. */
  validation: boolean
  /** The `401` and `403` responses on any route the authorization pipeline protects. */
  auth: boolean
}

/** The status codes the generator uses for the responses it infers. */
export interface ErrorStatusOptions {
  /** Answered when a request body fails its schema: `422` by default, as the error handler answers. */
  bodyValidation: number
  /**
   * Answered when path parameters, the query string or headers fail their schema: `400` by default, as the error
   * handler answers.
   */
  parameterValidation: number
  /** Answered when authentication is required and absent or rejected. */
  unauthorized: number
  /** Answered when an authenticated caller fails the route's policy. */
  forbidden: number
}

/** Who may read the document and its UI. */
export interface OpenAPISecurityOptions {
  /** Which authentication schemes may satisfy the requirement, by the names given to `Authentication(...)`. */
  schemes?: string[]
  roles?: string[]
  policy?: string | string[]
}

/** The resolved configuration of one document. */
export interface OpenAPIOptions {
  version: OpenAPIVersion
  info: InfoObject
  servers: ServerObject[]
  externalDocs?: ExternalDocumentationObject
  /** Document-level security, applied to any operation that does not state its own. */
  security?: SecurityRequirementObject[]
  /** Tags declared up front, merged with those derived from `@APIGroup`. */
  tags: TagObject[]
  /** Schemes declared explicitly, merged over any derived from `Authentication(...)`. */
  securitySchemes: Record<string, SecuritySchemeObject>
  /** Whether to derive `securitySchemes` from the application's registered authentication schemes. */
  deriveSecuritySchemes: boolean

  /**
   * Where the document and the UI are served. A path of `undefined` disables that endpoint; with all three off the
   * document is still generated and readable through `OpenAPIProvider`.
   */
  routes: {
    base: string
    json: string | undefined
    yaml: string | undefined
    docs: string | undefined
  }

  /** Configuration handed to the documentation UI as it is. Its keys are Scalar's. */
  ui: Record<string, unknown> | undefined

  /** Protection for the document endpoints, or `undefined` when they are public. */
  secure: OpenAPISecurityOptions | undefined
  /** Whether the user made an explicit public/secure choice, which decides if the startup warning fires. */
  secureExplicit: boolean

  infer: InferenceOptions
  errors: ErrorStatusOptions
  /** The body of an inferred error response, in place of the RFC 9457 problem the server renders. */
  errorSchema: AnySchema | undefined

  /** Whether each anonymous object schema that declares properties gets a generated name in `components.schemas`. */
  dedupeComponents: boolean

  /** Which of the server's routes this document describes. Every route when absent. */
  include?: (route: Route) => boolean

  /** Overrides the derived `operationId`. */
  operationId?: (route: Route) => string
  /**
   * Overrides the derived tag for a group. `routes` are the group's routes on this server, before `include` filters
   * them.
   */
  tagFor?: (group: RouteGroup, routes: readonly Route[]) => string
  /** Overrides the component name a schema is hoisted under. */
  schemaName?: (schema: SchemaObject) => string | undefined

  /**
   * A hand-written document to serve instead of generating one, or the file to read it from. When present,
   * nothing is derived from the application's routes.
   */
  source: OpenAPISource | undefined
  /** Changes the finished document, generated or imported: it returns another one, or changes the one it is given. */
  transformDocument?: (document: OpenAPIDocument) => OpenAPIDocument | void
  /** Whether to validate the finished document at start-up. `undefined` validates a generated one only. */
  validate: boolean | undefined

  /** Raw components merged into the generated ones, for the parts the generator never produces. */
  components: ComponentsObject | undefined
}

/**
 * The part of {@link OpenAPIOptions} that a configuration tree can hold, for `OpenAPIOptionsBuilder.config()`. `json`,
 * `yaml` and `docs` take `false` to switch that endpoint off.
 */
export interface OpenAPIConfig {
  version?: OpenAPIVersion
  info?: ReadonlyConfig<InfoObject>
  servers?: readonly ReadonlyConfig<ServerObject>[]
  externalDocs?: ReadonlyConfig<ExternalDocumentationObject>
  security?: readonly ReadonlyConfig<SecurityRequirementObject>[]
  tags?: readonly ReadonlyConfig<TagObject>[]
  securitySchemes?: Readonly<Record<string, ReadonlyConfig<SecuritySchemeObject>>>
  deriveSecuritySchemes?: boolean
  routes?: {
    base?: string
    json?: string | false
    yaml?: string | false
    docs?: string | false
  }
  ui?: Readonly<Record<string, unknown>>
  infer?: Partial<InferenceOptions>
  errors?: Partial<ErrorStatusOptions>
  dedupeComponents?: boolean
  validate?: boolean
}

/** Where an imported document comes from. */
export type OpenAPISource = { kind: 'document'; document: OpenAPIDocument } | { kind: 'file'; path: string }

export const DEFAULT_OPENAPI_VERSION: OpenAPIVersion = '3.1.1'

/**
 * The options a document starts from. The paths of a named one hold its name, as in `/openapi/<name>.json` and
 * `/docs/<name>`.
 */
export function defaultOpenAPIOptions(name: string = DEFAULT_DOCUMENT_NAME): OpenAPIOptions {
  const named = name !== DEFAULT_DOCUMENT_NAME

  return {
    version: DEFAULT_OPENAPI_VERSION,
    info: { title: 'API', version: '0.0.0' },
    servers: [],
    tags: [],
    securitySchemes: {},
    deriveSecuritySchemes: true,
    routes: {
      base: '/',
      json: named ? `/openapi/${name}.json` : '/openapi.json',
      yaml: named ? `/openapi/${name}.yaml` : '/openapi.yaml',
      docs: named ? `/docs/${name}` : '/docs',
    },
    ui: undefined,
    secure: undefined,
    secureExplicit: false,
    infer: { validation: true, auth: true },
    errors: { bodyValidation: 422, parameterValidation: 400, unauthorized: 401, forbidden: 403 },
    errorSchema: undefined,
    dedupeComponents: false,
    source: undefined,
    validate: undefined,
    components: undefined,
  }
}

/**
 * The authorization of the document endpoints, or `undefined` when they are public. With no role and no policy, it asks
 * for what a bare `@Authorize()` does.
 */
export function toRouteAuthz(secure: OpenAPISecurityOptions | undefined): RouteAuthzOptions | undefined {
  if (secure === undefined) {
    return undefined
  }

  // Built even when `secure` sets nothing: every field unset still protects the endpoints, `undefined` would open them.
  return {
    schemes: secure.schemes,
    roles: secure.roles,
    policy: secure.policy,
  }
}
