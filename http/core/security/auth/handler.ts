import type { IContext } from '../../../context.js'
import type { AuthenticateResult, AuthenticationProperties, AuthenticationTicket } from './ticket.js'

export interface AuthenticationHandler {
  authenticate(ctx: IContext): Promise<AuthenticateResult>

  /**
   * Answers a caller the route did not admit, advertising what this scheme accepts.
   *
   * @param previous - What this scheme decided earlier in the same request, or `undefined` when it has not run.
   */
  challenge(ctx: IContext, properties?: AuthenticationProperties, previous?: AuthenticateResult): Promise<void>
  forbid(ctx: IContext, properties?: AuthenticationProperties): Promise<void>
  persist(ctx: IContext, ticket: AuthenticationTicket): Promise<void>

  /** Ends the session this scheme keeps here. Nothing leaves this application, and the request is not answered. */
  revoke(ctx: IContext, properties?: AuthenticationProperties): Promise<void>

  /**
   * Signs the user out everywhere the scheme reaches: the session here, and the one at an identity provider when there
   * is one. It may answer the request, so call it last.
   */
  signOut(ctx: IContext, properties?: AuthenticationProperties): Promise<void>
}

/**
 * A scheme that keeps a session, so that an OAuth strategy can sign users in to it. `authenticate` must return the
 * `issuingScheme`, `loginSubject` and `tokens` it persisted, and the tokens must stay where the client cannot read
 * them.
 */
export interface SignInAuthenticationHandler extends AuthenticationHandler {
  readonly signsIn: true
}

/** Whether `handler` keeps a session it can be signed in to. */
export function isSignInHandler(handler: unknown): handler is SignInAuthenticationHandler {
  return (handler as { signsIn?: unknown } | null | undefined)?.signsIn === true
}

export abstract class BaseAuthenticationHandler<TOptions> implements AuthenticationHandler {
  readonly #options: TOptions

  constructor(options: TOptions) {
    this.#options = options
  }

  get options(): TOptions {
    return this.#options
  }

  abstract authenticate(ctx: IContext): Promise<AuthenticateResult>

  async challenge(
    ctx: IContext,
    _properties?: AuthenticationProperties,
    _previous?: AuthenticateResult,
  ): Promise<void> {
    ctx.status(401)
  }

  async forbid(ctx: IContext, _properties?: AuthenticationProperties): Promise<void> {
    ctx.status(403)
  }

  persist(_ctx: IContext, _ticket: AuthenticationTicket): Promise<void> {
    return Promise.resolve()
  }

  revoke(_ctx: IContext, _properties?: AuthenticationProperties): Promise<void> {
    return Promise.resolve()
  }

  signOut(ctx: IContext, properties?: AuthenticationProperties): Promise<void> {
    return this.revoke(ctx, properties)
  }
}
