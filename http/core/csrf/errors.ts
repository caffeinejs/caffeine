import { ErrCaffeineWebApplication } from '../error/common.js'
import { ErrHTTPForbidden } from '../error/http.js'
import type { OriginReason } from './origin.js'

/** Thrown when `csrf()` refuses a cross-origin request, with a 403. `reason` says what decided it. */
export class ErrCSRFCrossOrigin extends ErrHTTPForbidden {
  readonly reason: OriginReason

  constructor(reason: OriginReason) {
    super('Cannot accept the request: it is cross-origin', { code: 'ERR_CSRF_CROSS_ORIGIN' })
    this.name = 'ErrCSRFCrossOrigin'
    this.reason = reason
  }
}

/** Thrown when a trusted origin is not an origin, or an excluded path is `/` itself or starts with `~/`. */
export class ErrCSRFConfiguration extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_CSRF_CONFIGURATION')
    this.name = 'ErrCSRFConfiguration'
  }
}
