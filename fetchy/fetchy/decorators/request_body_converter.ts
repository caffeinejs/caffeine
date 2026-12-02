import type { RequestBodyConverter } from '../request_body_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Overrides the request body converter used for a method's `@Body()` value (or every method, at
 * class level). Without one, the body is converted with `JSONRequestBodyConverter`, with
 * `FormRequestBodyConverter` under `@FormURLEncoded()`, or with `MultipartRequestBodyConverter`
 * under `@Multipart()`.
 */
export function UseRequestBodyConverter(converter: RequestBodyConverter) {
  return classOrMember('UseRequestBodyConverter', spec => spec.requestBodyConverter(converter))
}
