import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { CookieOptions } from '../core/cookie/cookie.js'

/** The schema of the cookie configuration block, satisfying {@link CookieOptions}. */
export const CookieConfigSchema = $t.Object({
  enabled: $t.Optional($t.Boolean()),
  secret: $t.Optional($t.Union([$t.String(), $t.Array($t.String())])),
  algorithm: $t.Optional($t.UnionEnum(['SHA-256', 'SHA-384', 'SHA-512'])),
})

type _Satisfies = SchemaSatisfies<CookieOptions, InferConfig<typeof CookieConfigSchema>>
