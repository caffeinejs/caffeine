import { isValidKey, type AbstractCtor, type Binding, type Container, type NamedToken } from '@caffeinejs/di'

import type { IContext } from '../../context.js'
import { mediaTypeEssence } from '../error/serializer.js'
import type { BodyMode } from '../routing/spec.js'
import { parseBody } from './body.js'
import { configurationError } from './error.js'

/** What a body parser is handed: the stream when it was added with `{ body: 'stream' }`, the whole body otherwise. */
export type BodyOf<M extends BodyMode> = M extends 'stream' ? ReadableStream<Uint8Array> : Uint8Array

/** A body parser written as a function: what it returns, or what its promise settles with, is the request's body. */
export type BodyParserFunction<B = Uint8Array> = (ctx: IContext, body: B) => unknown

/**
 * A body parser the container manages: the class a parser extends, and the key it is bound under,
 * `.bodyParser('application/xml', XMLParser)`.
 *
 * It is resolved from the container for each request that needs it: the container hands back the one instance of
 * a singleton, and a new one where the binding is scoped to the request. Any other function handed to `bodyParser`
 * is called as the parser.
 */
export abstract class BodyParser<B = Uint8Array> {
  /** Only a subclass is a parser. */
  declare protected readonly nominal: never

  /** The body it takes: a parser of a stream is no parser of a body that may be bytes. */
  declare protected readonly accepts: (body: B) => void

  /** The body of the request: returned, or what the returned promise settles with. */
  abstract parse(ctx: IContext, body: B): unknown
}

/** The container key of a parser: a named token, or a class that extends {@link BodyParser}. */
export type BodyParserKey<B = Uint8Array> = NamedToken<BodyParser<B>> | AbstractCtor<BodyParser<B>>

/** What `bodyParser(...)` takes as the parser: a function, or the container key of a {@link BodyParser}. */
export type BodyParserSource<B = Uint8Array> = BodyParserFunction<B> | BodyParserKey<B>

/** The media types a parser is added for: one, or a list. `'*'` is any type no other parser names. */
export type BodyParserType = string | RegExp | readonly (string | RegExp)[]

export interface BodyParserOptions<M extends BodyMode = BodyMode> {
  /** How the parser takes the body: `'buffer'` whole, as with no options, or `'stream'` unread. */
  readonly body: M
}

/**
 * The options `bodyParser(...)` takes after the parser: required, and never `undefined`, when the parser may be handed
 * a stream.
 */
export type BodyParserArgs<M extends BodyMode> = 'stream' extends M
  ? [options: BodyParserOptions<M>]
  : [options?: BodyParserOptions<M>]

/** What a server, a listener and a plugin's `context.server` add and remove body parsers with. */
export interface BodyParserMethods {
  /**
   * Adds a parser for request bodies of `type`: what it answers with, or what its promise settles with, is the body
   * `ctx.req.body()` returns, an `onBeforeValidation` hook is handed and the route's body schema validates. What a
   * parser throws goes through the error handlers as any other error: an `ErrHTTP`, such as `ErrHTTPBadRequest`,
   * for a body it cannot read.
   *
   * `type` is a media type, a RegExp, `'*'`, or a list of them. A request's `Content-Type` picks the parser in this
   * order: a string added with the same parameters, a string added with the same type and subtype, the RegExps,
   * newest first, then `'*'`, which also takes a body that names no `Content-Type`, but for a `QUERY` request,
   * which answers 400 without one. No match answers 415. Type,
   * subtype and parameter names compare without case, and so does a `charset`. A RegExp is tested against the type
   * written as `type/subtype; name="value"`, so one that ends in `$` misses a request that adds a parameter: end it
   * with `(;|$)`. One that neither starts with `^` nor holds `;?` can match through a parameter, and is reported
   * with a warning at start-up.
   *
   * The parser is handed the whole body, within the route's `bodyLimit` and decoded, or, added with
   * `{ body: 'stream' }`, the body as a stream held to that limit, which it reads itself. A class that extends
   * {@link BodyParser}, or a token bound to one, is resolved from the container.
   *
   * It covers the routes of the server, or of the router or controller the plugin calling it is used on, and what is
   * nested in it; calls apply in the order written. A route that reads its body with `@Body(...)` or `.body(...)`
   * runs no parser, and a form `multipart()` leaves unread stays unread.
   *
   * @throws ErrConfiguration at start-up for a type that is empty or not a media type, for a string or a RegExp
   *   already added in this scope or one above it, unless it replaces a parser the server starts with, and for a
   *   key nothing is bound to. A later `'*'` replaces an earlier one.
   */
  bodyParser<M extends BodyMode = 'buffer'>(
    type: BodyParserType,
    parser: BodyParserSource<BodyOf<M>>,
    ...options: BodyParserArgs<M>
  ): this

  /**
   * Removes the parser added for each `type`, one the server starts with included: with none left to take it, a
   * body of that type answers 415. A type no parser was added for is ignored.
   */
  removeBodyParser(type: BodyParserType): this

  /** Removes every parser, the ones the server starts with included. */
  removeAllBodyParsers(): this
}

/**
 * The parsers every server starts with: `json` for `application/json`, `text` for `text/plain` and `form` for
 * `application/x-www-form-urlencoded`. Add one under another type to read that type the same way:
 * `.bodyParser('application/vnd.api+json', BodyParsers.json)`.
 */
export const BodyParsers = Object.freeze({
  json: (_ctx: IContext, body: Uint8Array): unknown => parseBody('application/json', body),
  text: (_ctx: IContext, body: Uint8Array): unknown => parseBody('text/plain', body),
  form: (_ctx: IContext, body: Uint8Array): unknown => parseBody('application/x-www-form-urlencoded', body),
})

// A source whatever body it takes: each `bodyParser` call is typed on its own.
type AnySource = BodyParserSource<any>

/** One `bodyParser`, `removeBodyParser` or `removeAllBodyParsers` call, as a scope's entry recorded it. */
export type BodyParserOp =
  | { readonly kind: 'add'; readonly type: BodyParserType; readonly parser: AnySource; readonly body: BodyMode }
  | { readonly kind: 'remove'; readonly type: BodyParserType }
  | { readonly kind: 'removeAll' }

/** Makes the call `op` recorded on `server`. */
export function applyBodyParserOp(server: BodyParserMethods, op: BodyParserOp): void {
  switch (op.kind) {
    case 'add':
      server.bodyParser<BodyMode>(op.type, op.parser, { body: op.body })
      break
    case 'remove':
      server.removeBodyParser(op.type)
      break
    case 'removeAll':
      server.removeAllBodyParsers()
      break
  }
}

/** One parser as a request runs it. */
export interface BodyParserEntry {
  readonly body: BodyMode
  readonly parse: (ctx: IContext, body: Uint8Array | ReadableStream<Uint8Array>) => unknown
  /** Whether it is one the server starts with, which an added one may replace. */
  readonly builtIn: boolean
}

// RFC 9110 §5.6.2 `token`, on both sides of the `/`.
const MEDIA_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/
// RFC 9110 §5.6.6 `parameter`, first in the list or after a `;`: its name, then a token or a quoted string.
const PARAMETER =
  /(?:^|;)\s*([\w!#$%&'*+.^`|~-]+)=("(?:[\t !\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t -\xff])*"|[\w!#$%&'*+.^`|~-]+)/g
// RFC 9110 §5.6.4 `quoted-pair`.
const QUOTED_PAIR = /\\([\t -\xff])/g
// What a quoted value writes as a `quoted-pair`, so two parameter lists never write the same.
const ESCAPED = /["\\]/g

/**
 * `value`, a `Content-Type`, as parsers are matched against it: `type/subtype; name="value"; …`, the type, the
 * subtype, the parameter names and a `charset` lower-cased, every value quoted, with its `"` and `\` escaped.
 * `undefined` when its type or subtype is not a token. A parameter that is not one is left out.
 */
export function normalizeMediaType(value: string): string | undefined {
  const essence = mediaTypeEssence(value)
  if (!MEDIA_TYPE.test(essence)) {
    return undefined
  }

  const end = value.indexOf(';')
  if (end === -1) {
    return essence
  }

  const parameters = new Map<string, string>()
  for (const [, key, raw] of value
    .slice(end + 1)
    .trim()
    .matchAll(PARAMETER)) {
    const name = key.toLowerCase()
    const text = raw.startsWith('"') ? raw.slice(1, -1).replace(QUOTED_PAIR, '$1') : raw
    // RFC 9110 §8.3.2: charset names are matched case-insensitively.
    parameters.set(name, name === 'charset' ? text.toLowerCase() : text)
  }

  let normal = essence
  for (const [name, text] of parameters) {
    normal += `; ${name}="${text.replace(ESCAPED, '\\$&')}"`
  }
  return normal
}

/** The parsers of one scope, by media type: a scope's own are laid over a copy of its parent's. */
export class BodyParserTable {
  #exact = new Map<string, BodyParserEntry>()
  /** Newest first. */
  #patterns: (readonly [RegExp, BodyParserEntry])[] = []
  #any: BodyParserEntry | undefined
  // Whether a string was added with parameters: only then is a request's full type worth normalizing first.
  #parameterized = false

  /** The table every server starts from. */
  static builtIn(): BodyParserTable {
    const table = new BodyParserTable()
    const entry = (parse: BodyParserFunction): BodyParserEntry => ({
      body: 'buffer',
      parse: parse as BodyParserEntry['parse'],
      builtIn: true,
    })
    table.#exact.set('application/json', entry(BodyParsers.json))
    table.#exact.set('text/plain', entry(BodyParsers.text))
    table.#exact.set('application/x-www-form-urlencoded', entry(BodyParsers.form))
    return table
  }

  /** The `'*'` parser: what a body that names no `Content-Type` runs. */
  get any(): BodyParserEntry | undefined {
    return this.#any
  }

  copy(): BodyParserTable {
    const table = new BodyParserTable()
    table.#exact = new Map(this.#exact)
    table.#patterns = [...this.#patterns]
    table.#any = this.#any
    table.#parameterized = this.#parameterized
    return table
  }

  /**
   * Applies one call. `compile` turns the call's parser into what a request runs, once per call; `warn` is told
   * of a RegExp that can match through a parameter.
   *
   * @throws ErrConfiguration for a type that is empty or not a media type, and for a string or a RegExp already
   *   added.
   */
  apply(
    op: BodyParserOp,
    compile: (source: AnySource) => BodyParserEntry['parse'],
    warn: (pattern: RegExp) => void,
  ): void {
    if (op.kind === 'removeAll') {
      this.#exact.clear()
      this.#patterns = []
      this.#any = undefined
      this.#parameterized = false
      return
    }

    const types = typeof op.type === 'string' || op.type instanceof RegExp ? [op.type] : op.type
    if (op.kind === 'remove') {
      for (const type of types) {
        this.#remove(type)
      }
      return
    }

    const entry: BodyParserEntry = { body: op.body, parse: compile(op.parser), builtIn: false }
    for (const type of types) {
      this.#add(type, entry, warn)
    }
  }

  /**
   * The parser a request whose `Content-Type` is `type` runs, `essence` being its type and subtype as
   * `mediaTypeEssence` reads them; `undefined` for none, and for a type that is not a media type.
   */
  match(type: string, essence: string): BodyParserEntry | undefined {
    let full: string | undefined
    if (this.#parameterized && type.includes(';')) {
      full = normalizeMediaType(type)
      if (full === undefined) {
        return undefined
      }
      const exact = this.#exact.get(full)
      if (exact !== undefined) {
        return exact
      }
    }

    const named = this.#exact.get(essence)
    if (named !== undefined) {
      return named
    }

    full ??= normalizeMediaType(type)
    if (full === undefined) {
      return undefined
    }
    for (const [pattern, entry] of this.#patterns) {
      // A `g` or `y` flag keeps the place the last test stopped at.
      pattern.lastIndex = 0
      if (pattern.test(full)) {
        return entry
      }
    }
    return this.#any
  }

  #add(type: string | RegExp, entry: BodyParserEntry, warn: (pattern: RegExp) => void): void {
    if (type instanceof RegExp) {
      if (this.#patterns.some(([pattern]) => String(pattern) === String(type))) {
        throw duplicate(String(type))
      }
      if (!type.source.startsWith('^') && !type.source.includes(';?')) {
        warn(type)
      }
      this.#patterns.unshift([type, entry])
      return
    }

    const text = type.trim()
    if (text === '') {
      throw configurationError(
        'Cannot add a body parser: its media type is empty',
        'Name a media type, such as "application/xml"',
        'Write "*" for any media type no other parser names',
      )
    }
    if (text === '*') {
      this.#any = entry
      return
    }

    const key = normalizeMediaType(text)
    if (key === undefined) {
      throw configurationError(
        `Cannot add a body parser for "${text}": it is not a media type`,
        'Write it as a type and a subtype, such as "application/xml"',
      )
    }
    if (this.#exact.get(key)?.builtIn === false) {
      throw duplicate(text)
    }
    this.#exact.set(key, entry)
    this.#parameterized ||= key.includes(';')
  }

  #remove(type: string | RegExp): void {
    if (type instanceof RegExp) {
      this.#patterns = this.#patterns.filter(([pattern]) => String(pattern) !== String(type))
      return
    }

    const text = type.trim()
    if (text === '*') {
      this.#any = undefined
      return
    }
    const key = normalizeMediaType(text)
    if (key !== undefined) {
      this.#exact.delete(key)
    }
  }
}

function duplicate(type: string): Error {
  return configurationError(
    `Cannot add a body parser for "${type}": one is already added for it`,
    'Call removeBodyParser(...) for it before adding this one',
    'Add it once',
  )
}

/**
 * What a request runs for `source`: the function itself, or the `parse` of the parser its key is bound to,
 * resolved from the container on each call.
 *
 * @throws ErrConfiguration for a key nothing is bound to.
 */
export function compileBodyParser(
  container: Pick<Container, 'getBinding' | 'wrapBinding'>,
  source: AnySource,
): BodyParserEntry['parse'] {
  if (!isKey(source)) {
    return source as BodyParserEntry['parse']
  }

  const binding = container.getBinding(source) as Binding<BodyParser<any>> | undefined
  if (binding === undefined) {
    const name = typeof source === 'function' ? source.name : String(source)
    throw configurationError(
      `Cannot add the body parser "${name}": nothing is bound to it in the container`,
      'Decorate the class with "@Injectable()" so it is registered in the container',
      'Pass a function to have it called as the parser',
    )
  }

  const provider = container.wrapBinding<BodyParser<any>>(binding)
  return (ctx, body) => provider.get().parse(ctx, body)
}

// A class and a parser function are both functions: a class is a key only when it extends the parser class.
function isKey(source: AnySource): source is BodyParserKey<any> {
  if (typeof source !== 'function') {
    return isValidKey(source)
  }

  return source === BodyParser || (source as { prototype?: unknown }).prototype instanceof BodyParser
}
