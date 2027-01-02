import type { StandardSchemaV1 } from '@standard-schema/spec'

type Result = StandardSchemaV1.Result<unknown>

type Parsed =
  | { success: true; data: unknown }
  | { success: false; error: { issues: readonly StandardSchemaV1.Issue[] } }

/** A Zod schema, or a check, which may hold one. */
interface ZodPart {
  _zod: { def: ZodDef }
}

interface ZodDef {
  type?: string
  check?: string
  when?: unknown
  element?: ZodPart
  items?: readonly ZodPart[]
  innerType?: ZodPart
  options?: readonly ZodPart[]
  catchValue?: object
}

interface ZodSchema extends StandardSchemaV1, ZodPart {
  safeParse(value: unknown, options: object): Parsed
  safeParseAsync(value: unknown, options: object): Promise<Parsed>
}

// The most values a body may hold for every issue in it to be reported. An item of a list can break every field it
// requires, so past this the issues would cost far more than the body.
const EVERY_ISSUE_UP_TO = 500

// What Zod's own `validate()` sets to stop at the first failure, from 4.6.0 on. Its types mark it as internal.
const FIRST_FAILURE = { abortEarly: true }

/** What validates as `schema` does, but stops at the first failure of a large body; `undefined` to keep `schema`. */
export function stopAtFirstFailure(
  schema: StandardSchemaV1,
): ((value: unknown) => Result | Promise<Result>) | undefined {
  if (!isZod(schema) || needsWhole(schema)) {
    return undefined
  }

  return value =>
    remaining(EVERY_ISSUE_UP_TO, value) < 0 ? firstFailure(schema, value) : schema['~standard'].validate(value)
}

// Zod 3 has no `_zod`, and ignores the flag. A schema built from `zod/v4/core` has neither method.
function isZod(schema: StandardSchemaV1): schema is ZodSchema {
  return '_zod' in schema && 'safeParse' in schema && 'safeParseAsync' in schema
}

// Whether an early stop may change more than how many issues are reported. True as well where only calling a
// function of the application would tell.
function needsWhole(schema: ZodPart): boolean {
  const parts = new Set([schema])
  // A set gives what is added to it while it is read.
  for (const part of parts) {
    const { def } = part._zod
    // The function of a `.catch()` is shown the issues. Zod marks the one it makes of a constant.
    const recovers = def.type === 'catch' && !('~constantCatch' in def.catchValue!)
    // Zod ends a list at an item that fails before its transform, and still runs the rules of the list.
    const endsShort = [def.element, ...(def.items ?? [])].some(isTransformed)
    // A rule with a `when` runs on a value cut short too. Zod sets one on its own rules of length and size.
    const runsAnyway = def.check === 'custom' && def.when !== undefined
    // Descriptors, as reading a getter may call the application: one makes a default, another a field.
    const { shape, ...members } = Object.getOwnPropertyDescriptors(def) as Record<string, PropertyDescriptor>
    const fields = fieldsOf(shape)
    if (recovers || endsShort || runsAnyway || def.type === 'lazy' || fields.some(field => field.get !== undefined)) {
      return true
    }

    for (const held of [...fields, ...Object.values(members)].flatMap(member => member.value as unknown)) {
      if ((held as Partial<ZodPart> | null | undefined)?._zod?.def !== undefined) {
        parts.add(held as ZodPart)
      }
    }
  }
  return false
}

function isTransformed(part: ZodPart | undefined): boolean {
  const def = part?._zod.def
  return def !== undefined && (def.type === 'pipe' || [def.innerType, ...(def.options ?? [])].some(isTransformed))
}

// The fields of an object as they were written: Zod keeps them on the getter that resolves them.
function fieldsOf(shape: PropertyDescriptor | undefined): PropertyDescriptor[] {
  if (shape === undefined) {
    return []
  }

  const written = (shape.get === undefined ? shape.value : (shape.get as { raw?: object }).raw) as object | undefined
  return written === undefined ? [shape] : Object.values(Object.getOwnPropertyDescriptors(written))
}

// What is left of `budget` once every value inside `value` is counted. It stops below 0, so a deep value ends it too.
function remaining(budget: number, value: unknown): number {
  // A binary body is one value.
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) {
    return budget
  }

  if (Array.isArray(value)) {
    budget -= value.length
    for (let i = 0; budget >= 0 && i < value.length; i++) {
      budget = remaining(budget, value[i])
    }
    return budget
  }

  for (const name in value) {
    budget--
    if (budget < 0) {
      break
    }
    budget = remaining(budget, (value as Record<string, unknown>)[name])
  }
  return budget
}

function firstFailure(schema: ZodSchema, value: unknown): Result | Promise<Result> {
  let parsed: Parsed
  try {
    parsed = schema.safeParse(value, FIRST_FAILURE)
  } catch {
    // An asynchronous rule throws here, as in Zod's own Standard Schema validator. Any other error rejects below.
    return schema.safeParseAsync(value, FIRST_FAILURE).then(resultOf)
  }
  return resultOf(parsed)
}

function resultOf(parsed: Parsed): Result {
  return parsed.success ? { value: parsed.data } : { issues: parsed.error.issues }
}
