import { RawResponseConverter } from '../response_converter.js'
import { NoopResponseHandler } from '../response_handler.js'
import { configureMember } from './decorator_util.js'

/**
 * Makes an operation return the response instead of its converted value, whatever the status. Read or cancel its body,
 * or the connection stays busy.
 */
export function RawResponse() {
  return function (_value: unknown, context: ClassMethodDecoratorContext | ClassFieldDecoratorContext): void {
    configureMember('RawResponse', context, spec => {
      spec.responseConverter(RawResponseConverter)
      spec.responseHandler(NoopResponseHandler)
    })
  }
}
