import { MultipartRequestBodyConverter } from '../request_body_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Sends the body as `multipart/form-data`: the `Part()` arguments, or the `Body()` argument converted by
 * {@link MultipartRequestBodyConverter}. On a class, it applies to every operation.
 */
export function Multipart() {
  return classOrMember('Multipart', spec => {
    spec.multipart()
    spec.requestBodyConverter(MultipartRequestBodyConverter)
  })
}
