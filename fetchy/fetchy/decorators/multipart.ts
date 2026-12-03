import { MultipartRequestBodyConverter } from '../request_body_converter.js'
import { classOrMember } from './decorator_util.js'

/**
 * Sends a method's (or every method's, at class level) request body as `multipart/form-data`: a
 * `FormData` built from `Part()` parameters, or converted from a `@Body()` value with
 * {@link MultipartRequestBodyConverter}. A `@UseRequestBodyConverter()` listed above it on the same
 * target replaces that converter.
 *
 * The transport writes the part boundary into `content-type` and the encoded size into
 * `content-length`, so a content-type or content-length declared on the class or the method is not
 * sent with a `FormData` body. A `Header('content-type')` or `Header('content-length')` parameter
 * is refused when the client is built, on an operation with `Part()` parameters or a `@Body()` that
 * {@link MultipartRequestBodyConverter} converts.
 *
 * On Node, `FetchTransport` and the transport of `@caffeinejs/fetchy-undici` read each file as the
 * connection takes it. `FetchTransport` leaves to `fetch` a body whose `FormData` yields an instance of
 * a custom subclass of `Blob` or `File`, or a `Blob` or `File` that overrides `size` or `stream()`.
 */
export function Multipart() {
  return classOrMember('Multipart', spec => {
    spec.multipart()
    spec.requestBodyConverter(MultipartRequestBodyConverter)
  })
}
