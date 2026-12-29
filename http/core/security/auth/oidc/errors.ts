import { RemoteAuthenticationError } from '../internal/remote/errors.js'

/** Thrown when the OIDC strategy is misconfigured. */
export class ErrOIDCConfiguration extends RemoteAuthenticationError {
  constructor(message: string) {
    super(message, 'ERR_OIDC_CONFIGURATION', 500, 'Authentication is not configured correctly')
    this.name = 'ErrOIDCConfiguration'
  }
}

/** Thrown when the provider's discovery document cannot be fetched or is refused. */
export class ErrOIDCDiscovery extends RemoteAuthenticationError {
  /** Whether the provider gave no readable document, as opposed to one that was refused. */
  readonly unreachable: boolean

  constructor(message: string, options?: { unreachable?: boolean }) {
    super(message, 'ERR_OIDC_DISCOVERY', 502, 'Authentication provider is unavailable')
    this.name = 'ErrOIDCDiscovery'
    this.unreachable = options?.unreachable ?? false
  }
}

/** Thrown when a sign-in callback cannot be completed. */
export class ErrOIDCCallback extends RemoteAuthenticationError {
  constructor(message: string) {
    // One client message for every cause, so that nobody probing the callback can tell which check failed.
    super(message, 'ERR_OIDC_CALLBACK', 400, 'Authentication failed')
    this.name = 'ErrOIDCCallback'
  }
}
