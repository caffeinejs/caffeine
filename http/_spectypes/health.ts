import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { HealthConfig } from '../core/health/options.js'

/** The schema of the health configuration block, satisfying {@link HealthConfig}. */
export const HealthConfigSchema = $t.Object({
  enabled: $t.Optional($t.Boolean()),
  paths: $t.Optional(
    $t.Object({
      live: $t.Optional($t.String()),
      ready: $t.Optional($t.String()),
      startup: $t.Optional($t.String()),
    }),
  ),
  indicatorTimeout: $t.Optional($t.Duration()),
  probeDeadline: $t.Optional($t.Duration()),
  cacheTtl: $t.Optional($t.Duration()),
  verbose: $t.Optional($t.Boolean()),
  exclude: $t.Optional($t.Boolean()),
})

type _Satisfies = SchemaSatisfies<HealthConfig, InferConfig<typeof HealthConfigSchema>>
