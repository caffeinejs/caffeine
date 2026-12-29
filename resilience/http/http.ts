import { Catch, ErrHTTP, type ErrorHandler, type IContext, newProblem, type Problem } from '@caffeinejs/http'
import { Second } from '@caffeinejs/std/duration'

import { ErrCallRefused, failureOf } from '../errors.js'
import { ErrTimeLimitExceeded } from '../timelimiter/timelimiter.js'

/**
 * Answers a refusal with 503, with `Retry-After` when the wait is known, and a time limit with 504. Enrol it with
 * `.errorHandling(e => e.globalHandlers(ResilienceErrorHandler))`.
 */
@Catch([ErrCallRefused, ErrTimeLimitExceeded])
export class ResilienceErrorHandler implements ErrorHandler<ErrCallRefused | ErrTimeLimitExceeded> {
  handle(ctx: IContext, error: ErrCallRefused | ErrTimeLimitExceeded): Problem {
    const { kind, code, retryAfter } = failureOf(error)!
    if (kind === 'timeout') {
      ctx.status(504)
      return newProblem({ status: 504, code })
    }

    ctx.status(503)
    if (retryAfter !== undefined) {
      ctx.header('retry-after', String(Math.max(1, Math.ceil(retryAfter / Second))))
    }
    return newProblem({ status: 503, code })
  }
}

/**
 * Whether an error is a 4xx answer to the client rather than a failing dependency. A 408 or a 429 counts as one only on
 * an {@link ErrHTTP}: a dependency that answers one is failing for now.
 */
export function isClientError(error: unknown): boolean {
  if (error instanceof ErrHTTP) {
    return isClientStatus(error.statusCode)
  }
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown }
  const code = typeof status === 'number' ? status : statusCode
  return typeof code === 'number' && isClientStatus(code) && code !== 408 && code !== 429
}

function isClientStatus(status: number): boolean {
  return status >= 400 && status < 500
}
