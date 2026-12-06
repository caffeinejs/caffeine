import type { ResponseHandler } from '../response_handler.js'
import { classOrMember } from './decorator_util.js'

/**
 * Overrides the response handler used for a method (or every method, at class level) — the
 * default is `DefaultResponseHandler`, which throws `ErrFetchyHTTP` on a non-ok response.
 */
export function UseResponseHandler(handler: ResponseHandler) {
  return classOrMember('UseResponseHandler', spec => spec.responseHandler(handler))
}
