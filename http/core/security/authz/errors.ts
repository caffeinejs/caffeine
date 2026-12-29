import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeineWebApplication } from '../../error/common.js'

/**
 * Thrown when a policy name does not resolve to a registered policy: at start-up for a name written on a route, and on
 * the call for one passed to `AuthorizationService`.
 */
export class ErrAuthzPolicyNotFound extends ErrCaffeineWebApplication {
  // See ErrAuthSchemeNotFound: the list is optional so this cannot throw while reporting another failure.
  constructor(policy: string, registered?: readonly string[]) {
    super(
      errMessage(
        `Cannot evaluate authorization policy "${policy}": no policy is registered under that name` +
          (registered === undefined
            ? ''
            : registered.length > 0
              ? ` (registered: ${registered.map(name => `"${name}"`).join(', ')})`
              : ' (no policies are registered)'),
      )
        .reference('@caffeinejs/http', ErrAuthzPolicyNotFound)
        .build(),
      'ERR_AUTHZ_POLICY_NOT_FOUND',
    )
    this.name = 'ErrAuthzPolicyNotFound'
  }
}

/** Thrown at start-up when a requirement names a `kind` no handler claims. */
export class ErrAuthzRequirementHandlerNotFound extends ErrCaffeineWebApplication {
  constructor(kind: string) {
    super(
      errMessage(`Cannot compile authorization policy: no handler is registered for requirement kind "${kind}"`)
        .reference('@caffeinejs/http', ErrAuthzRequirementHandlerNotFound)
        .build(),
      'ERR_AUTHZ_REQUIREMENT_HANDLER_NOT_FOUND',
    )
    this.name = 'ErrAuthzRequirementHandlerNotFound'
  }
}

/** Thrown when a policy is registered with no requirement in it, which would allow every caller. */
export class ErrAuthzPolicyEmpty extends ErrCaffeineWebApplication {
  constructor(policy: string) {
    super(
      errMessage(
        `Cannot register authorization policy "${policy}": it has no requirements, so it would allow every caller`,
      )
        .reference('@caffeinejs/http', ErrAuthzPolicyEmpty)
        .build(),
      'ERR_AUTHZ_POLICY_EMPTY',
    )
    this.name = 'ErrAuthzPolicyEmpty'
  }
}

/** Thrown at start-up when two requirement handlers claim the same `kind`. */
export class ErrAuthzRequirementHandlerDuplicate extends ErrCaffeineWebApplication {
  constructor(kind: string) {
    super(
      errMessage(
        `Cannot register authorization requirement handlers: two handlers claim the requirement kind "${kind}"`,
      )
        .reference('@caffeinejs/http', ErrAuthzRequirementHandlerDuplicate)
        .build(),
      'ERR_AUTHZ_REQUIREMENT_HANDLER_DUPLICATE',
    )
    this.name = 'ErrAuthzRequirementHandlerDuplicate'
  }
}

/** Thrown at start-up when a route is protected and authorization is not installed. */
export class ErrAuthorizationRequired extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage(
        'Cannot start application: routes are protected but authorization is not configured: call ' +
          '".install(Authorization(authz => ...))" or ".install(Authentication(auth => ...))" on the application',
      )
        .reference('@caffeinejs/http', ErrAuthorizationRequired)
        .build(),
      'ERR_AUTHORIZATION_REQUIRED',
    )
    this.name = 'ErrAuthorizationRequired'
  }
}
