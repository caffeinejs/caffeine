import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { BullMQConfig } from '../config.js'

/** The schema of one BullMQ instance's configuration block, satisfying {@link BullMQConfig}. */
export const BullMQConfigSchema = $t.Object({
  connection: $t.Optional(
    $t.Object({
      url: $t.Optional($t.Secret($t.String())),
      host: $t.Optional($t.String()),
      port: $t.Optional($t.Number()),
      username: $t.Optional($t.String()),
      password: $t.Optional($t.Secret($t.String())),
      db: $t.Optional($t.Number()),
      tls: $t.Optional($t.Boolean()),
    }),
  ),
  prefix: $t.Optional($t.String()),
  workers: $t.Optional($t.Boolean()),
  drainTimeout: $t.Optional($t.Duration()),
})

type _Satisfies = SchemaSatisfies<BullMQConfig, InferConfig<typeof BullMQConfigSchema>>
