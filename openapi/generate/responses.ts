import { hasFileSchema } from '@caffeinejs/application/schema'
import {
  isRouteResponse,
  mediaTypeEssence,
  ProblemSchema,
  statusPhrase,
  type Route,
  type RouteResponse,
} from '@caffeinejs/http'

import type { ResponseDetail } from '../decorators/detail.js'
import type { OpenAPIOptions } from '../options.js'
import type { HeaderObject, MediaTypeObject, ResponseObject, SchemaObject } from '../spec/spec.js'
import type { ComponentRegistry } from './components.js'

/** What a range of statuses is called, for one nobody described. */
const RANGES: Record<string, string> = {
  '1XX': 'Informational',
  '2XX': 'Success',
  '3XX': 'Redirection',
  '4XX': 'Client Error',
  '5XX': 'Server Error',
}

/** Derives an operation's responses from what its route declares, and adds those `options.infer` asks for. */
export function deriveResponses(
  route: Route,
  options: OpenAPIOptions,
  registry: ComponentRegistry,
  context: string,
  problemMediaTypes: readonly string[],
  operationResponses: Record<number | string, ResponseDetail> | undefined,
): Record<string, ResponseObject> {
  const responses = new Map<string, ResponseObject>()

  // 1. Success, from @Status and @Produces. A 204 carries no content by definition. A route whose entries are all
  // response objects lists every status it answers, so none is assumed, unless it declared a status of its own.
  const successStatus = String(route.statusCode ?? 200)
  const successTypes = responseMediaTypes(route)
  const headers = deriveHeaders(route)
  const entries = Object.values(route.schema?.response ?? {})
  const objects = new Set<string>()

  if (route.statusCode !== undefined || entries.length === 0 || !entries.every(isRouteResponse)) {
    responses.set(successStatus, {
      description: reasonOf(successStatus) ?? 'Success',
      ...(headers === undefined ? {} : { headers }),
      ...(successStatus === '204' ? {} : { content: emptyContent(successTypes) }),
    })
  }

  // 2. Declared response schemas, and response objects as written.
  for (const [status, authored] of Object.entries(route.schema?.response ?? {})) {
    const key = normalizeStatus(status)

    if (isRouteResponse(authored)) {
      responses.set(key, responseOf(authored, key, status, options, registry, context, problemMediaTypes))
      objects.add(key)
      continue
    }

    const schema = registry.register(authored, 'output', `${context} response.${status}`)
    const existing = responses.get(key)

    responses.set(key, {
      description: existing?.description ?? reasonOf(key) ?? 'Response',
      ...(existing?.headers === undefined ? {} : { headers: existing.headers }),
      ...(key === '204'
        ? {}
        : {
            content: Object.fromEntries(
              contentTypesFor(key, successStatus, successTypes).map(type => [type, { schema }]),
            ),
          }),
    })
  }

  // The route's own headers sit under the success response an author wrote as an object, the author's winning.
  const success = responses.get(successStatus)
  if (objects.has(successStatus) && success !== undefined && headers !== undefined) {
    const authored = new Set(Object.keys(success.headers ?? {}).map(name => name.toLowerCase()))
    const merged = {
      ...success.headers,
      ...Object.fromEntries(Object.entries(headers).filter(([name]) => !authored.has(name.toLowerCase()))),
    }
    responses.set(successStatus, { ...success, headers: merged })
  }

  // 3. Inferred, never overwriting anything declared. A failed body and failed parameters answer apart, and a file body
  // is streamed, never validated.
  const body = route.schema?.body
  if (options.infer.validation && body !== undefined && !hasFileSchema(body)) {
    addInferred(responses, String(options.errors.bodyValidation), options, registry, context, problemMediaTypes)
  }

  if (options.infer.validation && hasParameterSchema(route)) {
    addInferred(responses, String(options.errors.parameterValidation), options, registry, context, problemMediaTypes)
  }

  if (options.infer.auth && route.authorization.hasProtection) {
    addInferred(responses, String(options.errors.unauthorized), options, registry, context, problemMediaTypes)
    addInferred(responses, String(options.errors.forbidden), options, registry, context, problemMediaTypes)
  }

  // 4. Authored detail, merged over everything.
  applyDetail(responses, operationResponses)

  return Object.fromEntries([...responses].sort(byStatus))
}

/** A response object as written: its description, its headers and its media types, each with its schema or `{}`. */
function responseOf(
  entry: RouteResponse,
  key: string,
  status: string,
  options: OpenAPIOptions,
  registry: ComponentRegistry,
  context: string,
  problemMediaTypes: readonly string[],
): ResponseObject {
  const headers = Object.entries(entry.headers ?? {}).map(([name, { description, schema }]): [string, HeaderObject] => [
    name,
    {
      ...(description === undefined ? {} : { description }),
      schema:
        schema === undefined
          ? { type: 'string' }
          : registry.register(schema, 'output', `${context} response.${status} header ${name}`),
    },
  ])

  const bodyless = key === '204' || key === '205' || key === '304'
  const content = entry.content ?? {}
  const problem =
    isErrorStatus(key) &&
    problemMediaTypes.every(type =>
      Object.keys(content).some(
        listed => mediaTypeEssence(listed) === mediaTypeEssence(type) && content[listed]?.schema === undefined,
      ),
    )

  let problemSchema: SchemaObject | undefined
  const problemOf = (): SchemaObject =>
    (problemSchema ??= registry.register(
      options.errorSchema ?? ProblemSchema,
      'output',
      `${context} response.${status}`,
    ))

  return {
    description: entry.description ?? reasonOf(key) ?? 'Response',
    ...(headers.length === 0 ? {} : { headers: Object.fromEntries(headers) }),
    ...(bodyless || entry.content === undefined
      ? {}
      : {
          content: Object.fromEntries(
            Object.entries(content).map(([type, { schema }]): [string, MediaTypeObject] => [
              type,
              schema !== undefined
                ? { schema: registry.register(schema, 'output', `${context} response.${status} ${type}`) }
                : problem && problemMediaTypes.some(listed => mediaTypeEssence(listed) === mediaTypeEssence(type))
                  ? problemContent(type, problemOf)
                  : {},
            ]),
          ),
        }),
  }
}

/** Whether a status is an error: a `4XX` or `5XX` range, or a number from 400 to 599. */
function isErrorStatus(status: string): boolean {
  return (
    status === '4XX' || status === '5XX' || (/^\d+$/.test(status) && Number(status) >= 400 && Number(status) <= 599)
  )
}

function addInferred(
  responses: Map<string, ResponseObject>,
  status: string,
  options: OpenAPIOptions,
  registry: ComponentRegistry,
  context: string,
  problemMediaTypes: readonly string[],
): void {
  if (responses.has(status)) {
    return
  }

  let schema: SchemaObject | undefined
  const problem = (): SchemaObject =>
    (schema ??= registry.register(options.errorSchema ?? ProblemSchema, 'output', `${context} response.${status}`))

  responses.set(status, {
    description: reasonOf(status) ?? 'Error',
    content: Object.fromEntries(problemMediaTypes.map(mediaType => [mediaType, problemContent(mediaType, problem)])),
  })
}

// The server picks the format from `Accept`, so the document lists every one. The two JSON formats are the problem
// itself, Markdown is text, and a format the application added has a shape only its serializer knows.
function problemContent(mediaType: string, schema: () => SchemaObject): MediaTypeObject {
  switch (mediaTypeEssence(mediaType)) {
    case 'application/json':
    case 'application/problem+json':
      return { schema: schema() }
    case 'text/markdown':
      return { schema: { type: 'string' } }
    default:
      return {}
  }
}

function applyDetail(
  responses: Map<string, ResponseObject>,
  detail: Record<number | string, ResponseDetail> | undefined,
): void {
  for (const [status, authored] of Object.entries(detail ?? {})) {
    const key = normalizeStatus(status)
    const existing = responses.get(key)

    responses.set(key, {
      ...existing,
      ...authored,
      description: authored.description ?? existing?.description ?? reasonOf(key) ?? 'Response',
      ...(authored.content === undefined
        ? existing?.content === undefined
          ? {}
          : { content: existing.content }
        : { content: { ...existing?.content, ...authored.content } }),
    })
  }
}

/** The media types of a response body: the route's own for a success, and JSON for any other status. */
function contentTypesFor(status: string, successStatus: string, successTypes: string[]): string[] {
  if (status === successStatus || status.startsWith('2')) {
    return successTypes
  }

  return ['application/json']
}

/** The media types a route produces: the one `@Produces` declares, else JSON. */
function responseMediaTypes(route: Route): string[] {
  return route.contentType !== '' ? [route.contentType] : ['application/json']
}

function emptyContent(types: string[]): Record<string, Record<string, never>> {
  return Object.fromEntries(types.map(type => [type, {}]))
}

/** The response headers a route declares with `@Header`, without their values. */
function deriveHeaders(route: Route): Record<string, HeaderObject> | undefined {
  if (route.header === undefined || route.header.size === 0) {
    return undefined
  }

  const headers: Record<string, HeaderObject> = {}
  for (const name of route.header.keys()) {
    // `content-type` is expressed by the content map itself; the specification says to ignore it here.
    if (name.toLowerCase() === 'content-type') {
      continue
    }
    headers[name] = { schema: { type: 'string' } }
  }

  return Object.keys(headers).length === 0 ? undefined : headers
}

// The standard name of a status or a range, for a response nobody described.
function reasonOf(status: string): string | undefined {
  return /^\d+$/.test(status) ? statusPhrase(Number(status)) : RANGES[status]
}

/** A route schema accepts `4xx`; the specification writes it `4XX`. */
function normalizeStatus(status: string): string {
  return /^[1-5]xx$/i.test(status) ? status.toUpperCase() : status
}

function hasParameterSchema(route: Route): boolean {
  const schema = route.schema
  if (schema === undefined) {
    return false
  }

  return schema.params !== undefined || schema.querystring !== undefined || schema.headers !== undefined
}

// Numeric statuses ascending, then the wildcard ranges, then `default` — the order a reader expects.
function byStatus([a]: [string, ResponseObject], [b]: [string, ResponseObject]): number {
  const rank = (status: string) => (status === 'default' ? 2 : /^\d+$/.test(status) ? 0 : 1)
  const diff = rank(a) - rank(b)

  return diff !== 0 ? diff : a.localeCompare(b, undefined, { numeric: true })
}
