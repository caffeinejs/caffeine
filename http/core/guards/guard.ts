import type { BaseGuard, GuardDenial, GuardOutcome } from '@caffeinejs/application/framework'
import { Ctor } from '@caffeinejs/di'

import type { IContext } from '../../context.js'
import { ErrHTTPForbidden, ErrHTTPUnauthorized } from '../error/http.js'

export class GuardResult implements GuardOutcome {
  constructor(
    readonly ok: boolean,
    readonly reason: string,
    readonly unauthenticated?: boolean,
  ) {}

  static ok(): GuardResult {
    return new GuardResult(true, '')
  }

  static deny(reason: string): GuardResult {
    return new GuardResult(false, reason)
  }

  /** Denies with 401 rather than 403: the caller is not known, rather than known and not allowed. */
  static unauthenticated(reason: string): GuardResult {
    return new GuardResult(false, reason, true)
  }
}

export type GuardReturn = boolean | GuardResult | Promise<boolean | GuardResult>

export interface GuardTarget {
  /** The class that declared the route, when a class did. A route declared without one leaves it undefined. */
  readonly clazz?: Ctor<unknown>
  readonly handler: string | symbol
}

export interface GuardInput {
  /** Always `'http'`. A guard that also implements another transport's guard interface narrows on it. */
  readonly kind: 'http'
  context: IContext
  target: GuardTarget
}

/**
 * A request predicate resolved from the container, run once the request body is read and before the request is validated.
 *
 * `context.req.body()` is the parsed body as the `onBeforeValidation` hooks of the server and its plugins left it, which
 * no schema has checked: the bytes on a route that reads it as `'buffer'`, and `undefined` for a form `multipart()` reads.
 * On a `'stream'` route it is the stream itself, unread: a guard that reads it leaves the handler none.
 *
 * A guard does not spare the server the body. Except for a stream and such a form, the body of a request it refuses has
 * been read, up to the route's `bodyLimit`, and one that cannot be read or parsed is answered before any guard runs. A
 * check that must refuse a caller before that is a plugin's
 * `onRequest` hook, as `authentication()` is.
 *
 * Return `true` (or `{ ok: true }`) to continue. Return `false` or `{ ok: false, reason }` to deny with 403,
 * and {@link GuardResult.unauthenticated} to deny with 401. Throw any other `ErrHTTP` for a different status —
 * those go through `@Catch`.
 */
export interface Guard extends BaseGuard<GuardInput> {
  guard(input: GuardInput): GuardReturn
}

const RESOURCE_FORBIDDEN = 'Resource forbidden'

export const httpGuardDenial: GuardDenial = (outcome, reason) =>
  outcome === 'unauthenticated'
    ? new ErrHTTPUnauthorized(reason || undefined)
    : new ErrHTTPForbidden(reason || RESOURCE_FORBIDDEN)
