import { kFeatureConfigure, kFeatureName, type Feature, type FeatureConfigureKit } from '@caffeinejs/application'
import type { Container } from '@caffeinejs/di'
import { $i, Scopes } from '@caffeinejs/di'

import type { IRouteGroup } from '../../routing/route.js'
import { ErrAuthorizationRequired, ErrAuthzPolicyEmpty, ErrAuthzRequirementHandlerDuplicate } from './errors.js'
import { AuthenticatedUserHandler, AssertionHandler, ClaimHandler, ResourceHandler, RoleHandler } from './handlers.js'
import { kAuthzEvaluators, kAuthzHandlers, kAuthzOpts } from './keys.js'
import { AuthzPolicy, AuthzRequirement, AuthzRequirementHandler, newPolicyEvaluator } from './policy.js'
import { PolicyBuilder } from './policy_builder.js'
import { AuthorizationService } from './service.js'

export interface AuthorizationOptions {
  /** What a bare `@Authorize` means. */
  authorizeDecoratorDefaultPolicy: AuthzPolicy
  /** Applied to routes that declare no authorization. Unset by default, so such routes are open. */
  fallbackPolicy?: AuthzPolicy
}

export class AuthorizationBuilder implements Feature {
  readonly [kFeatureName] = 'authz'

  readonly #policies: Map<string, AuthzPolicy> = new Map()

  #authzDecoratorPolicy: AuthzPolicy = new PolicyBuilder().requireAuthenticated().build()

  #fallbackPolicy: AuthzPolicy | undefined

  /** @throws ErrAuthzPolicyEmpty when the policy has no requirement, which would allow every caller. */
  addPolicy(policy: AuthzPolicy): this
  addPolicy(name: string, configure: (builder: PolicyBuilder) => void): this
  addPolicy(nameOrPolicy: string | AuthzPolicy, configure?: (builder: PolicyBuilder) => void): this {
    if (typeof nameOrPolicy === 'string') {
      const builder = new PolicyBuilder()
      configure?.(builder)

      this.#policies.set(nameOrPolicy, requirements(builder.build(nameOrPolicy), nameOrPolicy))

      return this
    }

    this.#policies.set(nameOrPolicy.name, requirements(nameOrPolicy, nameOrPolicy.name))

    return this
  }

  /**
   * What a bare `@Authorize` means. Requires an authenticated user unless set.
   *
   * @throws ErrAuthzPolicyEmpty when the policy has no requirement, which would allow every caller.
   */
  authorizeDecoratorDefaultPolicy(policy: AuthzPolicy): this
  authorizeDecoratorDefaultPolicy(configure: (builder: PolicyBuilder) => void): this
  authorizeDecoratorDefaultPolicy(policyOrConfigure: AuthzPolicy | ((builder: PolicyBuilder) => void)): this {
    this.#authzDecoratorPolicy = requirements(built(policyOrConfigure), 'authorizeDecoratorDefaultPolicy')

    return this
  }

  /**
   * Protects every route that declares no authorization of its own, one a plugin mounted included. Open a route with
   * `@AllowAnonymous()`.
   *
   * @throws ErrAuthzPolicyEmpty when the policy has no requirement, which would allow every caller.
   */
  fallbackPolicy(policy: AuthzPolicy): this
  fallbackPolicy(configure: (builder: PolicyBuilder) => void): this
  fallbackPolicy(policyOrConfigure: AuthzPolicy | ((builder: PolicyBuilder) => void)): this {
    this.#fallbackPolicy = requirements(built(policyOrConfigure), 'fallbackPolicy')

    return this
  }

  /** Requires an authenticated user on every route that declares no authorization of its own. */
  requireAuthenticatedByDefault(): this {
    return this.fallbackPolicy(p => p.requireAuthenticated())
  }

  [kFeatureConfigure](kit: FeatureConfigureKit): void {
    kit.container.bind(AuthenticatedUserHandler, t =>
      t.toSelf().lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler).internal(),
    )
    kit.container.bind(RoleHandler, t =>
      t.toSelf().lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler).internal(),
    )
    kit.container.bind(ClaimHandler, t =>
      t.toSelf().lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler).internal(),
    )
    kit.container.bind(AssertionHandler, t =>
      t.toSelf().lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler).internal(),
    )
    kit.container.bind(ResourceHandler, t =>
      t.toSelf().lifetime(Scopes.SINGLETON).extends(AuthzRequirementHandler).internal(),
    )

    // Public (not internal): features inject AuthorizationService for imperative resource checks.
    kit.container.bind(AuthorizationService, t => t.toSelf([kAuthzEvaluators]).lifetime(Scopes.SINGLETON))

    kit.container.bind(kAuthzOpts, t =>
      t
        .toValue({
          authorizeDecoratorDefaultPolicy: this.#authzDecoratorPolicy,
          fallbackPolicy: this.#fallbackPolicy,
        })
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )

    kit.container.bind(kAuthzHandlers, t =>
      t
        .toFunction(
          registered => {
            const handlers = new Map<string, AuthzRequirementHandler<AuthzRequirement>>()

            for (const handler of registered) {
              if (handlers.has(handler.kind)) {
                throw new ErrAuthzRequirementHandlerDuplicate(handler.kind)
              }

              handlers.set(handler.kind, handler)
            }

            return handlers
          },
          [$i.allOf(AuthzRequirementHandler)],
        )
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )

    kit.container.bind(kAuthzEvaluators, t =>
      t
        .toFunction(
          handlers =>
            new Map(this.#policies.entries().map(([name, policy]) => [name, newPolicyEvaluator(policy, handlers)])),
          [kAuthzHandlers],
        )
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )
  }
}

/**
 * The authorization feature: policies, requirement handlers, the fallback policy and the `AuthorizationService`. An
 * application that installs `Authentication(...)` alone gets it with its defaults.
 *
 * @example
 * ```ts
 * .install(Authorization(z => z.requireAuthenticatedByDefault()))
 * ```
 */
export function Authorization(configure?: (authz: AuthorizationBuilder) => void): Feature {
  const builder = new AuthorizationBuilder()
  configure?.(builder)
  return builder
}

function built(policyOrConfigure: AuthzPolicy | ((builder: PolicyBuilder) => void)): AuthzPolicy {
  if (typeof policyOrConfigure !== 'function') {
    return policyOrConfigure
  }

  const builder = new PolicyBuilder()
  policyOrConfigure(builder)

  return builder.build()
}

/** The policy itself, once it is known to hold at least one requirement. */
function requirements(policy: AuthzPolicy, name: string): AuthzPolicy {
  if (policy.requirements.length === 0) {
    throw new ErrAuthzPolicyEmpty(name)
  }

  return policy
}

/**
 * Refuses an application that protects a route without authorization installed.
 *
 * @throws ErrAuthorizationRequired when a route declares protection and authorization was never installed.
 */
export function assertAuthorizationConfigured(container: Container, routeGroups: readonly IRouteGroup<any>[]): void {
  if (container.getOptional(kAuthzOpts) !== undefined) {
    return
  }

  if (routeGroups.some(group => group.routes.some(route => route.authorization.hasProtection))) {
    throw new ErrAuthorizationRequired()
  }
}
