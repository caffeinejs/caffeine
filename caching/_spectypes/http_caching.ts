import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { HTTPCachingOptions } from '../http/options.js'

/**
 * The schema of the HTTP caching configuration block, satisfying {@link HTTPCachingOptions}. Hand the node to
 * `HTTPCaching((b, { config }) => b.config(...))`.
 *
 * The store, the ETag generator, the observer, the lock and the tag header are objects, functions or container tokens,
 * and stay in code.
 *
 * The timeouts are `$t.Duration()`, so `CACHE__STORE_TIMEOUT=250` fails validation at `bootstrap()` where `250ms`
 * passes, and `maxEntrySize` is `$t.Bytes()`. `varyByQuery` is a `$t.List`, so `CACHE__VARY_BY_QUERY=page,sort` is
 * two parameters.
 */
export const HTTPCachingConfigSchema = $t.Object({
  statusHeader: $t.Optional($t.String()),
  storeTimeout: $t.Optional($t.Duration()),
  lockTimeout: $t.Optional($t.Duration()),
  varyByQuery: $t.Optional($t.List($t.String())),
  maxEntrySize: $t.Optional($t.Bytes()),
})

type _Satisfies = SchemaSatisfies<HTTPCachingOptions, InferConfig<typeof HTTPCachingConfigSchema>>
