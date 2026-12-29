import type { IContext } from '../../../../context.js'
import { callInside, tryInside } from '../../../lifecycle/lifecycle.js'
import { parseAuthorizationHeader } from '../authorization_header.js'
import { BaseAuthenticationHandler } from '../handler.js'
import { challenge } from '../internal/challenge.js'
import { AuthenticateResult, AuthenticationTicket } from '../ticket.js'
import type { BasicAuthenticationOptions } from './basic_options.js'

export class BasicAuthenticationHandler extends BaseAuthenticationHandler<BasicAuthenticationOptions> {
  readonly #name: string

  constructor(name: string, options: BasicAuthenticationOptions) {
    super(options)
    this.#name = name
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    const encoded = parseAuthorizationHeader(ctx.req.header('authorization'), 'Basic')
    if (encoded === undefined) {
      return AuthenticateResult.none()
    }

    // Decoding never throws: what is not base64 comes out as text with no colon in it, or as credentials nobody has.
    const decoded = Buffer.from(encoded, 'base64').toString('utf-8')

    const sep = decoded.indexOf(':')
    if (sep === -1) {
      return AuthenticateResult.fail(new Error('Malformed Basic credentials: missing colon separator'))
    }

    const username = decoded.slice(0, sep)
    const password = decoded.slice(sep + 1)

    const validated = await tryInside(ctx, () => this.options.validate(ctx, username, password))
    if ('value' in validated && validated.value) {
      return AuthenticateResult.success(new AuthenticationTicket(validated.value, this.#name))
    }

    const failure = 'failure' in validated ? validated.failure : new Error('Invalid credentials')
    await callInside(ctx, () => this.options.onFail?.(ctx, failure))

    return AuthenticateResult.fail(failure)
  }

  override async challenge(ctx: IContext): Promise<void> {
    if (this.options.onChallenge) {
      return callInside(ctx, () => this.options.onChallenge!(ctx))
    }

    // RFC 7617 §2 requires the realm, so an unset one is sent empty. §2.1: credentials are decoded as UTF-8 above,
    // and a client only knows to encode them so when the challenge says it.
    ctx
      .status(401)
      .header('WWW-Authenticate', challenge('Basic', { realm: this.options.realm ?? '', charset: 'UTF-8' }), {
        append: true,
      })
  }

  override async forbid(ctx: IContext): Promise<void> {
    if (this.options.onForbid) {
      return callInside(ctx, () => this.options.onForbid!(ctx))
    }

    ctx.status(403)
  }
}
