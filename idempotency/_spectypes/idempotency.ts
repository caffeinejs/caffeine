import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { IdempotencyConfig } from '../options.js'

/** The settings of {@link IdempotencyConfig} a configuration block carries, for `i.config(...)`. */
export const IdempotencyConfigSchema = $t.Object({
  ttl: $t.Optional($t.Duration()),
  lockTtl: $t.Optional($t.Duration()),
  maxLockHold: $t.Optional($t.Duration()),
  retryAfter: $t.Optional($t.Duration()),
  storeTimeout: $t.Optional($t.Duration()),
  maxOutcomeSize: $t.Optional($t.Bytes()),
})

type _Satisfies = SchemaSatisfies<IdempotencyConfig, InferConfig<typeof IdempotencyConfigSchema>>
