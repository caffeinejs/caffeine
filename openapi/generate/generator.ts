import {
  defaultProblemFormats,
  routeURL,
  type AuthSchemeDescriptor,
  type IRoute,
  type IRouteGroup,
} from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

import type { APIGroupDetail, OperationDetail } from '../decorators/detail.js'
import { ErrOpenAPIConfiguration, ErrOpenAPIOperationConflict } from '../errors.js'
import type { OpenAPIOptions } from '../options.js'
import type {
  ComponentsObject,
  HTTPMethod,
  OpenAPIDocument,
  OperationObject,
  ParameterObject,
  PathItemObject,
  ResponseObject,
  SchemaObject,
  SecurityRequirementObject,
  SecuritySchemeObject,
  TagObject,
} from '../spec/spec.js'
import { ComponentRegistry } from './components.js'
import { defaultOperationId, operationSite, routerBaseName } from './naming.js'
import { deriveParameters } from './parameters.js'
import { translatePath } from './paths.js'
import { carriesBody, deriveRequestBody } from './request_body.js'
import { deriveResponses } from './responses.js'
import { authorizationNote, buildSecuritySchemes, deriveSecurity } from './security.js'

const DEFAULT_PROBLEM_MEDIA_TYPES = [...defaultProblemFormats().values()].map(format => format.mediaType)

/** The eight methods a 3.1 PathItem can hold. Anything else needs 3.2's `additionalOperations`. */
const FIXED_METHODS = new Set<string>(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])

export interface GenerateInput {
  routeGroups: Array<IRouteGroup<unknown>>
  options: OpenAPIOptions
  /** How each registered authentication scheme expects credentials, when the application configured any. */
  schemes?: Map<string, AuthSchemeDescriptor>
  /**
   * The media types the server negotiates an error it renders among, as error handling registered them. The
   * built-in formats when absent.
   */
  problemMediaTypes?: readonly string[]
  /** Collects non-fatal problems — a route the target version cannot represent, for instance. */
  onWarning?: (message: string) => void
}

/**
 * Builds the OpenAPI document from the routes the application already declared.
 *
 * Pure: no server, no container, no I/O. That keeps it testable against hand-built `IRouteGroup[]` fixtures and
 * leaves the door open for a CLI that emits the document without starting a server.
 *
 * The package's own document-serving routes reach `routeGroups` like any other registered route; their group
 * is marked hidden, so it is skipped here the way any hidden group is. A group or route another feature marked
 * `detail.http.internal` — a single-page application's shell — is skipped the same way, and so is a route whose
 * schema says `hide: true` or one `options.include` leaves out.
 */
export function generateDocument(input: GenerateInput): OpenAPIDocument {
  const { options } = input
  const warn = input.onWarning ?? (() => undefined)
  const registry = new ComponentRegistry(options.dedupeComponents, options.schemaName)
  const securitySchemes = buildSecuritySchemes(input.schemes, options)

  const paths: Record<string, PathItemObject> = {}
  const tags = new Map<string, TagObject>(options.tags.map(tag => [tag.name, tag]))
  const operationIds = new Map<string, string>()
  const explicitHead = explicitHeadTemplates(input.routeGroups)
  const pendingHeads: PendingHead[] = []

  for (const router of input.routeGroups) {
    const group = router.detail?.openapi
    if (group?.hidden === true || router.detail?.http?.internal === true) {
      continue
    }

    const { include } = options
    const routes =
      include === undefined
        ? router.routes
        : router.routes.filter(route => include(router, route, routeURL(router.prefix, router.path, route.path)))
    if (routes.length === 0 && include !== undefined) {
      continue
    }

    const tagName = options.tagFor?.(router) ?? group?.name ?? routerBaseName(router)
    if (group !== undefined && !tags.has(tagName)) {
      tags.set(tagName, tagObject(tagName, group, options))
    }

    for (const route of routes) {
      const detail = route.detail?.openapi
      if (detail?.hidden === true || route.schema?.hide === true || route.detail?.http?.internal === true) {
        continue
      }

      const pending = addRoute({
        router,
        route,
        group,
        detail,
        tagName,
        paths,
        registry,
        operationIds,
        securitySchemes,
        input,
        warn,
      })
      if (pending !== undefined) {
        pendingHeads.push(pending)
      }
    }
  }

  for (const { templates, operation, operationId, site } of pendingHeads) {
    const free = templates.filter(template => !explicitHead.has(template) && paths[template]?.head === undefined)
    if (free.length === 0) {
      continue
    }

    const headID = `${operationId}_head`
    const existing = operationIds.get(headID)
    if (existing !== undefined) {
      throw new ErrOpenAPIOperationConflict(headID, existing, site)
    }
    operationIds.set(headID, site)

    for (const template of free) {
      paths[template]!.head = {
        ...operation,
        operationId: headID,
        responses: headResponses(operation.responses ?? {}),
      }
    }
  }

  const schemas = registry.build()
  // Raw components merged last, so an application can supply the parts the generator never produces
  // (responses, parameters, examples) and override a generated one where it needs to.
  const components = mergeComponents(schemas, securitySchemes, options.components)

  return {
    openapi: options.version,
    info: options.info,
    ...(options.servers.length > 0 ? { servers: options.servers } : {}),
    ...(options.security === undefined ? {} : { security: options.security }),
    paths,
    ...(components === undefined ? {} : { components }),
    ...(tags.size > 0 ? { tags: [...tags.values()] } : {}),
    ...(options.externalDocs === undefined ? {} : { externalDocs: options.externalDocs }),
  }
}

interface AddRouteInput {
  router: IRouteGroup<unknown>
  route: IRoute<unknown>
  group: APIGroupDetail | undefined
  detail: OperationDetail | undefined
  tagName: string
  paths: Record<string, PathItemObject>
  registry: ComponentRegistry
  operationIds: Map<string, string>
  securitySchemes: Record<string, SecuritySchemeObject> | undefined
  input: GenerateInput
  warn: (message: string) => void
}

/** A GET route's HEAD, documented after every route so an explicit HEAD keeps its own operation. */
interface PendingHead {
  readonly templates: readonly string[]
  readonly operation: OperationObject
  readonly operationId: string
  readonly site: string
}

/**
 * The templates an explicit HEAD route answers on, from every group before any is hidden or filtered out. A HEAD
 * constrained to a host or a version displaces the GET's twin only for that host or version, so it does not count.
 */
function explicitHeadTemplates(routeGroups: GenerateInput['routeGroups']): Set<string> {
  const templates = new Set<string>()

  for (const router of routeGroups) {
    for (const route of router.routes) {
      if (!route.method.some(method => method.toUpperCase() === 'HEAD') || (route.options.constraints?.size ?? 0) > 0) {
        continue
      }

      for (const template of translatePath(routeURL(router.prefix, router.path, route.path)).templates) {
        templates.add(template)
      }
    }
  }

  return templates
}

/** What a HEAD answers of its GET's responses: the headers, never a body, and no range answers. */
function headResponses(responses: Record<string, ResponseObject>): Record<string, ResponseObject> {
  return Object.fromEntries(
    Object.entries(responses)
      .filter(([status]) => status !== '206' && status !== '416')
      .map(([status, { content: _content, ...response }]) => [status, response]),
  )
}

function addRoute(ctx: AddRouteInput): PendingHead | undefined {
  const { router, route, group, detail, input, warn } = ctx
  const { options } = input

  const url = routeURL(router.prefix, router.path, route.path)
  const { templates, parameters: pathParams } = translatePath(url)
  const site = operationSite(router, route)

  const operationId = detail?.operationId ?? options.operationId?.(router, route) ?? defaultOperationId(router, route)

  const existing = ctx.operationIds.get(operationId)
  if (existing !== undefined) {
    throw new ErrOpenAPIOperationConflict(operationId, existing, site)
  }
  ctx.operationIds.set(operationId, site)

  const context = `${route.method[0] ?? 'GET'} ${url}`
  const derivedParameters = deriveParameters(route, pathParams, ctx.registry, context)

  const operation: OperationObject = {
    operationId,
    tags: detail?.tags ?? [ctx.tagName],
    ...(detail?.summary === undefined ? {} : { summary: detail.summary }),
    ...(describe(detail, route) === undefined ? {} : { description: describe(detail, route) }),
    ...(detail?.externalDocs === undefined ? {} : { externalDocs: detail.externalDocs }),
    ...((detail?.deprecated ?? group?.deprecated) ? { deprecated: true } : {}),
    ...(derivedParameters.length > 0 || detail?.parameters !== undefined
      ? { parameters: mergeParameters(derivedParameters, detail?.parameters) }
      : {}),
    responses: deriveResponses(
      route,
      options,
      ctx.registry,
      context,
      input.problemMediaTypes ?? DEFAULT_PROBLEM_MEDIA_TYPES,
      group?.responses,
      detail?.responses,
    ),
    ...extensionsOf(detail),
  }

  const requestBody = deriveRequestBody(route, ctx.registry, context)
  if (requestBody !== undefined) {
    operation.requestBody =
      detail?.requestBody === undefined
        ? requestBody
        : { ...requestBody, ...detail.requestBody, content: { ...requestBody.content, ...detail.requestBody.content } }
  }

  const security = detail?.security ?? deriveSecurity(route, ctx.securitySchemes) ?? group?.security
  if (security !== undefined) {
    operation.security = security
  }

  const servers = detail?.servers ?? group?.servers
  if (servers !== undefined) {
    operation.servers = servers
  }

  // A route serving a bodyless method and a body-carrying one documents the body on the latter only.
  const { requestBody: _requestBody, ...withoutBody } = operation

  for (const template of templates) {
    const item = (ctx.paths[template] ??= {})

    for (const method of route.method) {
      const lower = method.toLowerCase()

      if (FIXED_METHODS.has(lower)) {
        item[lower as HTTPMethod] = carriesBody(method) ? operation : withoutBody
        continue
      }

      // 3.1's PathItem has only the eight fixed verb fields, so there is nowhere legal to put a QUERY (or
      // LOCK, or REPORT) operation. Emitting it anyway would produce a document that fails validation, and
      // silently dropping it would be worse — so it is dropped loudly.
      if (options.version === '3.1.1') {
        warn(
          errMessage(
            `Route "${method} ${url}" (${site}) is omitted from the OpenAPI document: ` +
              `OpenAPI 3.1.1 cannot represent the "${method}" method`,
          )
            .solutions(
              'Set .version("3.2.0") on the OpenAPI builder, which represents it via additionalOperations',
              'Hide the route with @Operation({ hidden: true }) to omit it deliberately',
            )
            .build(),
        )
        continue
      }

      // carriesBody() is true for every method outside the fixed verbs: this operation keeps its body.
      item.additionalOperations ??= {}
      item.additionalOperations[method.toUpperCase()] = operation
    }
  }

  const methods = route.method.map(method => method.toUpperCase())
  return route.detail?.http?.head === true && methods.includes('GET') && !methods.includes('HEAD')
    ? { templates, operation: withoutBody, operationId, site }
    : undefined
}

/** The operation's description, with the authorization note appended when the route requires more than auth. */
function describe(detail: OperationDetail | undefined, route: IRoute<unknown>): string | undefined {
  const note = authorizationNote(route)
  const described = detail?.description

  if (described === undefined) {
    return note
  }

  return note === undefined ? described : `${described}\n\n${note}`
}

/** Authored parameters are merged over derived ones by `(name, in)`, never appended blindly. */
function mergeParameters(derived: ParameterObject[], authored: OperationDetail['parameters']): ParameterObject[] {
  if (authored === undefined) {
    return derived
  }

  const merged = new Map(derived.map(p => [`${p.in}:${p.name}`, p]))

  for (const parameter of authored) {
    const id = `${parameter.in}:${parameter.name}`
    const existing = merged.get(id)
    merged.set(id, { ...existing, ...parameter } as ParameterObject)
  }

  return [...merged.values()]
}

function tagObject(name: string, group: APIGroupDetail, options: OpenAPIOptions): TagObject {
  return {
    name,
    ...(group.description === undefined ? {} : { description: group.description }),
    // `summary` on a tag arrived in 3.2; emitting it under 3.1 makes the document invalid.
    ...(group.summary === undefined || options.version === '3.1.1' ? {} : { summary: group.summary }),
    ...(group.externalDocs === undefined ? {} : { externalDocs: group.externalDocs }),
    ...extensionsOf(group),
  }
}

/** Copies the `x-` prefixed keys off an authored detail object. */
function extensionsOf(detail: object | undefined): Record<string, unknown> {
  if (detail === undefined) {
    return {}
  }

  return Object.fromEntries(Object.entries(detail).filter(([key]) => key.startsWith('x-')))
}

/**
 * Rejects a configuration that cannot produce a valid document, before the server starts listening.
 *
 * Only checks that survive to the finished document belong here — a template placeholder with no Parameter
 * Object makes the document invalid, and finding that out from a consumer's validator later is strictly worse
 * than finding it out at boot.
 */
export function validateDocument(document: OpenAPIDocument): void {
  const definedSchemes = new Set(Object.keys(document.components?.securitySchemes ?? {}))

  const assertSchemes = (requirements: SecurityRequirementObject[] | undefined, where: string): void => {
    for (const requirement of requirements ?? []) {
      for (const name of Object.keys(requirement)) {
        if (!definedSchemes.has(name)) {
          throw new ErrOpenAPIConfiguration(
            errMessage(
              `Cannot generate OpenAPI document: ${where} requires the security scheme "${name}", ` +
                'which components.securitySchemes does not define',
            )
              .solutions(
                `Declare it with .securityScheme("${name}", { ... }) on the OpenAPI builder`,
                'Register it through .install(Authentication(...)) so it can be described automatically',
              )
              .reference('@caffeinejs/openapi', ErrOpenAPIConfiguration)
              .build(),
          )
        }
      }
    }
  }

  assertSchemes(document.security, 'the document')

  for (const [template, item] of Object.entries(document.paths ?? {})) {
    const declared = new Set<string>()
    const operations = [
      ...Object.entries(item)
        .filter(([key]) => FIXED_METHODS.has(key))
        .map(([, op]) => op as OperationObject),
      ...Object.values(item.additionalOperations ?? {}),
    ]

    for (const operation of operations) {
      assertSchemes(operation.security, `operation "${operation.operationId ?? template}"`)

      for (const parameter of operation.parameters ?? []) {
        if (parameter.in === 'path') {
          declared.add(parameter.name)
        }
      }
    }

    for (const [, name] of template.matchAll(/\{([^}]+)\}/g)) {
      if (operations.length > 0 && !declared.has(name)) {
        throw new ErrOpenAPIConfiguration(
          errMessage(`Cannot generate OpenAPI document: path "${template}" declares no parameter for "{${name}}"`)
            .solutions(
              `Add "${name}" to the route's @Schema({ params }) so it is described`,
              `Add it via @Operation({ parameters: [{ name: "${name}", in: "path" }] })`,
            )
            .reference('@caffeinejs/openapi', ErrOpenAPIConfiguration)
            .build(),
        )
      }
    }
  }
}

/** Combines the generated components with any the application supplied. Supplied entries win. */
function mergeComponents(
  schemas: Record<string, SchemaObject> | undefined,
  securitySchemes: Record<string, SecuritySchemeObject> | undefined,
  extra: ComponentsObject | undefined,
): ComponentsObject | undefined {
  const components: ComponentsObject = {
    ...(schemas === undefined ? {} : { schemas }),
    ...(securitySchemes === undefined ? {} : { securitySchemes }),
  }

  for (const [key, value] of Object.entries(extra ?? {})) {
    const existing = components[key as keyof ComponentsObject]
    components[key as keyof ComponentsObject] =
      isRecord(existing) && isRecord(value) ? { ...existing, ...value } : value
  }

  return Object.keys(components).length === 0 ? undefined : components
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
