import type { RequestBodyConverter } from '../request_body_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Sets the converter that turns the `Body()` argument into the request body. On a class, it applies to the operations
 * that set none.
 */
export function UseRequestBodyConverter(converter: RequestBodyConverter) {
  return classOrMember('UseRequestBodyConverter', spec => spec.requestBodyConverter(converter))
}
