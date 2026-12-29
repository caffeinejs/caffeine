import type { ByteSize } from '@caffeinejs/std/bytes'

import { normalize } from '../../accept_encoding.js'
import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import { ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { BODY_METHODS } from '../server/body.js'
import { kDecodeBody, type BodyDecoder, type Context } from '../server/context.js'
import { isOptions } from '../server/settings.js'
import { decompressBytes, decompressStream } from './_codec.js'
import { CODINGS, codingsOf, kBuild, overlay, refusal, type ContentCoding } from './compress.js'

/** One `decompression()`'s settings. */
export interface DecompressionConfig {
  /** The request codings decoded; every {@link ContentCoding} by default. */
  encodings?: readonly ContentCoding[]
}

declare module '../routing/options.js' {
  interface RouteOptions {
    /** This route's settings in place of `decompression()`'s; `false` decodes no request body. */
    decompression?: DecompressionConfig | false
  }
}

/**
 * Builds the settings of one {@link decompression}. A member a fluent method sets replaces the one
 * {@link DecompressionBuilder.config} gave.
 */
export class DecompressionBuilder {
  #config: DecompressionConfig | undefined
  readonly #set: { encodings?: ContentCoding[] } = {}

  /** Reads the settings from a node of the configuration tree, e.g. `config.app.decompression`, once. */
  config(config: DecompressionConfig): this {
    this.#config = config
    return this
  }

  /** The request codings decoded. */
  encodings(...encodings: ContentCoding[]): this {
    this.#set.encodings = encodings.length === 0 ? [] : [...(this.#set.encodings ?? []), ...encodings]
    return this
  }

  [kBuild](): DecompressionConfig {
    return overlay(this.#config ?? {}, this.#set)
  }
}

/**
 * Decodes request bodies sent with a `Content-Encoding`, on the routes of its scope. The decoded bytes are held to the
 * route's `bodyLimit`, and a coding the route does not decode is a 415.
 *
 * @throws ErrConfiguration at start-up for a setting that is not valid.
 */
export function decompression<C = unknown>(configure?: HTTPPluginConfigurer<DecompressionBuilder, C>): HTTPPlugin<C> {
  return context => {
    const builder = new DecompressionBuilder()
    configure?.(builder, context)

    // Resolved as the plugin registers: a bad setting fails start-up where it was written.
    return decompressionPlugin(builder[kBuild]())(context)
  }
}

function decompressionPlugin(config: DecompressionConfig): HTTPPlugin {
  const where = 'build decompression()'
  for (const key of Object.keys(config)) {
    if (key !== 'encodings') {
      throw refusal(where, `"${key}" is not a decompression setting`, 'Use encodings')
    }
  }

  const own = config.encodings === undefined ? CODINGS : codingsOf(config.encodings, 'encodings', where)
  if (own.length === 0) {
    throw refusal(
      where,
      '"encodings" lists no coding',
      "List at least one coding, such as encodings: ['gzip']",
      'Remove decompression() to decode nothing',
    )
  }

  return context => {
    context.server.onRoute(route => {
      const where = `serve "${route.methods.join('|')} ${route.url}"`

      const decoding = route.options.decompression
      const codings = decoding === undefined ? own : routeCodings(decoding, own, where)
      // A route that takes no body never decodes one.
      if (codings.length > 0 && route.methods.some(method => BODY_METHODS.has(method))) {
        route.onRequest(function decompression(ctx) {
          return decodeRequest(ctx, codings)
        })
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

/** Sets the decoder of a coded request body, or refuses with a 415 a coding the route does not decode. */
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
