import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

import type { FetchyRequest, FetchyResponse, Transport } from '@caffeinejs/fetchy'
import { isFormDataLike } from '@caffeinejs/fetchy/internals'
import type { Dispatcher } from 'undici'

import { encodeFormData } from './form_data_body.js'
import { UndiciResponse } from './undici_response.js'

// A body that can be read once, a web stream or an iterator, as a Node stream. undici's redirect handling follows a 307
// or a 308 with a copy of the body, and cannot tell the first send read the original: the copy went out empty. A Node
// stream it watches being read, and hands the 3xx back instead.
function asNodeStream(body: object): Readable | undefined {
  if (body instanceof ReadableStream) {
    return Readable.fromWeb(body as WebReadableStream)
  }

  if (typeof (body as { pipe?: unknown }).pipe === 'function' || ArrayBuffer.isView(body)) {
    return undefined
  }

  return Symbol.asyncIterator in body || Symbol.iterator in body
    ? Readable.from(body as AsyncIterable<unknown> | Iterable<unknown>)
    : undefined
}

/**
 * Sends requests through an undici `Dispatcher` that the application creates and closes. Redirects are followed only as
 * far as that dispatcher follows them.
 */
export class UndiciTransport implements Transport {
  constructor(private readonly dispatcher: Dispatcher) {}

  async send(request: FetchyRequest): Promise<FetchyResponse> {
    const requestBody = request.body
    let headers = request.headers.record
    let body = requestBody as Dispatcher.RequestOptions['body']

    // undici sends a string, a Blob, an ArrayBuffer and any (async) iterable as it is. A URLSearchParams it would write
    // entry by entry, so it goes as the string fetch would have sent. A FormData it would hand to an encoder that reads
    // every part into memory first and waits forever on a FormData of any class but its own, so it is encoded here, and
    // goes under the boundary its encoding names, whatever content-type the request carries.
    if (typeof requestBody === 'object' && requestBody !== null) {
      if (requestBody instanceof URLSearchParams) {
        body = requestBody.toString()
      } else if (isFormDataLike(requestBody)) {
        const form = encodeFormData(requestBody, request.signal)

        headers = { ...headers, 'content-type': form.contentType, 'content-length': String(form.length) }
        body = form.body as unknown as Dispatcher.RequestOptions['body']
      } else {
        body = asNodeStream(requestBody) ?? body
      }
    }

    // An Agent sends a request to the origin it names; a Pool to its own, whatever it names.
    const data = await this.dispatcher.request({
      origin: request.origin,
      path: request.path,
      method: request.method as Dispatcher.HttpMethod,
      headers,
      body,
      signal: request.signal,
    })

    return new UndiciResponse(data)
  }
}
