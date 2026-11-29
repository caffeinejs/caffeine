import type { ByteSize } from '@caffeinejs/std/bytes'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer, HTTPSetupContext } from '../../plugin.js'
import { ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { BODY_METHODS } from '../server/body.js'
import { kDecodeBody, type BodyDecoder, type Context } from '../server/context.js'
import { isOptions } from '../server/settings.js'
import { decompressBytes, decompressStream } from './_codec.js'
import { CODINGS, codingsOf, kBuild, overlay, refusal, type ContentCoding } from './compress.js'
import { normalize } from './negotiate.js'

/** One `decompression()`'s settings. */
export interface DecompressionConfig {
  /** The request codings decoded; every {@link ContentCoding} by default. */
  encodings?: readonly ContentCoding[]
}

declare module '../routing/options.js' {
  interface RouteOptions {
    /**
     * Read by `decompression()`: `false`, or this route's settings in place of the plugin's. Its `encodings` replace
     * the plugin's list, and `{}` keeps it. A method's setting replaces its controller's.
     */
    decompression?: DecompressionConfig | false
  }
}

/**
 * Authors one `decompression()`'s settings. The callback runs while the plugin registers, handed the same
 * `HTTPSetupContext` the plugin gets, so a setting can come from the configuration.
 *
 * What a fluent method sets replaces the same member of what {@link DecompressionBuilder.config} handed over.
 */
export class DecompressionBuilder {
  #config: DecompressionConfig | undefined
  readonly #set: { encodings?: ContentCoding[] } = {}

  /** Reads the settings from a node of the configuration tree, e.g. `config.app.decompression`, once. */
  config(config: DecompressionConfig): this {
    this.#config = config
    return this
  }

  /** The request codings decoded. Each call adds to the list; called with nothing, it sets the list empty. */
  encodings(...encodings: ContentCoding[]): this {
    this.#set.encodings = encodings.length === 0 ? [] : [...(this.#set.encodings ?? []), ...encodings]
    return this
  }

  [kBuild](): DecompressionConfig {
    return overlay(this.#config ?? {}, this.#set)
  }
}

/**
 * HTTP request decompression: `.use(decompression())`, imported from `@caffeinejs/http/compress`.
 *
 * It decodes a request body sent with a `Content-Encoding`, for the methods that carry one, in one coding, held to the
 * route's `bodyLimit` on the decoded bytes. Another coding, or more than one, is a 415 that lists in `Accept-Encoding`
 * what the route decodes; bytes that are not the coding they claim are a 400. The request keeps its `Content-Encoding`
 * and `Content-Length` headers, and `ctx.req.raw` is the request as received. On a route that decodes nothing, a coded
 * body reaches the parser as it is.
 *
 * Only the routes of its scope are covered. Register it once, where it covers the routes it should, and tune a route
 * with `.config({ decompression: { encodings: ['gzip'] } })`: two over one route both run, the outer one first, so a
 * coding the outer one does not decode is refused before the inner one sees it.
 *
 * @throws ErrConfiguration at start-up for a setting that is not one, an unknown or repeated coding, an empty list of
 * codings, and a route's `decompression` option that is neither an object nor `false`, names a member other than
 * `encodings`, or lists no coding.
 */
export function decompression<C = unknown>(configure?: HTTPPluginConfigurer<DecompressionBuilder, C>): HTTPPlugin<C> {
  return {
    register(context) {
      const builder = new DecompressionBuilder()
      configure?.(builder, context)

      // Resolved as the plugin registers: a bad setting fails start-up where it was written.
      return new DecompressionPlugin(builder[kBuild]()).register(context)
    },
  }
}

class DecompressionPlugin implements HTTPPlugin {
  readonly #codings: readonly ContentCoding[]

  constructor(config: DecompressionConfig) {
    const where = 'build decompression()'
    for (const key of Object.keys(config)) {
      if (key !== 'encodings') {
        throw refusal(where, `"${key}" is not a decompression setting`, 'Use encodings')
      }
    }

    const codings = config.encodings === undefined ? CODINGS : codingsOf(config.encodings, 'encodings', where)
    if (codings.length === 0) {
      throw refusal(
        where,
        '"encodings" lists no coding',
        "List at least one coding, such as encodings: ['gzip']",
        'Remove decompression() to decode nothing',
      )
    }
    this.#codings = codings
  }

  register(context: HTTPSetupContext): void {
    const own = this.#codings

    context.server.hook('onRoute', route => {
      const where = `serve "${route.methods.join('|')} ${route.url}"`

      const decoding = route.options.decompression
      const codings = decoding === undefined ? own : routeCodings(decoding, own, where)
      // A route that takes no body never decodes one.
      if (codings.length > 0 && route.methods.some(method => BODY_METHODS.has(method))) {
        route.hook('onRequest', ctx => decodeRequest(ctx, codings))
      }
    })
  }
}

// What a route's `decompression` option decodes.
function routeCodings(value: unknown, own: readonly ContentCoding[], where: string): readonly ContentCoding[] {
  if (value === false) {
    return []
  }

  if (!isOptions(value)) {
    throw refusal(
      where,
      'its decompression setting must be an object or false',
      `Write "decompression: { encodings: ['gzip', 'br'] }" or "decompression: false"`,
    )
  }

  for (const key of Object.keys(value)) {
    if (key !== 'encodings') {
      throw refusal(where, `"${key}" is not a decompression setting`, 'Use encodings')
    }
  }

  // `{}` keeps the plugin's codings; an `encodings` that is there must be a list, `undefined` included.
  if (!Object.hasOwn(value, 'encodings')) {
    return own
  }

  const codings = codingsOf((value as DecompressionConfig).encodings, 'encodings', where)
  if (codings.length === 0) {
    throw refusal(where, '"encodings" lists no coding', 'Write "decompression: false" to decode nothing on the route')
  }
  return codings
}

/** Sets a decoder for a coded request body, or refuses a coding the route does not decode with a 415. */
function decodeRequest(ctx: IContext, codings: readonly ContentCoding[]): void {
  const req = (ctx as unknown as Context).req
  if (!BODY_METHODS.has(req.method)) {
    return
  }

  const header = req.header('content-encoding')
  if (header === undefined) {
    return
  }

  let coding: string | undefined
  let more = false
  for (const entry of header.split(',')) {
    const token = normalize(entry.trim().toLowerCase())
    if (token === '' || token === 'identity') {
      continue
    }
    more ||= coding !== undefined
    coding ??= token
  }

  if (coding === undefined) {
    return
  }

  if (more || !codings.includes(coding as ContentCoding)) {
    throw new ErrHTTPUnsupportedMediaType(
      `The request body is encoded as "${header}", which this route does not decode`,
      { headers: { 'accept-encoding': codings.join(', ') } },
    )
  }

  req[kDecodeBody] = DECODERS[coding as ContentCoding]
}

/** One decoder per coding, shared by every request: each call builds its own coder. */
const DECODERS: Readonly<Record<ContentCoding, BodyDecoder>> = Object.fromEntries(
  CODINGS.map(coding => [
    coding,
    {
      bytes: (encoded: Uint8Array, limit: ByteSize) => decompressBytes(coding, encoded, limit),
      stream: (encoded: ReadableStream<Uint8Array>) => decompressStream(coding, encoded),
    },
  ]),
) as Record<ContentCoding, BodyDecoder>
