import type { AnySchema } from '@caffeinejs/application/schema'
import type { Route, RouteGroup } from '@caffeinejs/http'

import { DEFAULT_DOCUMENT_NAME } from './_default_name.js'
import {
  defaultOpenAPIOptions,
  type ErrorStatusOptions,
  type InferenceOptions,
  type OpenAPIConfig,
  type OpenAPIOptions,
} from './options.js'
import { OpenAPISecurityBuilder } from './security_builder.js'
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

/**
 * Materializes a {@link OpenAPIOptionsBuilder} into the {@link OpenAPIOptions} it built.
 *
 * A symbol, not a public `.build()` method: the builder's only public surface is the fluent setters, so a
 * plain `.build()` alongside them would read as one more chainable option rather than the terminal call it is.
 */
export const kBuild = Symbol('caffeine.openapi.build')

/** What the fluent methods set, and nothing else: the keyed blocks hold only the keys a method wrote. */
type FluentOptions = Partial<Omit<OpenAPIOptions, 'routes' | 'infer' | 'errors'>> & {
  routes?: OpenAPIConfig['routes']
  infer?: Partial<InferenceOptions>
  errors?: Partial<ErrorStatusOptions>
}

/**
 * Fluent authoring for {@link OpenAPIOptions}, e.g. `openapi(o => o.version('3.2.0').info({...}))`.
 *
 * Most of what ends up in the document is not configured here at all — it is read from the routes the
 * application already declares. This builder covers the document-level facts nothing else can know (title,
 * version, servers), where the document is served, and who may read it.
 *
 * What a fluent method sets is final: {@link config} fills in only what no method set.
 */
export class OpenAPIOptionsBuilder {
  readonly #name: string
  readonly #options: FluentOptions = {}
  #config: Partial<OpenAPIConfig> | undefined

  /** @param name - The document the options are for, which decides its default paths. */
  constructor(name: string = DEFAULT_DOCUMENT_NAME) {
    this.#name = name
  }

  /**
   * Reads the settings from a node of the configuration tree, e.g. `config.app.openapi`.
   *
   * Every other method on this builder wins over what the node carries. Keyed blocks (`routes`, `ui`, `infer`,
   * `errors`, `securitySchemes`) merge key by key; a list (`servers`, `tags`, `security`) set by a method replaces
   * the configured one.
   */
  config(config: Partial<OpenAPIConfig>): this {
    this.#config = config
    return this
  }

  /** The OpenAPI version to emit. Defaults to `3.1.1`; `3.2.0` unlocks the QUERY method and 3.2-only fields. */
  version(version: OpenAPIVersion): this {
    this.#options.version = version
    return this
  }

  /** The document's `info` block. Title and version are required by the specification. */
  info(info: InfoObject): this {
    this.#options.info = info
    return this
  }

  /** Adds a server the API is reachable at. Call it more than once for more than one. */
  server(url: string | ServerObject, description?: string): this {
    ;(this.#options.servers ??= []).push(
      typeof url === 'string' ? { url, ...(description === undefined ? {} : { description }) } : url,
    )
    return this
  }

  externalDocs(externalDocs: ExternalDocumentationObject): this {
    this.#options.externalDocs = externalDocs
    return this
  }

  /**
   * Document-level security, applied to any operation that does not state its own. Usually unnecessary:
   * `@Authorize` / `@Roles` / `@AllowAnonymous` already describe each route.
   */
  security(...requirements: SecurityRequirementObject[]): this {
    this.#options.security = requirements
    return this
  }

  /** Declares a tag up front, so its description exists even before a controller uses it. */
  tag(tag: TagObject): this {
    ;(this.#options.tags ??= []).push(tag)
    return this
  }

  /**
   * Declares a security scheme explicitly. Merged over the schemes derived from `Authentication(...)`, so it
   * is the way to describe one the framework cannot — notably a bare `addStrategy` handler.
   */
  securityScheme(name: string, scheme: SecuritySchemeObject): this {
    this.#options.securitySchemes = { ...this.#options.securitySchemes, [name]: scheme }
    return this
  }

  /** Whether to derive `securitySchemes` from the application's registered schemes. On by default. */
  deriveSecuritySchemes(derive = true): this {
    this.#options.deriveSecuritySchemes = derive
    return this
  }

  /** Mounts every document endpoint under a common prefix. */
  base(path: string): this {
    this.#options.routes = { ...this.#options.routes, base: path }
    return this
  }

  /**
   * Where the JSON document is served; `false` disables it. A document none of whose endpoints is served is still
   * generated, for a consumer that reads it through `OpenAPIProvider`.
   */
  json(path: string | false): this {
    this.#options.routes = { ...this.#options.routes, json: path }
    return this
  }

  /** Where the YAML document is served; `false` disables it. */
  yaml(path: string | false): this {
    this.#options.routes = { ...this.#options.routes, yaml: path }
    return this
  }

  /** Where the documentation UI is served; `false` disables it and drops the Scalar dependency entirely. */
  docs(path: string | false): this {
    this.#options.routes = { ...this.#options.routes, docs: path }
    return this
  }

  /**
   * Configuration passed straight through to the documentation UI, merged over what the page already sets.
   *
   * Untyped on purpose. These are Scalar's own options — a large surface that changes between releases — and
   * a hand-written mirror of them here would reject valid configuration as often as it caught a typo. Consult
   * Scalar's documentation for the keys; this package only forwards them.
   *
   * The page sets `proxyUrl: ''` before merging, so requests go straight from the browser. Overriding that
   * relays every "Try it" request — its URL, headers and credentials — through whichever host is named.
   */
  ui(configuration: Record<string, unknown>): this {
    this.#options.ui = { ...this.#options.ui, ...configuration }
    return this
  }

  /**
   * Requires callers of the document endpoints to authenticate, and optionally to hold roles or satisfy
   * policies. The endpoints are ordinary routes, so this is enforced by the same pipeline as `@Authorize`.
   */
  secure(configure: ((security: OpenAPISecurityBuilder) => void) | string): this {
    const builder = new OpenAPISecurityBuilder()

    if (typeof configure === 'string') {
      builder.schemes(configure)
    } else {
      configure(builder)
    }

    this.#options.secure = builder.build()
    this.#options.secureExplicit = true

    return this
  }

  /**
   * States that the document is deliberately public. Functionally the default, but it silences the startup
   * warning an application gets for serving its API's shape unauthenticated while authentication is on.
   */
  public(): this {
    this.#options.secure = undefined
    this.#options.secureExplicit = true
    return this
  }

  /** Which responses to add that no schema declared. Both are on by default. */
  infer(infer: Partial<InferenceOptions>): this {
    this.#options.infer = { ...this.#options.infer, ...infer }
    return this
  }

  /**
   * The status codes used for inferred responses, over those set before. Set `bodyValidation` and
   * `parameterValidation` to match an error handler that answers a failed request validation differently.
   */
  errors(errors: Partial<ErrorStatusOptions>): this {
    this.#options.errors = { ...this.#options.errors, ...errors }
    return this
  }

  /** The body schema of an inferred error response, in place of the RFC 9457 problem the server renders. */
  errorSchema(schema: AnySchema): this {
    this.#options.errorSchema = schema
    return this
  }

  /** Names repeated anonymous object schemas into `components.schemas`. Off by default; names are generated. */
  dedupeComponents(dedupe = true): this {
    this.#options.dedupeComponents = dedupe
    return this
  }

  /**
   * Describes only the routes `fn` accepts, which is how one server's routes are split across several documents:
   *
   * ```ts
   * .use(openapi('admin', o => o.include(route => route.url.startsWith('/admin'))))
   * ```
   *
   * `route.url` is the route's path as the document lists it, without the base path and in route path syntax
   * (`/admin/orders/:id`). Match on it rather than on `route.group.path`, which leaves out a `@Prefix`.
   *
   * What hides a route still applies to what it accepts: `.config({ openapi: false })`, `.detail({ internal: true })`,
   * `@Operation({ hidden: true })`, `@APIGroup({ hidden: true })` and `@Schema({ hide: true })`.
   */
  include(fn: (route: Route) => boolean): this {
    this.#options.include = fn
    return this
  }

  /** Overrides the derived `operationId`. */
  operationId(fn: (route: Route) => string): this {
    this.#options.operationId = fn
    return this
  }

  /**
   * Overrides the derived tag for a group. `routes` are the group's routes on this server, before `include` filters
   * them.
   */
  tagFor(fn: (group: RouteGroup, routes: readonly Route[]) => string): this {
    this.#options.tagFor = fn
    return this
  }

  /**
   * Overrides the component name a schema is hoisted under. Return `undefined` to inline it instead.
   *
   * The default is the last segment of the schema's `$id`, which collides when two schemas end in the same
   * segment — `.../v1/Pet` and `.../v2/Pet` both want `Pet`, and that is a boot failure with no way out
   * otherwise.
   */
  schemaName(fn: (schema: SchemaObject) => string | undefined): this {
    this.#options.schemaName = fn
    return this
  }

  /** Merges raw components into the generated ones — responses, parameters, examples, and the rest. */
  components(components: ComponentsObject): this {
    this.#options.components = { ...this.#options.components, ...components }
    return this
  }

  /**
   * Serves a hand-written document instead of generating one. Nothing is derived from the application's
   * routes; `.transformDocument(...)` still runs.
   */
  document(document: OpenAPIDocument): this {
    this.#options.source = { kind: 'document', document }
    return this
  }

  /**
   * Serves a hand-written document read from a `.json` or `.yaml` file. The path is resolved against the
   * process's working directory unless absolute.
   */
  specification(specification: { path: string }): this {
    this.#options.source = { kind: 'file', path: specification.path }
    return this
  }

  /**
   * The last word on the document: runs on the finished object in every mode.
   *
   * Return a new document to replace it, or mutate the one given and return nothing. This is the seam for
   * anything the generator cannot see — a route a plugin registered straight onto the server, an
   * environment-specific server list, internal paths that should not ship.
   */
  transformDocument(fn: (document: OpenAPIDocument) => OpenAPIDocument | void): this {
    this.#options.transformDocument = fn
    return this
  }

  /**
   * Whether to run the boot-time validation. Defaults to on for a generated document and off for an imported
   * one, which may legitimately use constructs the validator rejects.
   */
  validate(validate = true): this {
    this.#options.validate = validate
    return this
  }

  [kBuild](): OpenAPIOptions {
    const defaults = defaultOpenAPIOptions(this.#name)
    const config = this.#config ?? {}
    const options = this.#options
    const routes = { ...defaults.routes, ...config.routes, ...options.routes }

    // The configuration's objects are read-only snapshots; the document is built from copies it can own.
    return {
      ...defaults,
      ...options,
      version: options.version ?? config.version ?? defaults.version,
      info: options.info ?? (structuredClone(config.info) as InfoObject | undefined) ?? defaults.info,
      servers: options.servers ?? (structuredClone(config.servers) as ServerObject[] | undefined) ?? [],
      externalDocs:
        options.externalDocs ?? (structuredClone(config.externalDocs) as ExternalDocumentationObject | undefined),
      security: options.security ?? (structuredClone(config.security) as SecurityRequirementObject[] | undefined),
      tags: options.tags ?? (structuredClone(config.tags) as TagObject[] | undefined) ?? [],
      securitySchemes: {
        ...(structuredClone(config.securitySchemes) as Record<string, SecuritySchemeObject> | undefined),
        ...options.securitySchemes,
      },
      deriveSecuritySchemes:
        options.deriveSecuritySchemes ?? config.deriveSecuritySchemes ?? defaults.deriveSecuritySchemes,
      routes: {
        base: routes.base,
        json: routes.json === false ? undefined : routes.json,
        yaml: routes.yaml === false ? undefined : routes.yaml,
        docs: routes.docs === false ? undefined : routes.docs,
      },
      ui: config.ui === undefined && options.ui === undefined ? undefined : { ...config.ui, ...options.ui },
      infer: { ...defaults.infer, ...config.infer, ...options.infer },
      errors: { ...defaults.errors, ...config.errors, ...options.errors },
      dedupeComponents: options.dedupeComponents ?? config.dedupeComponents ?? defaults.dedupeComponents,
      validate: options.validate ?? config.validate,
    }
  }
}
