import { IContext } from '../../../context.js'
import { ErrHTTPForbidden } from '../../error/http.js'
import type { Principal } from '../identity.js'
import { ErrAuthzPolicyNotFound } from './errors.js'
import { AuthzResult, PolicyEvaluator } from './policy.js'

export class AuthorizationService {
  readonly #evaluators: Map<string, PolicyEvaluator>

  constructor(evaluators: Map<string, PolicyEvaluator>) {
    this.#evaluators = evaluators
  }

  /**
   * Evaluates a named policy against a principal and an optional resource, and returns the result. Use
   * {@link authorize} to throw when the policy denies.
   */
  async check(ctx: IContext, user: Principal, policyName: string, resource?: unknown): Promise<AuthzResult> {
    const evaluator = this.#evaluators.get(policyName)
    if (!evaluator) {
      throw new ErrAuthzPolicyNotFound(policyName, [...this.#evaluators.keys()])
    }

    return evaluator(ctx, user, resource)
  }

  /**
   * Authorizes the request's current user against a named policy, such as an ownership check on a resource the handler
   * loaded.
   *
   * @throws ErrHTTPForbidden when the policy denies. The client is not told which policy or why: both are on the
   *   error's `cause`.
   */
  async authorize(ctx: IContext, policyName: string, resource?: unknown): Promise<void> {
    const result = await this.check(ctx, ctx.user, policyName, resource)
    if (!result.ok) {
      const reason = typeof result.reason === 'string' ? result.reason : result.reason?.message
      const detail = reason ? `: ${reason}` : ''

      throw new ErrHTTPForbidden('Forbidden', {
        cause: new Error(`Authorization denied by policy "${policyName}"${detail}`),
      })
    }
  }

  async allows(ctx: IContext, policyName: string, resource?: unknown): Promise<boolean> {
    return (await this.check(ctx, ctx.user, policyName, resource)).ok
  }

  async denies(ctx: IContext, policyName: string, resource?: unknown): Promise<boolean> {
    return !(await this.allows(ctx, policyName, resource))
  }
}
