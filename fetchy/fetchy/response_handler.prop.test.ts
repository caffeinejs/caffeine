import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { ErrFetchyHTTP } from './errors.js'
import { FetchyRequest } from './request.js'
import { JSONResponseConverter } from './response_converter.js'
import { DefaultResponseHandler } from './response_handler.js'

function parsedOrUndefined(text: string): { json: unknown } | undefined {
  try {
    return { json: JSON.parse(text) }
  } catch {
    return undefined
  }
}

describe('DefaultResponseHandler (property)', () => {
  // The caller gets the body the converter reads, or its text when the converter cannot read it, so a gateway's page is
  // never lost.
  it.prop([
    fc.integer({ min: 400, max: 599 }),
    fc.oneof(
      fc.jsonValue().map(value => JSON.stringify(value)),
      fc.string(),
    ),
  ])('keeps an error body as the converter reads it, or as its text', async (status, text) => {
    const error = await new DefaultResponseHandler(new JSONResponseConverter())
      .handle(new FetchyRequest('GET', 'http://x.test', '/x'), new Response(text, { status }))
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect((error as ErrFetchyHTTP).status).toBe(status)

    const parsed = parsedOrUndefined(text)

    if (text === '') {
      expect((error as ErrFetchyHTTP).body).toBe(undefined)
    } else if (parsed !== undefined) {
      expect((error as ErrFetchyHTTP).body).toEqual(parsed.json)
    } else {
      expect((error as ErrFetchyHTTP).body).toBe(text)
    }
  })
})
