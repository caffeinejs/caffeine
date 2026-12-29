import { ErrFetchyHTTP } from './errors.js'
import { readBytes } from './internal/read_body.js'
import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'
import type { ResponseConverter } from './response_converter.js'

export interface ResponseHandler {
  handle(request: FetchyRequest, response: FetchyResponse): Promise<FetchyResponse>
}

/** The default response handler. It throws {@link ErrFetchyHTTP} for a response that is not ok. */
export class DefaultResponseHandler implements ResponseHandler {
  constructor(private readonly errorBodyConverter: ResponseConverter) {}

  async handle(request: FetchyRequest, response: FetchyResponse): Promise<FetchyResponse> {
    if (response.ok) {
      return response
    }

    throw new ErrFetchyHTTP(request, response, await errorBody(this.errorBodyConverter, response))
  }
}

// What the converter makes of an error body, its text when the converter cannot read it, or undefined for a body that
// is empty or cannot be read. The converter reads a copy of the bytes, so one that reads them as bytes keeps them.
async function errorBody(converter: ResponseConverter, response: FetchyResponse): Promise<unknown> {
  let bytes: Uint8Array

  try {
    bytes = await readBytes(response)
  } catch {
    return undefined
  }

  if (bytes.byteLength === 0) {
    return undefined
  }

  try {
    return await converter.convert(
      new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers }),
    )
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** Passes every response through, so that an error status does not throw {@link ErrFetchyHTTP}. */
export const NoopResponseHandler: ResponseHandler = {
  handle(_request: FetchyRequest, response: FetchyResponse): Promise<FetchyResponse> {
    return Promise.resolve(response)
  },
}
