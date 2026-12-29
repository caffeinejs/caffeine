import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { DistLockConfig } from '../options.js'

/** The schema of the distributed lock configuration block, satisfying {@link DistLockConfig}. */
export const DistLockConfigSchema = $t.Object({
  ttl: $t.Optional($t.Duration()),
  wait: $t.Optional($t.Duration()),
  retryDelay: $t.Optional($t.Duration()),
  retryJitter: $t.Optional($t.Number({ minimum: 0, maximum: 1 })),
  backendTimeout: $t.Optional($t.Duration()),
})

type _Satisfies = SchemaSatisfies<DistLockConfig, InferConfig<typeof DistLockConfigSchema>>
