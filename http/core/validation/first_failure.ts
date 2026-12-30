import type { StandardSchemaV1 } from '@standard-schema/spec'

type Parsed =
  | { success: true; data: unknown }
  | { success: false; error: { issues: readonly StandardSchemaV1.Issue[] } }

interface ZodParsing {
  safeParse(value: unknown, options: object): Parsed
  safeParseAsync(value: unknown, options: object): Promise<Parsed>
}

// What Zod's own `validate()` sets to stop at the first failure, from 4.6.0 on. Its types mark it as internal.
const FIRST_FAILURE = { abortEarly: true }

/** `schema`, asked to stop at its first failure; `undefined` when its library has no way to be asked. */
export function stopAtFirstFailure(schema: StandardSchemaV1): StandardSchemaV1 | undefined {
  if (!isZod(schema)) {
    return undefined
  }

  return {
    '~standard': {
      version: 1,
      vendor: 'zod',
      validate: value => {
        let parsed: Parsed
        try {
          parsed = schema.safeParse(value, FIRST_FAILURE)
        } catch {
          // An asynchronous rule throws here, as in Zod's own Standard Schema validator. Any other error rejects below.
          return schema.safeParseAsync(value, FIRST_FAILURE).then(resultOf)
        }
        return resultOf(parsed)
      },
    },
  }
}

// A schema built from `zod/v4/core` has the vendor and neither method.
function isZod(schema: StandardSchemaV1): schema is StandardSchemaV1 & ZodParsing {
  const { safeParse, safeParseAsync } = schema as Partial<ZodParsing>
  return schema['~standard'].vendor === 'zod' && typeof safeParse === 'function' && typeof safeParseAsync === 'function'
}

function resultOf(parsed: Parsed): StandardSchemaV1.Result<unknown> {
  return parsed.success ? { value: parsed.data } : { issues: parsed.error.issues }
}
