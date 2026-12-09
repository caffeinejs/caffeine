import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { OAuthSchemeConfig } from '../core/security/auth/config.js'

const challengeMode = (): ReturnType<typeof $t.UnionEnum> => $t.UnionEnum(['auto', 'redirect', 'status'])

/** An OAuth 2.0 scheme's block, GitHub's included. */
export const OAuthSchemeConfigSchema = $t.Object({
  clientId: $t.Optional($t.String()),
  clientSecret: $t.Optional($t.String()),
  sessionSecret: $t.Optional($t.Union([$t.String(), $t.Array($t.String())])),
  authorizationEndpoint: $t.Optional($t.String()),
  tokenEndpoint: $t.Optional($t.String()),
  userInfoEndpoint: $t.Optional($t.String()),
  callbackUrl: $t.Optional($t.String()),
  defaultRedirectPath: $t.Optional($t.String()),
  scopes: $t.Optional($t.Array($t.String())),
  stateCookieName: $t.Optional($t.String()),
  secureCookie: $t.Optional($t.Boolean()),
  cookieDomain: $t.Optional($t.String()),
  cookiePartitioned: $t.Optional($t.Boolean()),
  cookiePriority: $t.Optional($t.UnionEnum(['low', 'medium', 'high'])),
  roleClaimType: $t.Optional($t.String()),
  signInScheme: $t.Optional($t.String()),
  saveTokens: $t.Optional($t.Boolean()),
  localUsers: $t.Optional($t.Boolean()),
  httpTimeout: $t.Optional($t.Duration()),
  showPii: $t.Optional($t.Boolean()),
  challengeMode: $t.Optional(challengeMode()),
  loginPath: $t.Optional($t.String()),
  usePkce: $t.Optional($t.Boolean()),
  subjectClaim: $t.Optional($t.String()),
  tokenEndpointAuthMethod: $t.Optional($t.UnionEnum(['client_secret_basic', 'client_secret_post'])),
  tokenRequestHeaders: $t.Optional($t.Record($t.String(), $t.String())),
  userInfoHeaders: $t.Optional($t.Record($t.String(), $t.String())),
  mapClaims: $t.Optional($t.Record($t.String(), $t.String())),
})

type _Satisfies = SchemaSatisfies<OAuthSchemeConfig, InferConfig<typeof OAuthSchemeConfigSchema>>
