import type { AnySchema } from '@caffeinejs/application/schema'
import type { TSchema } from '@sinclair/typebox'
import type { StandardSchemaV1 } from '@standard-schema/spec'

/** Writes one response's JSON text. */
export type CompiledSerializer = (value: unknown) => string

/**
 * Turns a route's schemas into its validators and its response serializers. The server's `schemaCompiler` setting picks
 * it; {@link typeBoxSchemaCompiler} is the default.
 */
export interface SchemaCompiler {
  /**
   * Builds the validator of a request slot, which fills defaults, converts text to the declared types and decodes
   * codecs. It drops an undeclared key where the schema says `additionalProperties: false`.
   *
   * @param input - `context` names the route and slot in failures, e.g. `POST /pets body`.
   * @throws ErrConfiguration for a schema it cannot compile.
   */
  validator(input: { readonly schema: TSchema; readonly context: string }): StandardSchemaV1
  /**
   * Builds the function that writes the values a status sends as JSON. Leave out each property the schema does not
   * allow, so that it never reaches a client.
   *
   * @param input - `context` names the route and status in failures, e.g. `POST /pets response 200`.
   * @throws ErrConfiguration for a schema it cannot compile.
   */
  serializer(input: { readonly schema: AnySchema; readonly context: string }): CompiledSerializer
}
