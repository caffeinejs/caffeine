import { hasFileSchema } from '@caffeinejs/application/schema'
import { MiB, type ByteSize } from '@caffeinejs/std/bytes'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import { ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { BODY_METHODS, isBodyLimit } from '../server/body.js'
import { kMultipartBody, type Context } from '../server/context.js'
import { configurationError } from '../server/error.js'
import { kMultipart } from '../server/input.js'
import { boundaryOf } from './_headers.js'
import { MultipartBody, type MultipartLimits } from './body.js'
import { ErrMultipartNotEnabled } from './errors.js'

/** One `multipart()`'s settings. */
export interface MultipartConfig {
  /** The largest file, such as `10 * MiB`. Unset, only the route's `bodyLimit` holds a file. */
  maxFileSize?: ByteSize
  /** The largest field value. Default `1 * MiB`. */
  maxFieldSize?: ByteSize
  /** The most files in one body. Default 100. `0` refuses every file. */
  maxFiles?: number
  /** The most fields in one body. Default 1000. `0` refuses every field. */
  maxFields?: number
}

export const kBuild: unique symbol = Symbol('caffeine.http.multipart.build')

const SETTINGS: ReadonlySet<string> = new Set(['maxFileSize', 'maxFieldSize', 'maxFiles', 'maxFields'])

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
 * It covers the routes of its scope that carry a body, do not read it with `@BodyAsStream` or `@BodyAsBuffer`, and
 * declare no body schema or one that holds `$t.File()` or `$t.Files()`: only those mark a body schema as an upload, and
 * a Standard Schema body never does. On a covered route a `multipart/form-data` body is left unread for
 * {@link multipartBody} and `$multipart`: `ctx.req.body()` stays `undefined`, and the body schema is not validated
 * against it. A route outside its scope, or one whose body schema describes a parsed body, answers such a body with a
 * 415.
 *
 * The route's `bodyLimit`, else the server's, holds the whole body: raise it on an upload route. A bad boundary is a
 * 400 and a declared `Content-Length` over the limit a 413, both before the handler runs. Over a route two
 * `multipart()` cover, the innermost one's settings hold.
 *
 * @throws ErrConfiguration at start-up for a setting that is not one, a size that is not a whole number of bytes above
 *   0, and a count that is not a whole number of 0 or more.
 */
export function multipart<C = unknown>(configure?: HTTPPluginConfigurer<MultipartBuilder, C>): HTTPPlugin<C> {
  return {
    register(context) {
      const builder = new MultipartBuilder()
      configure?.(builder, context)

      // Resolved as the plugin registers: a bad setting fails start-up where it was written.
      const limits = resolveLimits(builder[kBuild]())

      context.server.hook('onRoute', route => {
        const schema = route.route.schema?.body
        const covered =
          route.methods.some(method => BODY_METHODS.has(method)) &&
          route.route.bodyAs === undefined &&
          (schema === undefined || hasFileSchema(schema))

        if (covered) {
          route.options[kMultipart] = ctx => {
            const boundary = boundaryOf(ctx.req.header('content-type')!)
            return new MultipartBody(ctx.req.bodyStream(), boundary, limits)
          }
        }
      })
    },
  }
}

/**
 * The request's multipart body, on a route {@link multipart} covers. Any route's context is taken, whatever its schema
 * makes of its params, query and headers.
 *
 * @throws ErrMultipartNotEnabled on a route `multipart()` does not cover.
 * @throws ErrHTTPUnsupportedMediaType for a request whose body is not `multipart/form-data`.
 */
export function multipartBody(ctx: IContext<object, object, object, object, object, unknown>): MultipartBody {
  if (ctx.options[kMultipart] === undefined) {
    const route = ctx.route
    throw new ErrMultipartNotEnabled(
      route === undefined ? `${ctx.req.method} ${ctx.req.path}` : `${route.methods.join('|')} ${route.url}`,
    )
  }

  const body = (ctx as unknown as Context).req[kMultipartBody]
  if (body instanceof MultipartBody) {
    return body
  }

  throw new ErrHTTPUnsupportedMediaType('The request body is not multipart/form-data')
}

function resolveLimits(config: MultipartConfig): MultipartLimits {
  for (const key of Object.keys(config)) {
    if (!SETTINGS.has(key)) {
      throw refusal(`"${key}" is not a multipart setting`, 'Use maxFileSize, maxFieldSize, maxFiles or maxFields')
    }
  }

  return {
    maxFileSize: size(config, 'maxFileSize'),
    maxFieldSize: size(config, 'maxFieldSize') ?? 1 * MiB,
    maxFiles: count(config, 'maxFiles') ?? 100,
    maxFields: count(config, 'maxFields') ?? 1000,
  }
}

function size(config: MultipartConfig, key: 'maxFileSize' | 'maxFieldSize'): ByteSize | undefined {
  const value = config[key]
  if (value !== undefined && !isBodyLimit(value)) {
    throw refusal(`"${key}" is not a whole number of bytes above 0`, 'Write a size in bytes, such as 10 * MiB')
  }
  return value
}

function count(config: MultipartConfig, key: 'maxFiles' | 'maxFields'): number | undefined {
  const value = config[key]
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) {
    throw refusal(`"${key}" is not a whole number of 0 or more`, 'Write a count, such as 10')
  }
  return value
}

function refusal(reason: string, solution: string) {
  return configurationError(`Cannot build multipart(): ${reason}`, solution)
}
