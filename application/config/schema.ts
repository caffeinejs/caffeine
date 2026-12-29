import type { StandardSchemaV1 } from '@standard-schema/spec'

import type { AnySchema } from '../schema/schema.js'
import { validateSchema } from '../schema/validate.js'
import { ErrConfigValidation } from './errors.js'
import type { ConfigSchema } from './types.js'

/** The schema of an application that declared none, which keeps the tree as it is. */
export const passthroughConfigSchema: StandardSchemaV1<unknown, unknown> = {
  '~standard': {
    version: 1,
    vendor: 'caffeine',
    validate: value => ({ value }),
  },
}

/**
 * Validates `input` and returns the typed configuration.
 *
 * @throws ErrConfigValidation when `input` does not satisfy the schema, or the schema validates asynchronously.
 */
export function validateConfig<T>(schema: ConfigSchema<T>, input: unknown): T {
  const result = validateSchema(schema as AnySchema, input, { decode: true, materialize: true })

  if (!result.ok) {
    throw new ErrConfigValidation(result.issues)
  }

  return result.value as T
}
