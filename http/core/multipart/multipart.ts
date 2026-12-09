import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import { hasFileSchema } from '@caffeinejs/application/schema'
import { MiB, type ByteSize } from '@caffeinejs/std/bytes'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import { ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { mediaTypeEssence } from '../error/serializer.js'
import { BODY_METHODS, isBodyLimit } from '../server/body.js'
import { kMultipartBody, type Context } from '../server/context.js'
import { configurationError } from '../server/error.js'
import { kMultipart } from '../server/input.js'
import { isOptions } from '../server/settings.js'
import { boundaryOf } from './_headers.js'
import { MultipartBody, type MultipartLimits } from './body.js'
import { ErrMultipartNotEnabled } from './errors.js'

/** One `multipart()`'s settings, and what a route's `multipart` option sets over them, member by member. */
export interface MultipartConfig {
  /** The largest file, such as `10 * MiB`. Unset, only the route's `bodyLimit` holds a file. */
  maxFileSize?: ByteSize
  /** The largest field value. `multipart()`'s default is `1 * MiB`. */
  maxFieldSize?: ByteSize
  /** The most files in one body. `multipart()`'s default is 100. `0` refuses every file. */
  maxFiles?: number
  /** The most fields in one body. `multipart()`'s default is 1000. `0` refuses every field. */
  maxFields?: number
}

declare module '../routing/options.js' {
  interface RouteOptions {
    /**
     * Read by `multipart()`: this route's settings over the plugin's, member by member, a member left `undefined`
     * keeping the plugin's. Start-up fails where a route that carries a body sets it, and a `multipart()` over the
     * route does not cover it. A route outside every `multipart()` is not read.
     */
    multipart?: MultipartConfig
  }
}

export const kBuild: unique symbol = Symbol('caffeine.http.multipart.build')

const SETTINGS: ReadonlySet<string> = new Set(['maxFileSize', 'maxFieldSize', 'maxFiles', 'maxFields'])

const MULTIPART = 'multipart/form-data'

/**
 * Authors one `multipart()`'s settings. The callback runs while the plugin registers, handed the same
 * `HTTPSetupContext` the plugin gets, so a setting can come from the configuration.
 *
 * What a fluent method sets replaces the same member of what {@link MultipartBuilder.config} handed over.
 */
export class MultipartBuilder {
  #config: MultipartConfig | undefined
  readonly #set: MultipartConfig = {}

  /** Reads the settings from a node of the configuration tree, e.g. `config.app.multipart`, once. */
  config(config: MultipartConfig): this {
    this.#config = config
    return this
  }

  /** The largest file, such as `10 * MiB`. */
  maxFileSize(size: ByteSize): this {
    this.#set.maxFileSize = size
    return this
  }

  /** The largest field value, such as `64 * KiB`. */
  maxFieldSize(size: ByteSize): this {
    this.#set.maxFieldSize = size
    return this
  }

  /** The most files in one body. `0` refuses every file. */
  maxFiles(count: number): this {
    this.#set.maxFiles = count
    return this
  }

  /** The most fields in one body. `0` refuses every field. */
  maxFields(count: number): this {
    this.#set.maxFields = count
    return this
  }

  [kBuild](): MultipartConfig {
    return { ...this.#config, ...this.#set }
  }
}

/**
 * `multipart/form-data` request bodies: `.use(multipart())`, imported from `@caffeinejs/http/multipart`.
 *
 * It covers the routes of its scope that carry a body, do not read it with `@Body(...)` or `.body(...)`, and
 * declare no body schema or one that holds `$t.File()` or `$t.Files()`: only those mark a body schema as an upload, and
 * a Standard Schema body never does. On a covered route a `multipart/form-data` body is left unread for
 * {@link multipartBody} and `$multipart`: `ctx.req.body()` stays `undefined`, and the body schema is not validated
 * against it. A route outside its scope, or one whose body schema describes a parsed body, answers such a body with a
 * 415.
 *
 * The route's `bodyLimit`, else the server's, holds the whole body: raise it on an upload route. A bad boundary is a
 * 400 and a declared `Content-Length` over the limit a 413, both before the handler runs. They come after the route's
 * params, query and headers are validated, and after the `onBeforeHandler` hooks the application, its routers and the
 * route declare. A route's `multipart` option, set with `.config({ multipart: ... })` or `@Multipart(...)`, is laid
 * over these settings member by member. Over a route two `multipart()` cover, the innermost one's settings hold, the
 * route's over them.
 *
 * @throws ErrConfiguration at start-up for a setting that is not one, a size that is not a whole number of bytes above
 *   0, and a count that is not a whole number of 0 or more, on the builder or in a route's `multipart` option. Also for
 *   a route's `multipart` option that is not an object, and for one set on a route in its scope that carries a body
 *   and that it does not cover. Also for the handler of a route it covers that takes `$multipart.stream()` or
 *   `$multipart.streams()` beside `$multipart.file()`, `files()` or `formData()`, or that takes two
 *   `$multipart.stream()` picks.
 */
export function multipart<C = unknown>(configure?: HTTPPluginConfigurer<MultipartBuilder, C>): HTTPPlugin<C> {
  return {
    register(context) {
      const builder = new MultipartBuilder()
      configure?.(builder, context)

      // Resolved as the plugin registers: a bad setting fails start-up where it was written.
      const config = builder[kBuild]()
      const limits = resolveLimits(config, 'build multipart()')

      context.server.onRoute(route => {
        const where = `serve "${route.methods.join('|')} ${route.url}"`
        const value = route.options.multipart
        // Checked wherever it is set, so a bad setting is reported as one on any route.
        const own = value === undefined ? limits : resolveLimits(routeConfig(config, value, where), where)

        const schema = route.route.schema?.body
        const carriesBody = route.methods.some(method => BODY_METHODS.has(method))
        const covered =
          carriesBody && route.route.bodyAs === undefined && (schema === undefined || hasFileSchema(schema))

        if (!covered) {
          // A route that carries no body, such as a GET under its controller's @Multipart(...), has nothing to cover.
          if (value !== undefined && carriesBody) {
            throw refusal(
              where,
              'multipart() does not cover the route, so its multipart settings never apply',
              'Remove the multipart setting from the route, or from the router or controller over it',
              'Drop @Body(...) or .body(...), and declare no body schema or one that holds $t.File() or $t.Files()',
            )
          }
          return
        }
        checkStreamPicks(route.route.parameters, where)

        // One hook per route: the innermost multipart() writes the limits last, and the hook reads them per request.
        const hooked = route.options[kMultipart] !== undefined
        route.options[kMultipart] = own
        if (!hooked) {
          // After every onRequest hook, decompression()'s decoder included, and before the handler: a bad boundary or
          // a declared length over the limit is refused here.
          route.onBeforeHandler(ctx => {
            const req = (ctx as unknown as Context).req
            if (BODY_METHODS.has(req.method) && isMultipartOn(req, req.wireHeader('content-type'))) {
              multipartBody(ctx)
            }
          })
        }
      })
    },
  }
}

/**
 * The request's multipart body, on a route {@link multipart} covers. Call it from the handler or an `onBeforeHandler`
 * hook: called from an `onRequest` hook, it can read the body before `decompression()` decodes it. Any route's context
 * is taken, whatever its schema makes of its params, query and headers.
 *
 * @throws ErrMultipartNotEnabled on a route `multipart()` does not cover.
 * @throws ErrHTTPUnsupportedMediaType for a request whose body is not `multipart/form-data`.
 * @throws ErrMultipartMalformed for a bad boundary, and ErrHTTPContentTooLarge for a declared `Content-Length` over the
 *   limit, on the call that builds the body: by default `multipart()`'s `onBeforeHandler` hook, before the handler
 *   runs.
 */
export function multipartBody(ctx: IContext<object, object, object, object, object, unknown>): MultipartBody {
  const limits = ctx.options[kMultipart]
  if (limits === undefined) {
    const route = ctx.route
    throw new ErrMultipartNotEnabled(
      route === undefined ? `${ctx.req.method} ${ctx.req.path}` : `${route.methods.join('|')} ${route.url}`,
    )
  }

  const context = ctx as unknown as Context
  const req = context.req
  const built = req[kMultipartBody]
  if (built instanceof MultipartBody) {
    return built
  }

  const type = req.wireHeader('content-type')
  if (!BODY_METHODS.has(req.method) || !isMultipartOn(req, type)) {
    throw new ErrHTTPUnsupportedMediaType('The request body is not multipart/form-data')
  }

  // The boundary first: a missing one answers 400 before a declared length over the limit answers 413.
  const boundary = boundaryOf(type)
  // The body limit already holds every file when it is no larger than the file limit: no count per chunk.
  const held = limits.maxFileSize !== undefined && limits.maxFileSize >= context.bodyLimit
  const body = new MultipartBody(req.bodyStream(), boundary, held ? { ...limits, maxFileSize: undefined } : limits)
  req[kMultipartBody] = body
  return body
}

// `readBody` classified `type` already when it left it on the request; otherwise its essence decides.
function isMultipartOn(req: Context['req'], type: string | undefined): type is string {
  return type !== undefined && (req[kMultipartBody] === type || mediaTypeEssence(type) === MULTIPART)
}

function resolveLimits(config: MultipartConfig, where: string): MultipartLimits {
  for (const key of Object.keys(config)) {
    if (!SETTINGS.has(key)) {
      throw refusal(
        where,
        `"${key}" is not a multipart setting`,
        'Use maxFileSize, maxFieldSize, maxFiles or maxFields',
      )
    }
  }

  return {
    maxFileSize: size(config, 'maxFileSize', where),
    maxFieldSize: size(config, 'maxFieldSize', where) ?? 1 * MiB,
    maxFiles: count(config, 'maxFiles', where) ?? 100,
    maxFields: count(config, 'maxFields', where) ?? 1000,
  }
}

// A route's `multipart` option laid over the plugin's settings, member by member.
function routeConfig(config: MultipartConfig, value: unknown, where: string): MultipartConfig {
  if (!isOptions(value)) {
    throw refusal(where, 'its multipart setting must be an object', 'Write "multipart: { maxFiles: 5 }"')
  }
  return { ...config, ...Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined)) }
}

function size(config: MultipartConfig, key: 'maxFileSize' | 'maxFieldSize', where: string): ByteSize | undefined {
  const value = config[key]
  if (value !== undefined && !isBodyLimit(value)) {
    throw refusal(where, `"${key}" is not a whole number of bytes above 0`, 'Write a size in bytes, such as 10 * MiB')
  }
  return value
}

function count(config: MultipartConfig, key: 'maxFiles' | 'maxFields', where: string): number | undefined {
  const value = config[key]
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) {
    throw refusal(where, `"${key}" is not a whole number of 0 or more`, 'Write a count, such as 10')
  }
  return value
}

// Picks that buffer the body before the handler runs, and the stream picks they would leave nothing to stream.
const BUFFERING_PICKS: ReadonlySet<string> = new Set(['multipart:file', 'multipart:files', 'multipart:formdata'])

function checkStreamPicks(picks: readonly ParameterPickOptions<unknown>[], where: string): void {
  const streamPicks = picks.filter(pick => pick.type === 'multipart:stream').length
  const streaming = streamPicks > 0 || picks.some(pick => pick.type === 'multipart:streams')
  if (streaming && (streamPicks > 1 || picks.some(pick => BUFFERING_PICKS.has(pick.type)))) {
    throw refusal(
      where,
      'a $multipart.stream() or streams() pick sits beside a pick that reads the body before the handler runs, so it would have no file left to stream',
      'Take the files with one $multipart.stream() or with $multipart.streams(), and drop $multipart.file(), files() and formData()',
      'Read the whole body with $multipart.formData(), file() or files() alone',
    )
  }
}

function refusal(where: string, reason: string, ...solutions: string[]) {
  return configurationError(`Cannot ${where}: ${reason}`, ...solutions)
}
