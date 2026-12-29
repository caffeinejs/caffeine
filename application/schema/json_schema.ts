import { ErrSchemaConversion, ErrSchemaNotRepresentable } from './errors.js'
import { type AnySchema, isStandardJSONSchema, isTypeBoxSchema, schemaVendor } from './schema.js'

/** A plain JSON Schema object. */
export type JSONSchema = Record<string, unknown>

/** Which side of a schema to convert: `input` is what arrives, `output` what validation produced. */
export type SchemaIO = 'input' | 'output'

/**
 * Draft-07: Ajv, which fast-json-stringify builds on, rejects a schema whose `$schema` names a draft it has no
 * meta-schema for.
 */
const JSON_SCHEMA_TARGET = 'draft-07'

/** Every type JSON Schema defines. */
const JSON_SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'string', 'integer'])

/** Keywords whose value is a single subschema. */
const SCHEMA_KEYWORDS = [
  'additionalItems',
  'additionalProperties',
  'contains',
  'else',
  'if',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
] as const

/** Keywords whose value is an array of subschemas, but for `items`, which can also be a single one. */
const SCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const

/** Keywords whose value maps names to subschemas. */
const SCHEMA_RECORD_KEYWORDS = ['$defs', 'definitions', 'dependentSchemas', 'patternProperties', 'properties'] as const

/**
 * Converts a schema to a plain JSON Schema object. What JSON Schema cannot express, such as a custom refinement, can be
 * missing from the result.
 *
 * @param context - Where the schema is attached (`POST /pets body`), used to make a failure locatable.
 * @throws ErrSchemaConversion when the schema cannot be represented as JSON Schema.
 * @throws ErrSchemaNotRepresentable when the result names a type JSON Schema does not define.
 */
export function toJSONSchema(schema: AnySchema, io: SchemaIO, context: string): JSONSchema {
  if (isTypeBoxSchema(schema)) {
    assertRepresentable(schema as JSONSchema, context, '')
    return schema as JSONSchema
  }

  const vendor = schemaVendor(schema)

  if (!isStandardJSONSchema(schema)) {
    throw new ErrSchemaConversion(
      vendor,
      context,
      `the "${vendor}" schema does not implement the Standard Schema JSON Schema conversion`,
    )
  }

  let converted: JSONSchema
  try {
    converted = schema['~standard'].jsonSchema[io]({ target: JSON_SCHEMA_TARGET })
  } catch (cause) {
    throw new ErrSchemaConversion(vendor, context, describe(cause), cause)
  }

  const stripped = stripDialect(converted)

  assertRepresentable(stripped, context, '')

  return stripped
}

/** Drops the `$schema` declaration, since Ajv refuses a schema that names a draft it does not know. */
function stripDialect(schema: JSONSchema): JSONSchema {
  if (!('$schema' in schema)) {
    return schema
  }

  const { $schema: _, ...rest } = schema
  return rest
}

/** Throws when a `type` in the schema is not one JSON Schema defines, which Ajv would not compile. */
function assertRepresentable(schema: JSONSchema, context: string, path: string): void {
  const type = schema.type
  if (typeof type === 'string') {
    assertJsonType(type, context, path)
  } else if (Array.isArray(type)) {
    for (const member of type) {
      if (typeof member === 'string') {
        assertJsonType(member, context, path)
      }
    }
  }

  for (const keyword of SCHEMA_KEYWORDS) {
    const child = schema[keyword]
    if (isSchema(child)) {
      assertRepresentable(child, context, joinPath(path, keyword))
    }
  }

  for (const keyword of SCHEMA_LIST_KEYWORDS) {
    const list = schema[keyword]
    if (!Array.isArray(list)) {
      continue
    }
    for (let i = 0; i < list.length; i++) {
      const child = list[i]
      if (isSchema(child)) {
        assertRepresentable(child, context, `${joinPath(path, keyword)}[${i}]`)
      }
    }
  }

  for (const keyword of SCHEMA_RECORD_KEYWORDS) {
    const record = schema[keyword]
    if (!isSchema(record)) {
      continue
    }
    for (const [key, child] of Object.entries(record)) {
      if (isSchema(child)) {
        assertRepresentable(child, context, joinPath(path, `${keyword}.${key}`))
      }
    }
  }

  const items = schema.items
  if (Array.isArray(items)) {
    for (let i = 0; i < items.length; i++) {
      const child = items[i]
      if (isSchema(child)) {
        assertRepresentable(child, context, `${joinPath(path, 'items')}[${i}]`)
      }
    }
  } else if (isSchema(items)) {
    assertRepresentable(items, context, joinPath(path, 'items'))
  }
}

function assertJsonType(type: string, context: string, path: string): void {
  if (JSON_SCHEMA_TYPES.has(type)) {
    return
  }
  throw new ErrSchemaNotRepresentable(context, path, type, ...solutionsFor(type))
}

function solutionsFor(jsonType: string): string[] {
  if (jsonType === 'undefined') {
    return [
      'Use "$t.Optional(x)" to allow the property to be absent, which is how JSON Schema expresses absence',
      'Use "$t.Nullable(x)" to allow an explicit null',
      'Use "$t.MaybeEmpty(x)" to allow both',
    ]
  }
  return [
    'Replace the unrepresentable type with a JSON Schema type that Ajv can compile',
    'Keep TypeBox-only types such as "$t.Undefined" on configuration schemas, which TypeBox Value can check',
  ]
}

function joinPath(parent: string, child: string): string {
  return parent === '' ? child : `${parent}.${child}`
}

function isSchema(value: unknown): value is JSONSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
