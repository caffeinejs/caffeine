/**
 * Base error of every OAuth 2.0 and OpenID Connect strategy: `message` is for the server's log, and only
 * `publicMessage` may go to the client.
 */
export class RemoteAuthenticationError extends Error {
  readonly code: string
  readonly statusCode: number
  readonly publicMessage: string

  constructor(message: string, code: string, statusCode: number, publicMessage: string) {
    super(message)
    this.code = code
    this.statusCode = statusCode
    this.publicMessage = publicMessage
  }
}

/** Thrown when an OAuth-family strategy is misconfigured. */
export class ErrOAuthConfiguration extends RemoteAuthenticationError {
  constructor(message: string) {
    super(message, 'ERR_OAUTH_CONFIGURATION', 500, 'Authentication is not configured correctly')
    this.name = 'ErrOAuthConfiguration'
  }
}

/** Thrown when an authorization callback cannot be completed, with the same `publicMessage` whatever failed. */
export class ErrOAuthCallback extends RemoteAuthenticationError {
  constructor(message: string) {
    super(message, 'ERR_OAUTH_CALLBACK', 400, 'Authentication failed')
    this.name = 'ErrOAuthCallback'
  }
}

export function isRemoteAuthenticationError(e: unknown): e is RemoteAuthenticationError {
  return e instanceof RemoteAuthenticationError
}
