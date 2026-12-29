import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import { isStandardSchema, isTypeBoxSchema, type AnySchema } from '@caffeinejs/application/schema'
import type { Ctor } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { PluginTarget } from '../../plugin_slot.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandlerRef } from '../error/handler.js'
import { mediaTypeEssence } from '../error/serializer.js'
import type { RouteGuard } from '../guards/guard.js'
import type { RequestHookName } from '../lifecycle/lifecycle.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import { isPlainObject } from './_merge.js'
import type { RouteDetail, RouteDetailInput, RouteGroupDetail } from './detail.js'
import type { RouteOptionsInput } from './options.js'
import type { VarsEntry } from './programmatic/vars.js'

/** A group of routes as authored, before it is compiled into an `IRouteGroup`. */
export interface RouteGroupSpec<R> {
  path: string
  prefix?: string
  routes: RouteSpec<R>[]
  accept: string[]
  contentType: string
  header?: Map<string, string | string[]>
  bodyLimit?: ByteSize
  timeout?: Duration
  authz?: RouteAuthz
  /** The options and the detail of the group and of the routers it is nested in, outermost first. */
  levels?: RouteGroupLevel[]
  errorHandlers?: Array<[Ctor<Error>, string | symbol]>
  catchBy?: ErrorHandlerRef[]
  guards?: RouteGuard[]
  /** A controller's `@Use(...)` entries, in the order written. */
  uses?: PluginTarget[]
  /** Hooks covering every route of the group, in the order written. */
  hooks?: AuthoredHooks
  /** A controller's methods that are hooks, `@OnRequest()` and its siblings, with the point each runs at. */
  methodHooks?: Array<[RequestHookName, string | symbol]>
  /** What labelled the group, keyed by whoever reads it: which server serves it, for one. */
  labels?: Map<symbol, unknown>
}

/** What one router or controller declared for its routes, as a group carries it. */
export interface RouteGroupLevel {
  readonly options: readonly RouteOptionsInput[]
  readonly detail?: readonly RouteDetailInput<RouteGroupDetail>[]
  /** The router or controller that declared it, named in a failure; the compiled group's name when unset. */
  readonly owner?: string
}

export interface RouteSpec<R> {
  path: string
  method: string[]
  accept: string[]
  contentType: string
  parameters: ParameterPickOptions<R>[]
  /** Identity within the group: a controller's method key, or the name a route was given. */
  name: string | symbol
  /**
   * The function this route calls. A source that resolves its target another way leaves it unset and supplies a
   * dispatch.
   */
  handle?: RouteInvoker
  schema?: RouteValidationSchema
  bodyLimit?: ByteSize
  timeout?: Duration
  header?: Map<string, string | string[]>
  statusCode?: number
  /** How the raw body reaches the handler. Set by `@Body(...)` or `.body(...)`. */
  bodyAs?: BodyMode
  authz?: RouteAuthz
  options?: RouteOptionsInput[]
  detail?: RouteDetailInput<RouteDetail>[]
  catchBy?: ErrorHandlerRef[]
  guards?: RouteGuard[]
  /** What its routers and the route itself add to `ctx.vars`, in the order they run. */
  vars?: readonly VarsEntry[]
  /** Hooks for this route alone, in the order written. */
  hooks?: AuthoredHooks
}

/** The function a route ultimately calls, with the picked arguments spread into it. */
export type RouteInvoker = (...args: unknown[]) => unknown

/**
 * What a route validates, one schema for each slot, and what it answers with. Each slot takes the `$t` dialect or any
 * Standard Schema; a Standard Schema response must convert to JSON Schema.
 */
export interface RouteValidationSchema {
  params?: AnySchema
  querystring?: AnySchema
  headers?: AnySchema
  body?: AnySchema
  /**
   * The answers by status: `{ 200: $t.Object({ ... }), '4xx': ErrorBody }`. A schema writes the values its status sends
   * as JSON.
   */
  response?: Record<number | string, AnySchema | RouteResponse>
}

/**
 * One response of a route: what the status means, its body by media type and the headers it carries. Without `content`
 * it documents a response with no body, and nothing is checked.
 */
export interface RouteResponse {
  /** What the response means, for a reader such as a generated document. Default: the status's reason phrase. */
  readonly description?: string
  /** The body by media type, such as `'text/html; charset=utf-8'` or `'*\/*'`, each at most once. */
  readonly content?: Readonly<Record<string, RouteResponseContent>>
  /** The headers it carries, by name, for a reader such as a generated document; never checked when sent. */
  readonly headers?: Readonly<Record<string, RouteResponseHeader>>
}

/** One media type of a {@link RouteResponse}. */
export interface RouteResponseContent {
  /** The schema an answer written as JSON under this type is serialized with. Absent: a body no schema describes. */
  readonly schema?: AnySchema
}

/** One header of a {@link RouteResponse}, other than `Content-Type`, which its media types give. */
export interface RouteResponseHeader {
  readonly description?: string
  /** Its value's schema. Default, in a generated document: a string. */
  readonly schema?: AnySchema
}

const RESPONSE_KEYS = new Set(['description', 'content', 'headers'])
const CONTENT_KEYS = new Set(['schema'])
const HEADER_KEYS = new Set(['description', 'schema'])

function isSchema(value: unknown): boolean {
  return isTypeBoxSchema(value) || isStandardSchema(value) || (typeof value === 'function' && '~standard' in value)
}

// A `$t` schema is a plain object with no string keys, so it has to be excluded explicitly.
function isMap(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && !isSchema(value)
}

function hasOnly(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => keys.has(key))
}

function shaped(entry: unknown): entry is Record<string, unknown> {
  return isMap(entry) && hasOnly(entry, RESPONSE_KEYS)
}

function contentProblem(content: unknown): string | undefined {
  if (!isMap(content)) {
    return 'its content is not an object of media types'
  }

  const seen = new Map<string, string>()
  for (const [type, media] of Object.entries(content)) {
    if (!isMap(media) || !hasOnly(media, CONTENT_KEYS)) {
      return `media type "${type}" takes { schema } only`
    }

    if (media.schema !== undefined && !isSchema(media.schema)) {
      return `the schema of media type "${type}" is not a $t or Standard Schema`
    }

    const essence = mediaTypeEssence(type)
    const first = seen.get(essence)
    if (first !== undefined) {
      return `"${first}" and "${type}" are one media type`
    }

    seen.set(essence, type)
  }

  return undefined
}

function headersProblem(headers: unknown): string | undefined {
  if (!isMap(headers)) {
    return 'its headers are not an object of headers'
  }

  for (const [name, header] of Object.entries(headers)) {
    if (
      !isMap(header) ||
      !hasOnly(header, HEADER_KEYS) ||
      (header.description !== undefined && typeof header.description !== 'string') ||
      (header.schema !== undefined && !isSchema(header.schema))
    ) {
      return `header "${name}" takes { description, schema } only`
    }

    if (name.toLowerCase() === 'content-type') {
      return `header "${name}" is given by the content's media types`
    }
  }

  return undefined
}

function problemOf(entry: Record<string, unknown>): string | undefined {
  if (entry.description !== undefined && typeof entry.description !== 'string') {
    return 'its description is not a string'
  }

  if (entry.content !== undefined) {
    const problem = contentProblem(entry.content)
    if (problem !== undefined) {
      return problem
    }
  }

  return entry.headers === undefined ? undefined : headersProblem(entry.headers)
}

/** Whether `entry` is a well-formed {@link RouteResponse}. */
export function isRouteResponse(entry: unknown): entry is RouteResponse {
  return shaped(entry) && problemOf(entry) === undefined
}

/**
 * Whether a `response` entry is a response object rather than a schema.
 *
 * @throws ErrConfiguration for an entry shaped as a response object that is malformed, naming `where`
 */
export function checkRouteResponse(entry: unknown, where: string): entry is RouteResponse {
  if (!shaped(entry)) {
    return false
  }

  const problem = problemOf(entry)
  if (problem !== undefined) {
    throw new ErrConfiguration(
      errMessage(`Cannot compile "${where}": ${problem}`)
        .solutions(
          'Declare it as { description, content: { [mediaType]: { schema } }, headers: { [name]: { description, schema } } }',
        )
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return true
}

/** How a route's raw body is delivered: as bytes read whole, or as a stream left unparsed. */
export type BodyMode = 'buffer' | 'stream'

/** One authorization declaration, as `@Authorize`, `@Roles`, `@AllowAnonymous` or `.authorize(...)` hands it over. */
export interface RouteAuthzOptions {
  allowAnonymous?: boolean
  policy?: string | string[]
  schemes?: string[]
  roles?: string[]
}

/** What a group or a route declared about authorization: every {@link RouteAuthzOptions} made on it, added up. */
export interface RouteAuthz {
  /**
   * The level was declared public. A more specific level that declares protection of its own is protected all the same.
   */
  allowAnonymous: boolean
  /**
   * A declaration named no role and no policy, as a bare `@Authorize()` does, so the application's default policy
   * applies.
   */
  defaultPolicy: boolean
  /** Named policies. Every one of them has to pass. */
  policies: readonly string[]
  /** One entry per `roles` declaration: any role of an entry satisfies that entry, and every entry has to be satisfied. */
  roleGroups: ReadonlyArray<readonly string[]>
  schemes?: readonly string[]
}
