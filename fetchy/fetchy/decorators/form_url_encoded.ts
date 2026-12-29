import { MediaTypes } from '../media_types.js'
import { FormRequestBodyConverter } from '../request_body_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Sends the body as `application/x-www-form-urlencoded`: the `Field()` arguments, or the `Body()` argument converted by
 * {@link FormRequestBodyConverter}. On a class, it applies to every operation.
 */
export function FormURLEncoded() {
  return classOrMember('FormURLEncoded', spec => {
    spec.formURLEncoded()
    spec.requestBodyConverter(FormRequestBodyConverter)
    spec.header('content-type', MediaTypes.FORM_URL_ENCODED)
  })
}
