export { AuthenticationState, SchemeAuthentication } from './authentication_state.js'
export {
  BasicAuthenticationHandler,
  type BasicAuthenticationOptions,
  BasicAuthenticationOptionsBuilder,
} from './basic/index.js'
export { Authentication } from './auth.js'
export { AuthenticationBuilder } from './builder.js'
export type {
  AuthConfig,
  AuthCredentialsConfig,
  AuthSchemeConfig,
  BasicSchemeConfig,
  CookieSchemeConfig,
  JWTSchemeConfig,
  OAuthSchemeConfig,
  OIDCSchemeConfig,
  OpaqueSchemeConfig,
  RefreshTokenConfig,
} from './config.js'
export {
  CookieAuthenticationHandler,
  type CookieAuthenticationOptions,
  CookieAuthenticationOptionsBuilder,
  type CookieSession,
  type CookieSessionIdentity,
  type CookieSessionStore,
  type PrincipalValidator,
  REMEMBERED_CLAIM,
  RememberMeTokenStore,
  type StoredCookieSession,
} from './cookie/index.js'
export {
  buildCredentialPrincipal,
  CredentialsService,
  type CredentialsServiceOptions,
  type CredentialUser,
  hasCurrentStamp,
  PasswordHasher,
  type ScryptParams,
  ScryptPasswordHasher,
  UserProvider,
} from './credentials/index.js'
export type { AuthSchemeDescriptor, AuthSchemeFlows } from './descriptor.js'
export {
  ErrAuthConfiguration,
  ErrAuthenticationCookies,
  ErrAuthenticationGateRequired,
  ErrAuthenticationRequired,
  ErrAuthSchemeNotFound,
  ErrAuthSessionStoreUnavailable,
} from './errors.js'
export { type AuthenticationHandler, BaseAuthenticationHandler, type SignInAuthenticationHandler } from './handler.js'
export { isSafeReturnPath } from './internal/remote/config.js'
export type { RemoteChallengeMode } from './internal/remote/remote.js'
export {
  JWTAuthenticationHandler,
  type JWTAuthenticationOptions,
  JWTAuthenticationOptionsBuilder,
  jwtServiceKey,
} from './jwt/index.js'
export {
  type JWTKeyContext,
  type JWTKeyResolver,
  JWTService,
  JWTServiceBuilder,
  type JWTServiceOptions,
  type JWTServiceVerifyOptions,
  type JWTSignOptions,
} from './jwt/index.js'
export { kAuthSchemeDescriptors } from './keys.js'
export {
  GithubAuthenticationOptionsBuilder,
  OAuth2AuthenticationHandler,
  type OAuth2AuthenticationOptions,
  OAuth2AuthenticationOptionsBuilder,
} from './oauth/index.js'
export {
  googleOIDCPreset,
  OIDCAuthenticationHandler,
  type OIDCAuthenticationOptions,
  OIDCAuthenticationOptionsBuilder,
} from './oidc/index.js'
export {
  OpaqueTokenAuthenticationHandler,
  type OpaqueTokenAuthenticationOptions,
  OpaqueTokenAuthenticationOptionsBuilder,
  OpaqueTokenStore,
} from './opaque/index.js'
export {
  ErrRefreshTokenRejected,
  type RefreshPrincipalResolver,
  type RefreshTokenOptions,
  RefreshTokenOptionsBuilder,
  type RefreshTokenPair,
  RefreshTokenService,
  RefreshTokenStore,
} from './refresh/index.js'
export { AuthenticationSchemeProvider } from './scheme_provider.js'
export type { SeriesTokenRecord, SeriesTokenRotation, SeriesTokenStore } from './internal/series_token.js'
export { AuthenticationService } from './service.js'
export {
  AuthenticateResult,
  type AuthenticationProperties,
  AuthenticationTicket,
  type RemoteAuthenticationTokens,
} from './ticket.js'
