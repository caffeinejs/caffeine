import type { ValidationSlot } from '../error/validation.js'

/** What a schema may say about the names of the headers it checks. */
interface HeadersSchema {
  [key: string]: unknown
  properties?: Record<string, unknown>
  required?: string[]
  allOf?: HeadersSchema[]
  anyOf?: HeadersSchema[]
  oneOf?: HeadersSchema[]
  not?: HeadersSchema
}

/**
 * Sets `additionalProperties` at the top level of a slot's object schema, where the author left it open: `false` for a
 * body, `true` for headers.
 */
export function applySlotPolicy<S extends object>(schema: S, slot: ValidationSlot): S {
  if (slot !== 'headers' && slot !== 'body') {
    return schema
  }

  if (!isObjectSchema(schema) || 'additionalProperties' in schema) {
    return schema
  }

  // A closed body loses the fields the client invented, which protects against mass assignment. Closed, the headers
  // would lose those nobody declares, such as `host`. Spread keeps a TypeBox schema's kind symbols, which its compiler
  // reads.
  return { ...schema, additionalProperties: slot === 'headers' }
}

/** A copy of a headers schema with every header name it declares lower-cased, as a request's headers are keyed. */
export function lowerCaseHeaders<S extends object>(schema: S): S {
  const source = schema as HeadersSchema
  // Spread keeps a TypeBox schema's kind symbols, which its compiler reads.
  const copy: HeadersSchema = { ...source }

  if (source.properties !== undefined) {
    copy.properties = Object.fromEntries(
      Object.entries(source.properties).map(([name, property]) => [name.toLowerCase(), property]),
    )
  }
  if (source.required !== undefined) {
    copy.required = source.required.map(name => name.toLowerCase())
  }
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    const members = source[key]
    if (members !== undefined) {
      copy[key] = members.map(lowerCaseHeaders)
    }
  }
  if (source.not !== undefined) {
    copy.not = lowerCaseHeaders(source.not)
  }

  return copy as S
}

function isObjectSchema(schema: object): boolean {
  const { type, properties } = schema as { type?: unknown; properties?: unknown }
  return type === 'object' && typeof properties === 'object'
}
