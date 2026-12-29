import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeine } from '../error.js'
import type { SchemaIssue } from '../schema/schema.js'

/** Thrown when a configuration cannot be declared, loaded or validated. Its `code` says which of these failed. */
export class ErrConfig extends ErrCaffeine {}

export class ErrConfigValidation extends ErrConfig {
  constructor(
    public readonly issues: SchemaIssue[],
    cause?: unknown,
  ) {
    const detail = issues.length > 0 ? `: ${issues.map(i => `${i.path}: ${i.message}`).join('; ')}` : ''
    super(
      errMessage(`Config validation failed${detail}`).reference('@caffeinejs/application', ErrConfigValidation).build(),
      'ERR_CONFIG_VALIDATION',
      cause,
    )
  }
}

/** The message an arbitrary throw carries, for a report that must not itself throw. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
