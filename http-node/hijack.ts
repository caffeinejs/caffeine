import { ErrCaffeineWebApplication, type IContext, type NodeContextPlatform } from '@caffeinejs/http'
import { configurationError, tryHijack, USE_NODE } from '@caffeinejs/http/platform'
import { errMessage } from '@caffeinejs/std/err'

/** Thrown when {@link hijack} is called for a request that already has an answer. */
export class ErrHijackTooLate extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage('Cannot hijack the response: the request already has an answer')
        .solutions(
          'Call hijack(ctx) once, before anything else answers the request',
          'Raise the timeout of the route when the timeout is what answered',
        )
        .reference('@caffeinejs/http-node', ErrHijackTooLate)
        .build(),
      'ERR_HIJACK_TOO_LATE',
    )
    this.name = 'ErrHijackTooLate'
  }
}

/**
 * Hands Node's request and response to code that answers by itself, and returns them. That code must end the response,
 * and set on it any header the application's hooks would have added, such as those of `cors()` or `helmet()`.
 *
 * @throws ErrHijackTooLate when the application has already answered the request.
 * @throws ErrConfiguration for a request with no Node response, such as one sent with `app.request()`.
 *
 * @example
 * ```ts
 * router.get('/events', ctx => {
 *   const { outgoing } = hijack(ctx)
 *   feed.subscribe(outgoing)
 * })
 * ```
 */
export function hijack(ctx: IContext<object, object, object, object, object, unknown>): NodeContextPlatform {
  const { platform } = ctx
  if (platform.name !== 'node') {
    throw configurationError(
      'Cannot hijack the response: the request has no Node response',
      USE_NODE,
      'In a test, send the request to the address app.run() gives, not with app.request()',
    )
  }

  if (!tryHijack(ctx)) {
    throw new ErrHijackTooLate()
  }
  return platform
}
