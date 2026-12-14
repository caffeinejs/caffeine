import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { ProxyConfig } from '../core/proxy/plugin.js'

const Retry = $t.Object({
  maxAttempts: $t.Optional($t.Integer({ minimum: 1 })),
  methods: $t.Optional($t.List($t.String())),
  statuses: $t.Optional($t.List($t.Integer({ minimum: 200, maximum: 599 }))),
  backoff: $t.Optional($t.Duration()),
  maxDelay: $t.Optional($t.Duration()),
})

/**
 * The `proxy()` plugin's block. `pick`, `transport` and the two rewrite hooks are functions, and turning `forwarded`, `via`
 * or `idleTimeout` off is a value the text cannot write: they stay in code.
 */
export const ProxyConfigSchema = $t.Object({
  upstream: $t.Optional($t.List($t.String())),
  prefix: $t.Optional($t.String()),
  stripPrefix: $t.Optional($t.Boolean()),
  methods: $t.Optional($t.List($t.String())),
  bodyLimit: $t.Optional($t.Bytes()),
  timeout: $t.Optional($t.Duration()),
  idleTimeout: $t.Optional($t.Duration()),
  retry: $t.Optional(Retry),
  forwarded: $t.Optional($t.UnionEnum(['replace', 'append'])),
  via: $t.Optional($t.String()),
  preserveHost: $t.Optional($t.Boolean()),
})

type _Satisfies = SchemaSatisfies<ProxyConfig, InferConfig<typeof ProxyConfigSchema>>
