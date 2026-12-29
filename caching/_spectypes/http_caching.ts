import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { HTTPCachingOptions } from '../http/options.js'

/** The settings of {@link HTTPCachingOptions} a configuration block can carry, for `b.config(...)`. */
export const HTTPCachingConfigSchema = $t.Object({
  statusHeader: $t.Optional($t.String()),
  storeTimeout: $t.Optional($t.Duration()),
  lockTimeout: $t.Optional($t.Duration()),
  varyByQuery: $t.Optional($t.List($t.String())),
  maxEntrySize: $t.Optional($t.Bytes()),
})

type _Satisfies = SchemaSatisfies<HTTPCachingOptions, InferConfig<typeof HTTPCachingConfigSchema>>
