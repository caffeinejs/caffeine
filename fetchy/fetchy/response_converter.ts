import { readText } from './internal/read_body.js'
import type { FetchyResponse } from './response.js'

/**
 * Turns a response into the operation's value.
 *
 * What `convert` throws rejects the call as `ErrFetchyConversion`, with the error as `cause`, a body-read failure with
 * a connection-failed code, such as `ECONNREFUSED`, included. A body that fails while it is read with a transport code
 * naming a network, connection-lost, timeout or invalid-response failure, such as `ECONNRESET`, rejects with that
 * transport error instead, an `ErrFetchy` as it is, and an aborted call with its signal's reason. Given an error body
 * by `DefaultResponseHandler`, a converter that throws leaves `ErrFetchyHTTP.body` the body's text.
 */
export interface ResponseConverter<T = unknown> {
  convert(response: FetchyResponse): Promise<T>
}

/**
 * Default response converter: parses the body as JSON. An empty body, as on a 204, a `HEAD`
 * response or a 2xx with no content, converts to `undefined`.
 */
export const JSONResponseConverter: ResponseConverter = {
  async convert(response: FetchyResponse): Promise<unknown> {
    if (response.status === 204) {
      return undefined
    }

    const text = await readText(response)

    return text === '' ? undefined : JSON.parse(text)
  },
}

/**
 * Passes the transport's {@link FetchyResponse} through untouched.
 */
export const RawResponseConverter: ResponseConverter<FetchyResponse> = {
  convert(response: FetchyResponse): Promise<FetchyResponse> {
    return Promise.resolve(response)
  },
}

/**
 * Reads the body as plain text, treating an empty (204) response as `''`.
 */
export const TextResponseConverter: ResponseConverter<string> = {
  async convert(response: FetchyResponse): Promise<string> {
    if (response.status === 204) {
      return ''
    }

    return readText(response)
  },
}
