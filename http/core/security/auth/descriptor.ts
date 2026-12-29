/**
 * How a registered authentication scheme expects its credential, for packages that document an application or generate
 * its clients.
 */
export interface AuthSchemeDescriptor {
  /**
   * How the credential travels on a request, however it was obtained. A provider sign-in that ends in a session cookie
   * is `apiKey`, with {@link flows} or {@link openIdConnectURL} set beside it.
   */
  kind: 'http' | 'apiKey' | 'openIdConnect' | 'oauth2'
  /** For `http`: the `Authorization` scheme keyword, lowercased — `bearer`, `basic`. */
  scheme?: string
  /** For `http` bearer tokens: the token format, when it is known to be one — `JWT`. */
  bearerFormat?: string
  /** For `apiKey`: where the credential is read from. */
  in?: 'header' | 'query' | 'cookie'
  /** For `apiKey`: the header, query parameter, or cookie name carrying the credential. */
  name?: string
  /** The OpenID Connect discovery document the credential is obtained through, when there is one. */
  openIdConnectURL?: string
  /** The OAuth 2.0 flow the credential is obtained through, when there is one. */
  flows?: AuthSchemeFlows
  /** Human-readable note about the scheme, when the registration implies something worth saying. */
  description?: string
}

/** The OAuth 2.0 flows a scheme supports. */
export interface AuthSchemeFlows {
  authorizationCode?: {
    authorizationURL: string
    tokenURL: string
    refreshURL?: string
    scopes?: readonly string[]
  }
}
