import type { ResponseConverter as ResponseConverterInstance } from '../response_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Sets the converter that turns a response into the operation's value, in place of the client's. On a class, it applies
 * to the operations that set none.
 */
export function UseResponseConverter(converter: ResponseConverterInstance) {
  return classOrMember('UseResponseConverter', spec => spec.responseConverter(converter))
}
