import { type TSchema, TypeGuard } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

/**
 * Creates the required object nodes a schema declares and the input omits, each a clone of its own `default` or empty.
 */
export function materializeObjects(schema: TSchema, value: unknown): unknown {
  return visit(schema, value, new Set())
}

function visit(schema: TSchema, value: unknown, seen: Set<TSchema>): unknown {
  // Only an object has a single unambiguous shape to create. A record has no declared keys, and a union, an
  // intersect or a codec has no one branch to pick.
  if (!TypeGuard.IsObject(schema) || seen.has(schema)) {
    return value
  }

  if (!isPlainObject(value)) {
    return value
  }

  // A schema may reference itself through `Type.Recursive`, so a node is walked once per path.
  seen.add(schema)

  for (const [key, property] of Object.entries(schema.properties)) {
    // An optional object stays absent: the author said optional and meant it.
    if (!TypeGuard.IsObject(property) || TypeGuard.IsOptional(property)) {
      continue
    }

    const current = value[key] === undefined ? seedFor(property) : value[key]
    const next = visit(property, current, seen)

    if (next !== undefined) {
      value[key] = next
    }
  }

  seen.delete(schema)

  return value
}

function seedFor(schema: TSchema): unknown {
  return schema.default === undefined ? {} : Value.Clone(schema.default)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
