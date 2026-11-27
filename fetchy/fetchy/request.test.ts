import { describe, expect, it } from 'vitest'

import { FetchyHeaders } from './headers.js'
import { FetchyRequest } from './request.js'

describe('FetchyRequest', () => {
  // A clone owns its headers: an interceptor that rewrites the copy it sends must not change the request it was given,
  // which an interceptor further out, or a retry, still holds.
  it('leaves the original headers intact when the headers of a clone change', () => {
    const original = new FetchyRequest(
      'GET',
      'http://example.test',
      '/users/1',
      new FetchyHeaders({ 'x-trace': 'original', 'x-internal': 'kept' }),
    )

    const copy = original.clone()
    copy.headers.set('x-trace', 'replaced')
    copy.headers.delete('x-internal')
    copy.headers.set('x-signature', 'sig-1')

    expect(original.headers.record).toEqual({ 'x-trace': 'original', 'x-internal': 'kept' })
    expect(copy.headers.record).toEqual({ 'x-trace': 'replaced', 'x-signature': 'sig-1' })
  })
})
