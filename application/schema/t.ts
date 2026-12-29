import { type ByteSize, BYTES_PATTERN, formatBytes, parseBytes } from '@caffeinejs/std/bytes'
import { type Duration, DURATION_PATTERN, formatDuration, parseDuration } from '@caffeinejs/std/duration'
import {
  type SchemaOptions,
  type Static,
  type TLiteral,
  type TLiteralValue,
  type TSchema,
  type TString,
  type TTransform,
  type TUnion,
  CloneType,
  Type,
  JavaScriptTypeBuilder,
} from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { convertValue } from './_codegen.js'
import { DEFAULT_LIST_SEPARATOR, textList } from './text.js'

type LiteralsOf<T extends readonly TLiteralValue[]> = {
  -readonly [K in keyof T]: TLiteral<T[K] & TLiteralValue>
}

/**
 * Whether a schema node is an uploaded file — `{@link caffeineT.File}` or the items of
 * {@link caffeineT.Files}.
 */
export function isFileSchema(schema: unknown): boolean {
  return typeof schema === 'object' && schema !== null && (schema as Record<string, unknown>).format === 'binary'
}

/** Whether a schema node is marked with {@link caffeineT.Secret}. */
export function isSecretSchema(schema: unknown): boolean {
  return typeof schema === 'object' && schema !== null && (schema as Record<string, unknown>).writeOnly === true
}

/** Whether a schema describes an upload: a file, an array of files, or an object with either among its properties. */
export function hasFileSchema(schema: unknown): boolean {
  if (isFileSchema(schema)) {
    return true
  }

  if (typeof schema !== 'object' || schema === null) {
    return false
  }

  const { items, properties } = schema as { items?: unknown; properties?: unknown }

  if (isFileSchema(items)) {
    return true
  }

  if (typeof properties !== 'object' || properties === null) {
    return false
  }

  return Object.values(properties).some(
    property => isFileSchema(property) || isFileSchema((property as { items?: unknown }).items),
  )
}

/** Options for {@link caffeineT.List}. */
export interface ListOptions extends SchemaOptions {
  /** The delimiter between elements. Default `,`. */
  separator?: string
  /** Replaces the delimiter split entirely, for an encoding that is not delimited at all. */
  parse?: (raw: string) => unknown
}

/** The type of a codec whose input is text or a `T`. */
type Codec<T extends TSchema> = TTransform<TUnion<[TString, T]>, Static<T>>

const caffeineT = {
  /** A union of literals, written as a list of values: `$t.UnionEnum(['A', 'B'])`. */
  UnionEnum: <const T extends readonly TLiteralValue[]>(values: T, options?: SchemaOptions): TUnion<LiteralsOf<T>> =>
    Type.Union(values.map(value => Type.Literal(value)) as LiteralsOf<T>, options) as TUnion<LiteralsOf<T>>,

  /** The value, or `null`. */
  Nullable: <T extends TSchema>(schema: T, options?: SchemaOptions) => Type.Union([schema, Type.Null()], options),

  /** The value, or `null`, or absent altogether. */
  MaybeEmpty: <T extends TSchema>(schema: T, options?: SchemaOptions) =>
    Type.Optional(Type.Union([schema, Type.Null()], options)),

  /** A list that may also be written as delimited text, such as `a,b,c`, where an empty text is an empty list. */
  List: <T extends TSchema>(items: T, options: ListOptions = {}): Codec<ReturnType<typeof Type.Array<T>>> => {
    const { separator = DEFAULT_LIST_SEPARATOR, parse, ...schemaOptions } = options
    const target = Type.Array(items)

    return Type.Transform(Type.Union([Type.String(), target], schemaOptions))
      .Decode(value =>
        decodeInto(target, value, {
          // Delimited text carries no types of its own, so the elements are converted the way every other value
          // from an environment variable is: `$t.List($t.Number())` must yield numbers, not numeric strings.
          convert: true,
          parse: raw => (parse === undefined ? textList(raw, separator) : parse(raw)),
          unreadable: 'could not be parsed as a list',
          complaint: 'is not a list of the declared item type',
        }),
      )
      .Encode(value => value) as never
  },

  /**
   * An uploaded file in a `multipart/form-data` body, which this declares and documents but neither parses nor
   * validates.
   */
  File: (options: SchemaOptions = {}) => Type.Unsafe<File>({ ...options, type: 'string', format: 'binary' }),

  /**
   * A password, a key or a token, which the devtools show masked and `store.explain()` and `store.inspect()` do not.
   */
  Secret: <T extends TSchema>(schema: T): T => CloneType(schema, { writeOnly: true }),

  /** Several uploaded files sent under one field name, declared as {@link caffeineT.File} declares one. */
  Files: (options: SchemaOptions = {}) =>
    Type.Unsafe<File[]>({ ...options, type: 'array', items: { type: 'string', format: 'binary' } }),

  /** Reads text as JSON and checks it against `inner`, converting nothing: a number does not satisfy a string. */
  JSON: <T extends TSchema>(inner: T, options: SchemaOptions = {}): Codec<T> =>
    Type.Transform(Type.Union([Type.String(), inner], options))
      .Decode(value =>
        decodeInto(inner, value, {
          // JSON carries its own types, so nothing is coerced: `{"host":123}` against a string field is a
          // mistake worth reporting, not something to quietly turn into `"123"`.
          convert: false,
          parse: raw => JSON.parse(raw) as unknown,
          unreadable: 'is not valid JSON',
          complaint: 'is not the declared shape',
        }),
      )
      .Encode(value => JSON.stringify(value)) as never,

  /**
   * A `Duration` written as text with its unit, such as `'5s'`, `'1h30m'` or `'7d'`: a bare number other than `0` is
   * refused.
   */
  Duration: (options: SchemaOptions = {}): TTransform<TString, Duration> =>
    Type.Transform(Type.String({ ...options, pattern: DURATION_PATTERN }))
      .Decode(text => parseDuration(text))
      .Encode(d => formatDuration(d)) as never,

  /** A `ByteSize` written as text, such as `'512kb'`, `'10MB'` or a bare `'1024'`, where every unit is binary. */
  Bytes: (options: SchemaOptions = {}): TTransform<TString, ByteSize> =>
    Type.Transform(Type.String({ ...options, pattern: BYTES_PATTERN }))
      .Decode(text => parseBytes(text))
      .Encode(size => formatBytes(size)) as never,
}

/**
 * Decodes text and checks the result against `target`, with an error that never quotes the text, which may be a secret.
 */
function decodeInto<T extends TSchema>(
  target: T,
  value: unknown,
  how: { convert: boolean; parse: (raw: string) => unknown; unreadable: string; complaint: string },
): Static<T> {
  if (typeof value !== 'string') {
    return value as Static<T>
  }

  let parsed: unknown
  try {
    parsed = how.parse(value)
  } catch {
    // The parser's own message is left out: it quotes the text it rejected, and a configuration value may be a secret.
    throw new Error(`The value ${how.unreadable}`)
  }

  const decoded = how.convert ? convertValue(target, parsed) : parsed

  // TypeBox checks the encoded form only, never what `Decode` returned.
  if (!Value.Check(target, decoded)) {
    throw new Error(`The value ${how.complaint}`)
  }

  return decoded as Static<T>
}

const $t = Object.assign({}, Type, caffeineT) as JavaScriptTypeBuilder & typeof caffeineT

export { $t }
