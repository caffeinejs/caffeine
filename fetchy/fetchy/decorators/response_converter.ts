import type { ResponseConverter as ResponseConverterInstance } from '../response_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Overrides the response converter used for a method (or every method, at class level), taking
 * precedence over the client-wide default set via `FetchyBuilder.responseConverter()`.
 */
export function UseResponseConverter(converter: ResponseConverterInstance) {
  return classOrMember('UseResponseConverter', spec => spec.responseConverter(converter))
}
