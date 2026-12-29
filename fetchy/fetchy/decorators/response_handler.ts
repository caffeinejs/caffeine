import type { ResponseHandler } from '../response_handler.js'
import { classOrMember } from './decorator_util.js'

/**
 * Sets the handler that decides which responses fail the call, in place of `DefaultResponseHandler`. On a class, it
 * applies to the operations that set none.
 */
export function UseResponseHandler(handler: ResponseHandler) {
  return classOrMember('UseResponseHandler', spec => spec.responseHandler(handler))
}
