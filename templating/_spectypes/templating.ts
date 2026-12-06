import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { TemplatingConfig } from '../builder.js'

/** The schema of the templating configuration block, satisfying {@link TemplatingConfig}. Hand the node to `Templating((t, { config }) => t.config(...))`. */
export const TemplatingConfigSchema = $t.Object({
  cache: $t.Optional($t.Boolean()),
  cacheSize: $t.Optional($t.Integer({ minimum: 1 })),
})

type _Satisfies = SchemaSatisfies<TemplatingConfig, InferConfig<typeof TemplatingConfigSchema>>
