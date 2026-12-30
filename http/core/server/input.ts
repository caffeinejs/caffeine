import { type AnySchema, hasFileSchema, isStandardSchema, isTypeBoxSchema } from '@caffeinejs/application/schema'
import { type ByteSize, KiB } from '@caffeinejs/std/bytes'
import type { StandardSchemaV1 } from '@standard-schema/spec'

import { ErrHTTPBadRequest, ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { mediaTypeEssence } from '../error/serializer.js'
import { ErrRequestValidation, type ValidationSlot } from '../error/validation.js'
import { isThenable } from '../lifecycle/lifecycle.js'
import type { MultipartLimits } from '../multipart/body.js'
import type { IRoute } from '../routing/route.js'
import type { BodyMode } from '../routing/spec.js'
import { stopAtFirstFailure } from '../validation/first_failure.js'
import { applySlotPolicy, lowerCaseHeaders } from '../validation/slots.js'
import { BODY_METHODS, isBodyLimit } from './body.js'
import type { BodyParserEntry, BodyParserTable } from './body_parser.js'
import { kBodyParser, kBodySize, kDecodeBody, kMultipartBody, type Context, type ContextRequest } from './context.js'
import { configurationError } from './error.js'
import type { Step } from './pipeline.js'
import type { ResolvedServerSettings } from './settings.js'

/** The slots in the order a request is validated. */
const VALIDATION_SLOTS: readonly ValidationSlot[] = ['params', 'body', 'querystring', 'headers']

// The largest body whose every issue is reported. A few bytes of a list can break every field its items require, so past
// this the issues would cost far more than the body.
const EVERY_ISSUE_UP_TO: ByteSize = 4 * KiB

/** What one route reads of its request, compiled once while it registers. */
export interface RouteInput {
  /** Whether one of the route's methods carries a body. */
  readonly reads: boolean
  /** How the body is read: `parse` by its Content-Type, or as the route's `bodyAs` says. */
  readonly body: 'parse' | BodyMode
  /** The route's `bodyLimit`, else the server's. */
  readonly limit: ByteSize
  /** The parsers of the route's scope: what a parsed body's Content-Type picks one from. */
  readonly parsers: BodyParserTable
  /** Each slot to validate, in validation order: params, body, querystring, headers. */
  readonly validators: readonly (readonly [ValidationSlot, StandardSchemaV1])[]
  /** What validates a large body instead, when its schema would report every issue. */
  readonly largeBody: StandardSchemaV1 | undefined
  /** The route in failures, e.g. `POST /pets`. */
  readonly route: string
}

/**
 * On a route's options: the limits `multipart()` resolved, set where the engine leaves a `multipart/form-data` body
 * unread.
 */
export const kMultipart: unique symbol = Symbol('caffeine.http.multipart')

declare module '../routing/options.js' {
  interface RouteOptions {
    [kMultipart]?: MultipartLimits
  }
}

/**
 * Compiles what `route` reads of its request: how its body is read, its limit, and a validator for each slot its schema
 * declares.
 *
 * @param name - The route in failures, e.g. `POST /pets`.
 * @param parsers - The table of the route's scope.
 * @throws ErrConfiguration for a `bodyLimit` or a schema the route cannot be served with.
 */
export function compileRouteInput(
  route: Pick<IRoute<Context>, 'schema' | 'bodyLimit' | 'bodyAs'> & { readonly method: readonly string[] },
  name: string,
  settings: ResolvedServerSettings,
  parsers: BodyParserTable,
): RouteInput {
  if (route.bodyLimit !== undefined && !isBodyLimit(route.bodyLimit)) {
    throw configurationError(
      `Cannot serve "${name}": a bodyLimit of "${String(route.bodyLimit)}" is not a whole number of bytes above 0`,
      'Write a size in bytes, such as 1 * MiB',
    )
  }

  const validators: (readonly [ValidationSlot, StandardSchemaV1])[] = []

  for (const slot of VALIDATION_SLOTS) {
    const authored = route.schema?.[slot]
    if (authored === undefined) {
      continue
    }

    // A file body documents an upload for OpenAPI: it is never parsed, so it is never validated.
    if (slot === 'body' && hasFileSchema(authored)) {
      continue
    }

    // A GET or HEAD body is never read, so a schema for it would refuse every request.
    const bodiless = slot === 'body' ? route.method.find(method => !BODY_METHODS.has(method.toUpperCase())) : undefined
    if (bodiless !== undefined) {
      throw configurationError(
        `Cannot serve "${name}": its body schema needs a body, and its method ${bodiless.toUpperCase()} carries no body`,
        'Declare the body on a POST, PUT, PATCH, DELETE, OPTIONS or QUERY route',
        'Read what a GET sends from its query string or its path parameters',
      )
    }

    if (slot === 'body' && route.bodyAs !== undefined) {
      throw configurationError(
        `Cannot serve "${name}": its body schema needs a parsed body, and the route reads its body raw with @Body(...) or .body(...)`,
        'Remove the body schema',
        'Declare it with $t.File() to document the upload',
      )
    }

    validators.push([slot, slotValidator(authored, slot, name, settings)])
  }

  return {
    reads: route.method.some(method => BODY_METHODS.has(method.toUpperCase())),
    body: route.bodyAs ?? 'parse',
    limit: route.bodyLimit ?? settings.bodyLimit,
    parsers,
    validators,
    largeBody: isStandardSchema(route.schema?.body) ? stopAtFirstFailure(route.schema.body) : undefined,
    route: name,
  }
}

function slotValidator(
  authored: AnySchema,
  slot: ValidationSlot,
  name: string,
  settings: ResolvedServerSettings,
): StandardSchemaV1 {
  if (isStandardSchema(authored)) {
    return authored
  }

  if (!isTypeBoxSchema(authored)) {
    throw configurationError(
      `Cannot serve "${name}": its ${slot} schema is neither a TypeBox schema nor a Standard Schema`,
      'Declare it with $t, or with a Standard Schema library such as Zod',
    )
  }

  const schema = applySlotPolicy(slot === 'headers' ? lowerCaseHeaders(authored) : authored, slot)
  return settings.schemaCompiler.validator({ schema, context: `${name} ${slot}` })
}

/**
 * What reads and parses the body of a request as its route asks for it, and keeps it on the request.
 *
 * @throws ErrHTTPBadRequest, ErrHTTPUnsupportedMediaType, ErrHTTPContentTooLarge, ErrRequestBodyConsumed for a body
 *   refused.
 */
export function bodySteps(input: RouteInput): readonly Step[] {
  return input.reads ? [ctx => readBody(ctx, input), parseBody] : []
}

// The bytes of the body, once they have come, or their stream; `undefined` for none.
function readBody(
  ctx: Context,
  input: RouteInput,
): Promise<Uint8Array | undefined> | ReadableStream<Uint8Array> | undefined {
  const req = ctx.req
  if (!BODY_METHODS.has(req.method)) {
    return undefined
  }
  const type = req.header('content-type')

  if (type === undefined) {
    if (req.method === 'QUERY') {
      throw new ErrHTTPBadRequest('A QUERY request must carry a Content-Type')
    }
    if (!req.hasBody()) {
      return undefined
    }
    if (input.body === 'parse') {
      return readUntyped(req, input.parsers.any)
    }
  }

  switch (input.body) {
    case 'stream':
      return req.bodyStream()
    case 'buffer':
      return req.bodyBytes()
    case 'parse': {
      const essence = mediaTypeEssence(type!)
      // Read by `multipartBody(ctx)`, from the handler or `multipart()`'s onBeforeHandler hook.
      if (ctx.options[kMultipart] !== undefined && essence === 'multipart/form-data') {
        // The type it classified, which multipartBody(ctx) and multipart()'s hook take when the wire header is the same.
        // Never over a body an earlier hook built.
        req[kMultipartBody] ??= type
        return undefined
      }

      const entry = input.parsers.match(type!, essence)
      if (entry === undefined) {
        throw new ErrHTTPUnsupportedMediaType(`Unsupported media type "${essence}"`)
      }
      return readFor(req, entry)
    }
  }
}

// A body sent with no Content-Type: `any` is the parser that takes every type, if the route has one.
function readUntyped(
  req: ContextRequest,
  any: BodyParserEntry | undefined,
): Promise<Uint8Array | undefined> | ReadableStream<Uint8Array> {
  // A Content-Length or a Transfer-Encoding says the request has a body (RFC 9112 §6.3), and a coding says it carries
  // bytes. With neither, as over HTTP/2, which may end an empty stream with a DATA frame, it is told from none by reading
  // it.
  const declared =
    req.header('content-length') !== undefined ||
    req.header('transfer-encoding') !== undefined ||
    req[kDecodeBody] !== undefined
  if (any !== undefined && (declared || any.body === 'stream')) {
    return readFor(req, any)
  }
  if (declared) {
    throw new ErrHTTPUnsupportedMediaType('The request has a body but no Content-Type')
  }

  return req.bodyBytes().then(bytes => {
    if (bytes.byteLength === 0) {
      return undefined
    }
    if (any === undefined) {
      throw new ErrHTTPUnsupportedMediaType('The request has a body but no Content-Type')
    }
    req[kBodyParser] = any
    return bytes
  })
}

// The body as `entry` takes it, which `parseBody` then hands to it.
function readFor(req: ContextRequest, entry: BodyParserEntry): Promise<Uint8Array> | ReadableStream<Uint8Array> {
  req[kBodyParser] = entry
  return entry.body === 'stream' ? req.bodyStream() : req.bodyBytes()
}

// Keeps what `readBody` read on the request, parsed when a parser takes it.
function parseBody(ctx: Context): void | PromiseLike<void> {
  const { value } = ctx.pipeline
  if (value === undefined) {
    ctx.req[kBodySize] = 0
    return
  }
  ctx.req[kBodySize] = value instanceof Uint8Array ? value.byteLength : undefined
  const entry = ctx.req[kBodyParser]
  const body = entry === undefined ? value : entry.parse(ctx, value as never)
  return isThenable(body) ? keepLater(ctx, body) : keepBody(ctx, body)
}

function keepLater(ctx: Context, body: PromiseLike<unknown>): Promise<void> {
  return Promise.resolve(body).then(parsed => keepBody(ctx, parsed))
}

function keepBody(ctx: Context, body: unknown): void {
  // Not once the timeout fired: the error handlers answer the request as it was then.
  if (!ctx.expired) {
    ctx.req.setSlot('body', body)
  }
}

/** Keeps what an `onBeforeValidation` hook returned as the body: the next step after each. */
export function replaceBody(ctx: Context): void {
  const { value } = ctx.pipeline
  // The context is what its chained methods return, never a body. A form left unread has no body to replace.
  if (value !== undefined && value !== ctx && ctx.req[kMultipartBody] === undefined) {
    ctx.req.setSlot('body', value)
  }
}

/**
 * What validates each slot of a request, and writes what validation produced back onto it.
 *
 * @throws ErrRequestValidation for a slot that fails its schema.
 */
export function validationSteps(input: RouteInput): readonly Step[] {
  return input.validators.map(([slot, schema]): Step => ctx => {
    const validator = slot === 'body' && isLarge(ctx) ? (input.largeBody ?? schema) : schema
    const result = validator['~standard'].validate(slotValue(ctx, slot))
    return isThenable(result) ? settleLater(ctx, input, slot, result) : settle(ctx, input, slot, result)
  })
}

// A body read as a stream may be any size.
function isLarge(ctx: Context): boolean {
  const size = ctx.req[kBodySize]
  return size === undefined || size > EVERY_ISSUE_UP_TO
}

// The value a validator works on: a copy of the params, query and headers, as a validator converts in place, so a
// failure leaves them as the request carried them. The parsed body is the engine's own and is worked on in place.
function slotValue(ctx: Context, slot: ValidationSlot): unknown {
  switch (slot) {
    case 'params':
      return { ...ctx.req.param() }
    case 'querystring':
      // A plain object, which the compiled check reads fast; lookups read own names only.
      return { ...ctx.req.query() }
    case 'headers':
      return { ...ctx.req.allHeaders() }
    case 'body':
      return ctx.req.body()
  }
}

function settleLater(
  ctx: Context,
  input: RouteInput,
  slot: ValidationSlot,
  result: PromiseLike<StandardSchemaV1.Result<unknown>>,
): Promise<void> {
  return Promise.resolve(result).then(settled => settle(ctx, input, slot, settled))
}

function settle(ctx: Context, input: RouteInput, slot: ValidationSlot, result: StandardSchemaV1.Result<unknown>): void {
  if (result.issues !== undefined) {
    throw new ErrRequestValidation(slot, result.issues, input.route)
  }

  ctx.req.setSlot(slot, result.value)
}
