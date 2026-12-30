import type { ContentSecurityPolicyConfig } from '@caffeinejs/http'
import { expectTypeOf } from 'vitest'

import { viteCSP, type ViteCSPOptions } from './index.js'

// @ts-expect-error: forgotten, it would say nothing of whether Vite is allowed in production.
viteCSP(true, {})

// What `contentSecurityPolicy()` takes, and what another helper of the same shape does.
expectTypeOf(viteCSP(true, { dev: true } satisfies ViteCSPOptions)).toEqualTypeOf<
  ContentSecurityPolicyConfig | boolean
>()
