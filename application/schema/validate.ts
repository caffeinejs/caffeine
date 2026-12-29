import { FormatRegistry, type TSchema } from '@sinclair/typebox'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import type { ValueError } from '@sinclair/typebox/errors'
import { HasTransform, TransformDecode, TransformDecodeError, TransformEncode, Value } from '@sinclair/typebox/value'
import type { StandardSchemaV1 } from '@standard-schema/spec'

import { compileAdditional, type CompiledIssue, type CompiledResult } from './_additional.js'
import { compileConvert, compileDefault, convertValue } from './_codegen.js'
import { keywordOf } from './_keywords.js'
import { materializeObjects } from './_materialize.js'
import { type AnySchema, type InferSchema, isTypeBoxSchema, type SchemaIssue } from './schema.js'

export type SchemaValidationResult<T> = { ok: true; value: T } | { ok: false; issues: SchemaIssue[] }

export interface SchemaValidateOptions {
  /**
   * Runs the codecs a `$t` schema declares, such as `$t.List`. Defaults to `false`: turn it on for values that arrive
   * as text.
   */
  decode?: boolean
  /**
   * Creates the required objects a `$t` schema declares and the input omits, so that their defaults apply. Defaults to
   * `false`.
   */
  materialize?: boolean
}

/**
 * Validates `input` synchronously, and returns the resulting value or its issues. To validate many values against one
 * schema, use {@link compileValidator}.
 */
export function validateSchema<S extends AnySchema>(
  schema: S,
  input: unknown,
  options: SchemaValidateOptions = {},
): SchemaValidationResult<InferSchema<S>> {
  if (isTypeBoxSchema(schema)) {
    return validateTypeBox(schema, input, options) as SchemaValidationResult<InferSchema<S>>
  }
  return validateStandard(schema as StandardSchemaV1, input) as SchemaValidationResult<InferSchema<S>>
}

/**
 * Prepares `schema` once, to validate many values. A `$t` schema changes the value in place and reports only the first
 * issue: hand it a value nobody else holds.
 *
 * @throws TypeCompilerUnknownTypeError when the TypeBox schema holds a kind TypeBox cannot check, such as
 *   `$t.Unsafe(...)`.
 * @throws TypeCompilerTypeGuardError when TypeBox refuses the schema, such as a `pattern` that is not a regular
 *   expression.
 * @throws SyntaxError when a `patternProperties` key is not a regular expression.
 */
export function compileValidator<S extends AnySchema>(schema: S): StandardSchemaV1<unknown, InferSchema<S>> {
  if (!isTypeBoxSchema(schema)) {
    return schema as StandardSchemaV1<unknown, InferSchema<S>>
  }

  const validate = compileTypeBox(schema, true)
  return {
    '~standard': {
      version: 1,
      vendor: 'caffeine',
      validate: input => {
        const result = validate(input)
        return result.ok ? { value: result.value as InferSchema<S> } : { issues: [standardIssue(result.issue)] }
      },
    },
  }
}

/**
 * Sets the check of `format: name` in a `$t` schema, replacing one already registered. A schema naming a format nobody
 * registered refuses every value.
 */
export function registerFormat(name: string, check: (value: string) => boolean): void {
  FormatRegistry.Set(name, check)
}

/** Whether a check is registered for the string format `name`. */
export function hasFormat(name: string): boolean {
  return FormatRegistry.Has(name)
}

/** Whether a schema holds a codec, such as `$t.Duration()`, which a Standard Schema never does. */
function hasCodec(schema: AnySchema): boolean {
  return isTypeBoxSchema(schema) && HasTransform(schema, [])
}

/**
 * Builds the function that runs a schema's codecs the other way: the `Duration` `5000` becomes `'5s'`. `undefined` when
 * the schema holds no codec.
 */
export function compileEncoder(schema: AnySchema): ((value: unknown) => unknown) | undefined {
  if (!hasCodec(schema)) {
    return undefined
  }
  return value => TransformEncode(schema as TSchema, [], value)
}

function compileTypeBox(authored: TSchema, decode: boolean): (input: unknown) => CompiledResult {
  // The keys an object does not declare, which TypeBox cannot check as Ajv does, are handled apart; TypeBox gets the
  // rest. Nothing under a key `decode` leaves undecoded is decoded either.
  const additional = compileAdditional(authored, (child, decodeChild) => compileTypeBox(child, decode && decodeChild))
  const schema = additional.schema
  const checker = TypeCompiler.Compile(schema)
  const decodes = decode && HasTransform(schema, [])
  // A schema that declares no default has nothing to fill.
  const fill = hasDefault(schema) ? compileDefault(schema) : undefined
  const convert = compileConvert(schema)

  return input => {
    let value = fill === undefined ? input : fill(input)
    value = convert(value)

    const issue = additional.apply(value)
    if (issue !== undefined) {
      return { ok: false, issue }
    }

    if (!checker.Check(value)) {
      // Only the first error is read. TypeBox lists them with its interpreted check, which can accept what the
      // compiled one refuses, such as a number a pattern matches: the value is refused all the same.
      const [error] = checker.Errors(value)
      return { ok: false, issue: error === undefined ? unexplainedIssue() : compiledIssue(error) }
    }

    if (!decodes) {
      return { ok: true, value }
    }

    try {
      // Checked just above, so `TransformDecode` skips the check `Value.Decode` would run again.
      return { ok: true, value: TransformDecode(schema, [], value) }
    } catch (error) {
      return { ok: false, issue: compiledDecodeIssue(error) }
    }
  }
}

// Whether a `default` is declared anywhere in `node`.
function hasDefault(node: unknown): boolean {
  if (Array.isArray(node)) {
    return node.some(hasDefault)
  }
  if (typeof node !== 'object' || node === null) {
    return false
  }
  return Object.hasOwn(node, 'default') || Object.values(node).some(hasDefault)
}

// A Standard Schema issue leaves its path out at the root.
function standardIssue(issue: CompiledIssue): StandardSchemaV1.Issue & { readonly code: string } {
  return issue.path.length === 0 ? { message: issue.message, code: issue.code } : issue
}

function compiledIssue(error: ValueError): CompiledIssue {
  return { message: error.message, path: pointerSegments(error.path), code: keywordOf(error.type) }
}

// A value the check refuses with no error to say where: reported at the root.
function unexplainedIssue(): CompiledIssue {
  return { message: 'Expected a value the schema accepts', path: [], code: 'type' }
}

function compiledDecodeIssue(error: unknown): CompiledIssue {
  if (error instanceof TransformDecodeError) {
    return { message: error.error.message, path: pointerSegments(error.path), code: 'decode' }
  }

  return { message: error instanceof Error ? error.message : String(error), path: [], code: 'decode' }
}

// RFC 6901: `~1` before `~0`, so `~01` reads as `~1` and not as `/`.
function pointerSegments(pointer: string): string[] {
  return pointer === ''
    ? []
    : pointer
        .slice(1)
        .split('/')
        .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
}

/** Converts, completes and checks a copy of `input`. */
function validateTypeBox(
  schema: TSchema,
  input: unknown,
  options: SchemaValidateOptions,
): SchemaValidationResult<unknown> {
  let value = Value.Clone(input)
  if (options.materialize === true) {
    value = materializeObjects(schema, value)
  }
  value = Value.Default(schema, value)
  value = convertValue(schema, value)
  value = Value.Clean(schema, value)

  if (Value.Check(schema, value)) {
    return options.decode === true ? decodeCodecs(schema, value) : { ok: true, value }
  }

  const issues = [...Value.Errors(schema, value)].map<SchemaIssue>(error => ({
    path: pointerToDotted(error.path),
    message: error.message,
    code: String(error.type),
  }))

  return { ok: false, issues }
}

/** Runs the codecs on a value already checked, and turns what one throws into an issue. */
function decodeCodecs(schema: TSchema, value: unknown): SchemaValidationResult<unknown> {
  if (!HasTransform(schema, [])) {
    return { ok: true, value }
  }

  try {
    return { ok: true, value: Value.Decode(schema, value) }
  } catch (error) {
    return { ok: false, issues: [decodeIssue(error)] }
  }
}

function decodeIssue(error: unknown): SchemaIssue {
  if (error instanceof TransformDecodeError) {
    return {
      path: pointerToDotted(error.path),
      message: error.error.message,
      code: 'Decode',
    }
  }

  return { path: '', message: error instanceof Error ? error.message : String(error), code: 'Decode' }
}

function validateStandard(schema: StandardSchemaV1, input: unknown): SchemaValidationResult<unknown> {
  const result = schema['~standard'].validate(input)

  if (result instanceof Promise) {
    return {
      ok: false,
      issues: [
        {
          path: '',
          message: `Async schema validation is not supported: the "${schema['~standard'].vendor}" schema returned a Promise`,
        },
      ],
    }
  }

  if (result.issues) {
    return { ok: false, issues: result.issues.map(toSchemaIssue) }
  }

  return { ok: true, value: result.value }
}

/** Turns a Standard Schema issue into a {@link SchemaIssue}: its path as dotted keys (`items.0.qty`), and its message. */
export function toSchemaIssue(issue: StandardSchemaV1.Issue): SchemaIssue {
  const path = (issue.path ?? []).map(segment => String(typeof segment === 'object' ? segment.key : segment)).join('.')

  return { path, message: issue.message }
}

/** TypeBox reports a JSON Pointer (`/server/port`); the rest of Caffeine speaks dotted paths (`server.port`). */
function pointerToDotted(pointer: string): string {
  return pointer.replace(/^\//, '').replaceAll('/', '.')
}
