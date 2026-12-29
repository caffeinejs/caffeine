import { type AnySchema, hasFileSchema, isStandardSchema, isTypeBoxSchema } from '@caffeinejs/application/schema'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { StandardSchemaV1 } from '@standard-schema/spec'

import { ErrHTTPBadRequest, ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { mediaTypeEssence } from '../error/serializer.js'
import { ErrRequestValidation, type ValidationSlot } from '../error/validation.js'
import { adopt, andThen, asError, follow, isThenable, type ValueEntry } from '../lifecycle/lifecycle.js'
import type { MultipartLimits } from '../multipart/body.js'
import type { IRoute } from '../routing/route.js'
import type { BodyMode } from '../routing/spec.js'
import { applySlotPolicy, lowerCaseHeaders } from '../validation/slots.js'
import { BODY_METHODS, isBodyLimit } from './body.js'
import type { BodyParserEntry, BodyParserTable } from './body_parser.js'
import { kDecodeBody, kMultipartBody, type Context } from './context.js'
import { configurationError } from './error.js'
import type { ResolvedServerSettings } from './settings.js'

/** The slots in the order a request is validated. */
const VALIDATION_SLOTS: readonly ValidationSlot[] = ['params', 'body', 'querystring', 'headers']

/** What one route reads of its request, compiled once while it registers. */
export interface RouteInput {
  /** How the body is read: `parse` by its Content-Type, or as the route's `bodyAs` says. */
  readonly body: 'parse' | BodyMode
  /** The route's `bodyLimit`, else the server's. */
  readonly limit: ByteSize
  /** The parsers of the route's scope: what a parsed body's Content-Type picks one from. */
  readonly parsers: BodyParserTable
  /** Each slot to validate, in validation order: params, body, querystring, headers. */
  readonly validators: readonly (readonly [ValidationSlot, StandardSchemaV1])[]
  /** The route in failures, e.g. `POST /pets`. */
  readonly route: string
}

/**
 * On a route's options: the limits `multipart()` resolved for a route it covers. On such a route the engine leaves a
 * `multipart/form-data` body unread, for `multipartBody(ctx)`.
 */
export const kMultipart: unique symbol = Symbol('caffeine.http.multipart')

declare module '../routing/options.js' {
  interface RouteOptions {
    [kMultipart]?: MultipartLimits
  }
}

/**
 * Compiles what `route` reads of its request: how its body is read, the limit it is held to, and a validator for each
 * slot its schema declares. `parsers` is the table of the route's scope.
 *
 * @param name - The route in failures, e.g. `POST /pets`.
 *
 * @throws ErrConfiguration for a `bodyLimit` that is not a whole number of bytes above 0, a body schema on a method
 *   that carries no body or on a route that reads its body with `@Body(...)` or `.body(...)`, a slot that is
 *   neither a TypeBox schema nor a Standard Schema, or one the server's schema compiler refuses.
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
    body: route.bodyAs ?? 'parse',
    limit: route.bodyLimit ?? settings.bodyLimit,
    parsers,
    validators,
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
 * Reads the body of a request whose method carries one onto the request, as the route reads it. Whether the body is
 * still to come: `done` is then called once it is stored, or with why it was not. Not called otherwise.
 *
 * No `Content-Type` and no body is no body; a `Content-Type` picks the parser from the route's table before a byte is
 * read, and a parser may answer with a promise.
 *
 * @throws ErrHTTPBadRequest, ErrHTTPUnsupportedMediaType, ErrHTTPContentTooLarge, ErrRequestBodyConsumed for a body
 *   refused before it is read; `done` is called with the same.
 */
export function readBody(ctx: Context, input: RouteInput, done: (err?: Error) => void): boolean {
  const req = ctx.req
  const type = req.header('content-type')

  if (type === undefined) {
    if (req.method === 'QUERY') {
      throw new ErrHTTPBadRequest('A QUERY request must carry a Content-Type')
    }
    if (!req.hasBody()) {
      return false
    }
    if (input.body === 'parse') {
      // A Content-Length or a Transfer-Encoding says the request has a body (RFC 9112 §6.3), and a coding says it carries
      // bytes. With neither, as over HTTP/2, which may end an empty stream with a DATA frame, it is told from none by
      // reading it.
      const declared =
        req.header('content-length') !== undefined ||
        req.header('transfer-encoding') !== undefined ||
        req[kDecodeBody] !== undefined
      const any = input.parsers.any
      if (any !== undefined) {
        return parseWith(ctx, any, done, !declared)
      }
      if (declared) {
        throw new ErrHTTPUnsupportedMediaType('The request has a body but no Content-Type')
      }
      return readBytes(ctx, done, bytes => {
        if (bytes.byteLength > 0) {
          throw new ErrHTTPUnsupportedMediaType('The request has a body but no Content-Type')
        }
      })
    }
  }

  switch (input.body) {
    case 'stream':
      req.setSlot('body', req.bodyStream())
      return false
    case 'buffer':
      return readBytes(ctx, done, bytes => req.setSlot('body', bytes))
    case 'parse': {
      const essence = mediaTypeEssence(type!)
      // Read by `multipartBody(ctx)`, from the handler or `multipart()`'s onBeforeHandler hook.
      if (ctx.options[kMultipart] !== undefined && essence === 'multipart/form-data') {
        // The type it classified, which multipartBody(ctx) and multipart()'s hook take when the wire header is the same.
        // Never over a body an earlier hook built.
        req[kMultipartBody] ??= type
        return false
      }

      const entry = input.parsers.match(type!, essence)
      if (entry === undefined) {
        throw new ErrHTTPUnsupportedMediaType(`Unsupported media type "${essence}"`)
      }
      return parseWith(ctx, entry, done, false)
    }
  }
}

// Reads the body whole and hands it to `store`, inside the request: its bytes arrive outside of it. A throw or a rejection of
// `store`, and a wrapper that throws, is a failure of the body too.
function readBytes(
  ctx: Context,
  done: (err?: Error) => void,
  store: (bytes: Uint8Array) => void | PromiseLike<void>,
): true {
  ctx.req.readBodyBytes((err, bytes) => {
    if (err !== undefined) {
      done(err)
      return
    }

    let stored: void | PromiseLike<void>
    try {
      stored = ctx.run(() => store(bytes))
    } catch (failure) {
      done(asError(failure))
      return
    }
    whenStored(stored, done)
  })
  return true
}

// Calls `done` once `stored` has settled: at once when it is no promise. `done` goes back into the request on its own.
function whenStored(stored: void | PromiseLike<void>, done: (err?: Error) => void): void {
  if (isThenable(stored)) {
    adopt(stored).then(
      () => done(),
      (failure: unknown) => done(asError(failure)),
    )
  } else {
    done()
  }
}

// Hands `entry` the body as it asked for it and stores what it answers with. Whether the request waits for
// `done`. With `unlessEmpty`, a body of no bytes is left unparsed: nothing declared it. No parser starts on a
// body that arrives once the first pass is over, and what one settles with after that pass is dropped.
function parseWith(ctx: Context, entry: BodyParserEntry, done: (err?: Error) => void, unlessEmpty: boolean): boolean {
  const req = ctx.req
  const keep = (value: unknown): void => {
    if (!ctx.expired) {
      req.setSlot('body', value)
    }
  }

  if (entry.body === 'stream') {
    const kept = andThen(ctx, entry.parse(ctx, req.bodyStream()), keep)
    if (!isThenable(kept)) {
      return false
    }
    whenStored(kept, done)
    return true
  }

  return readBytes(ctx, done, bytes =>
    ctx.expired || (unlessEmpty && bytes.byteLength === 0) ? undefined : andThen(ctx, entry.parse(ctx, bytes), keep),
  )
}

/**
 * Runs the `onBeforeValidation` entries in order, each handed the body as the one before it left it, and stores
 * what an entry answers with as the body: a promise only when an entry answers with one. `undefined` and the
 * context keep the body, and so does any answer over a form left unread for `multipartBody(ctx)`. None runs once
 * the request is answered, or its first pass is over, and what one settles with after that pass is dropped.
 *
 * A throw or a rejection is left to the caller.
 */
export function runBeforeValidation(
  ctx: Context,
  entries: readonly ValueEntry<Context>[],
  from = 0,
): void | PromiseLike<void> {
  for (let i = from; i < entries.length; i++) {
    if (ctx.sent || ctx.expired) {
      return
    }

    const result = entries[i](ctx, ctx.req.body())

    if (isThenable(result)) {
      return follow(ctx, result, settled => {
        replaceBody(ctx, settled)
        return runBeforeValidation(ctx, entries, i + 1)
      })
    }

    replaceBody(ctx, result)
  }
}

// The context is what its chained methods return, never a body. A form left unread has no body to replace, and
// a request whose first pass is over takes no late one.
function replaceBody(ctx: Context, value: unknown): void {
  if (value !== undefined && value !== ctx && !ctx.expired && ctx.req[kMultipartBody] === undefined) {
    ctx.req.setSlot('body', value)
  }
}

/**
 * Validates each slot in turn, writing what validation produced back onto the request: a promise only when a validator
 * answers with one. It holds the rest until it settles, and none starts once the route timeout expired the request.
 *
 * @throws ErrRequestValidation for a slot that fails its schema; a promise rejects with the same.
 */
export function validate(ctx: Context, input: RouteInput, from = 0): void | PromiseLike<void> {
  const validators = input.validators

  for (let i = from; i < validators.length; i++) {
    if (ctx.expired) {
      return
    }

    const [slot, schema] = validators[i]
    const result = schema['~standard'].validate(slotValue(ctx, slot))

    if (isThenable(result)) {
      return follow(ctx, result, settled => {
        settle(ctx, input, slot, settled)
        return validate(ctx, input, i + 1)
      })
    }

    settle(ctx, input, slot, result)
  }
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

function settle(ctx: Context, input: RouteInput, slot: ValidationSlot, result: StandardSchemaV1.Result<unknown>): void {
  if (result.issues !== undefined) {
    throw new ErrRequestValidation(slot, result.issues, input.route)
  }

  ctx.req.setSlot(slot, result.value)
}
