import { describe, expect, it } from 'vitest'

import { responseCodec, storedHeaders } from './_response.js'

describe('responseCodec', () => {
  it('round-trips a response with a body', () => {
    const response = { status: 201, headers: { 'content-type': 'application/json' }, body: new Uint8Array([1, 2, 3]) }

    expect(responseCodec.decode(responseCodec.encode(response))).toEqual(response)
  })

  it('keeps an empty body apart from no body', () => {
    const empty = { status: 200, headers: {}, body: new Uint8Array(0) }
    const none = { status: 204, headers: { etag: ['"a"', '"b"'] }, body: null }

    expect(responseCodec.decode(responseCodec.encode(empty))).toEqual(empty)
    expect(responseCodec.decode(responseCodec.encode(none))).toEqual(none)
  })
})

describe('storedHeaders', () => {
  it('drops set-cookie and content-encoding, and keeps location and an extra name', () => {
    const headers = {
      'set-cookie': ['a=1', 'b=2'],
      'content-encoding': 'gzip',
      Location: '/payments/1',
      'x-payment-id': 'pay_1',
      'x-debug': 'no',
    }

    expect(storedHeaders(headers, ['X-Payment-ID'])).toEqual({ location: '/payments/1', 'x-payment-id': 'pay_1' })
  })
})
