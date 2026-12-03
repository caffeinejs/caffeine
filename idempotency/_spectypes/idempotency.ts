import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { IdempotencyConfig } from '../options.js'

/**
 * The schema of the idempotency configuration block, satisfying {@link IdempotencyConfig}. Hand the node to
 * `Idempotency((i, { config }) => i.config(...))`.
 *
 * Every member is optional and nothing is defaulted here: the feature owns its defaults. The durations are
 * `$t.Duration()`, so `IDEMPOTENCY__LOCK_TTL=30s` is thirty seconds; `maxOutcomeSize` is `$t.Bytes()`, so `1mb`.
 */
export const IdempotencyConfigSchema = $t.Object({
  ttl: $t.Optional($t.Duration()),
  lockTtl: $t.Optional($t.Duration()),
  maxLockHold: $t.Optional($t.Duration()),
  retryAfter: $t.Optional($t.Duration()),
  storeTimeout: $t.Optional($t.Duration()),
  maxOutcomeSize: $t.Optional($t.Bytes()),
})

type _Satisfies = SchemaSatisfies<IdempotencyConfig, InferConfig<typeof IdempotencyConfigSchema>>
