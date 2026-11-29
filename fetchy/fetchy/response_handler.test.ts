import { describe, expect, it } from 'vitest'

import { ErrFetchyHTTP } from './errors.js'
import { FetchyRequest } from './request.js'
import { type ResponseConverter, TextResponseConverter } from './response_converter.js'
import { DefaultResponseHandler } from './response_handler.js'

describe('DefaultResponseHandler', () => {
  it('keeps the bytes of an error body for a converter that reads them', async () => {
    const converter: ResponseConverter = {
      convert: response => response.arrayBuffer().then(bytes => new Uint8Array(bytes)),
    }

    const error = await new DefaultResponseHandler(converter)
      .handle(
        new FetchyRequest('GET', 'http://x.test', '/x'),
        new Response(Uint8Array.of(0, 255, 128), { status: 500 }),
      )
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect((error as ErrFetchyHTTP).body).toEqual(Uint8Array.of(0, 255, 128))
  })

  it('leaves an empty error body undefined, whatever the converter', async () => {
    const error = await new DefaultResponseHandler(TextResponseConverter)
      .handle(new FetchyRequest('GET', 'http://x.test', '/x'), new Response('', { status: 500 }))
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect((error as ErrFetchyHTTP).body).toBe(undefined)
  })
})
