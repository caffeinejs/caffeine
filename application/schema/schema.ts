import { Kind, type Static, type StaticDecode, type TSchema } from '@sinclair/typebox'
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec'

import type { SchemaIO } from './json_schema.js'

/**
 * Any schema Caffeine accepts: the `$t` dialect, or any {@link https://standardschema.dev | Standard Schema} such as
 * zod, valibot or arktype.
 */
export type AnySchema = TSchema | StandardSchemaV1

/** Infers the type validation produces, with every codec decoded. */
export type InferSchema<S extends AnySchema> = S extends TSchema
  ? StaticDecode<S>
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<S>
    : never

/**
 * Infers what crosses the wire, on the side `io` names: a codec such as `$t.Duration()` is still text there. A handler
 * sees {@link InferSchema}.
 */
export type InferWire<S extends AnySchema, IO extends SchemaIO> = S extends TSchema
  ? Static<S>
  : S extends StandardSchemaV1
    ? IO extends 'input'
      ? StandardSchemaV1.InferInput<S>
      : StandardSchemaV1.InferOutput<S>
    : never

/** A normalized validation failure. Paths are dotted (`server.port`) whatever the source library. */
export interface SchemaIssue {
  path: string
  message: string
  code?: string
}

/** Narrows to a TypeBox schema, which the `$t` dialect builds. */
export function isTypeBoxSchema(schema: unknown): schema is TSchema {
  return typeof schema === 'object' && schema !== null && Kind in schema
}

/** Narrows to a Standard Schema of any vendor. */
export function isStandardSchema(schema: unknown): schema is StandardSchemaV1 {
  return typeof schema === 'object' && schema !== null && '~standard' in schema
}

/**
 * Narrows to a Standard Schema that can also be converted to JSON Schema, as an HTTP response and the OpenAPI document
 * need.
 */
export function isStandardJSONSchema(schema: unknown): schema is StandardJSONSchemaV1 {
  return isStandardSchema(schema) && 'jsonSchema' in schema['~standard']
}

/** The implementing library — the Standard Schema vendor name, or `typebox` for the native dialect. */
export function schemaVendor(schema: AnySchema): string {
  return isStandardSchema(schema) ? schema['~standard'].vendor : 'typebox'
}
