import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { ContentSecurityPolicyConfig } from '../core/helmet/csp.js'
import type { HelmetPluginConfig, StrictTransportSecurityConfig } from '../core/helmet/helmet.js'

const Token = <const T extends readonly string[]>(tokens: T) =>
  $t.Optional($t.Union([$t.UnionEnum(tokens), $t.Boolean()]))
const Switch = () => $t.Optional($t.Boolean())

const ReferrerToken = $t.UnionEnum([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
])

const ContentSecurityPolicy = $t.Object({
  useDefaults: $t.Optional($t.Boolean()),
  directives: $t.Optional($t.Record($t.String(), $t.Union([$t.Array($t.String()), $t.Null()]))),
  reportOnly: $t.Optional($t.Boolean()),
  nonceDirectives: $t.Optional(
    $t.Array(
      $t.UnionEnum([
        'script-src',
        'script-src-elem',
        'style-src',
        'style-src-elem',
        'scriptSrc',
        'scriptSrcElem',
        'styleSrc',
        'styleSrcElem',
      ]),
    ),
  ),
})

const StrictTransportSecurity = $t.Object({
  maxAge: $t.Optional($t.Duration()),
  includeSubDomains: $t.Optional($t.Boolean()),
  preload: $t.Optional($t.Boolean()),
})

/** The `helmet()` plugin's block. */
export const HelmetConfigSchema = $t.Object({
  global: $t.Optional($t.Boolean()),
  contentSecurityPolicy: $t.Optional($t.Union([ContentSecurityPolicy, $t.Boolean()])),
  crossOriginEmbedderPolicy: Token(['require-corp', 'credentialless', 'unsafe-none']),
  crossOriginOpenerPolicy: Token(['same-origin', 'same-origin-allow-popups', 'noopener-allow-popups', 'unsafe-none']),
  crossOriginResourcePolicy: Token(['same-origin', 'same-site', 'cross-origin']),
  originAgentCluster: Switch(),
  referrerPolicy: $t.Optional($t.Union([ReferrerToken, $t.Array(ReferrerToken), $t.Boolean()])),
  strictTransportSecurity: $t.Optional($t.Union([StrictTransportSecurity, $t.Boolean()])),
  xContentTypeOptions: Switch(),
  xDnsPrefetchControl: Token(['on', 'off']),
  xDownloadOptions: Switch(),
  xFrameOptions: Token(['deny', 'sameorigin']),
  xPermittedCrossDomainPolicies: Token(['none', 'master-only', 'by-content-type', 'all']),
  xXssProtection: Switch(),
  permissionsPolicy: $t.Optional($t.Union([$t.Record($t.String(), $t.Array($t.String())), $t.Literal(false)])),
  reportingEndpoints: $t.Optional($t.Union([$t.Record($t.String(), $t.String()), $t.Literal(false)])),
})

type Inferred = InferConfig<typeof HelmetConfigSchema>
type _Satisfies = SchemaSatisfies<HelmetPluginConfig, Inferred>

// `SchemaSatisfies` lets an optional member go missing: these fail the check when the schema leaves one out.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type _Members = Assert<Equal<keyof HelmetPluginConfig, keyof Inferred>>
type _CSPMembers = Assert<
  Equal<keyof ContentSecurityPolicyConfig, keyof Extract<NonNullable<Inferred['contentSecurityPolicy']>, object>>
>
type _HSTSMembers = Assert<
  Equal<keyof StrictTransportSecurityConfig, keyof Extract<NonNullable<Inferred['strictTransportSecurity']>, object>>
>
