import { describe, expect, it } from 'vitest'

import { newClient } from '../client_builder.js'
import { Accept } from '../decorators/accept.js'
import { API } from '../decorators/api.js'
import { ContentType } from '../decorators/content_type.js'
import { FormURLEncoded } from '../decorators/form_url_encoded.js'
import { HeaderMap } from '../decorators/header_map.js'
import { Params } from '../decorators/params.js'
import { Field } from '../decorators/params/field.js'
import { GET, POST } from '../decorators/verbs.js'
import { FetchyHeaders } from '../headers.js'
import { noop } from '../noop.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

// A client of `TargetAPI` whose transport answers `responses` calls, and records the request each one sent.
function clientOf<T extends object>(TargetAPI: new () => T, responses = 1) {
  const transportFactory = new TestTransportFactory()
  const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(TargetAPI)
  const transport = transportFactory.transports[0]

  for (let i = 0; i < responses; i++) {
    transport.willRespond(fakeJSONResponse(200, {}))
  }

  return { api, transport }
}

describe('header/form decorators', () => {
  it('@HeaderMap/@ContentType/@Accept at class level send their headers with every operation', async () => {
    @API()
    @HeaderMap({ 'x-api-key': 'secret' })
    @ContentType('application/json')
    @Accept('application/json')
    class UsersAPI {
      @GET('/x')
      one(): Promise<unknown> {
        return noop()
      }

      @GET('/y')
      two(): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI, 2)
    const classHeaders = {
      'x-api-key': 'secret',
      'content-type': 'application/json',
      accept: 'application/json',
    }

    await api.one()
    expect(transport.lastRequest?.headers.record).toEqual(classHeaders)

    await api.two()
    expect(transport.lastRequest?.headers.record).toEqual(classHeaders)
  })

  it("@HeaderMap/@ContentType/@Accept at method level send their headers with that method's calls only", async () => {
    @API()
    class UsersAPI {
      @GET('/x')
      @HeaderMap({ 'x-trace': '1' })
      @ContentType('text/plain')
      @Accept('text/csv')
      one(): Promise<unknown> {
        return noop()
      }

      @GET('/y')
      two(): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI, 2)

    await api.one()
    expect(transport.lastRequest?.headers.record).toEqual({
      'x-trace': '1',
      'content-type': 'text/plain',
      accept: 'text/csv',
    })

    await api.two()
    expect(transport.lastRequest?.headers.record).toEqual({})
  })

  it('@FormURLEncoded at class level sends the fields as a form body under the form content-type', async () => {
    @API()
    @FormURLEncoded()
    class FormAPI {
      @POST('/form')
      @Params([Field('name')])
      submit(_name: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(FormAPI)
    await api.submit('Ada')

    expect(transport.lastRequest?.body).toBe('name=Ada')
    expect(transport.lastRequest?.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
  })

  it('two same-level decorators setting the same header override rather than concatenate', async () => {
    @API()
    class FormAPI {
      @POST('/form')
      @ContentType('application/json')
      @FormURLEncoded()
      @Params([Field('name')])
      submit(_name: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(FormAPI)
    await api.submit('Ada')

    // Applied bottom-up: @FormURLEncoded sets content-type first, @ContentType overrides it second.
    expect(transport.lastRequest?.headers.get('content-type')).toBe('application/json')
  })
})

describe('FetchyHeaders', () => {
  // A transport sends the record as is, so two spellings of one name would reach the server as two headers.
  it('treats names case-insensitively, so an interceptor replaces a declared header instead of duplicating it', () => {
    const headers = new FetchyHeaders({ Authorization: 'Bearer declared' })

    headers.set('authorization', 'Bearer refreshed')

    expect(headers.get('AUTHORIZATION')).toBe('Bearer refreshed')
    expect(headers.record).toEqual({ authorization: 'Bearer refreshed' })
  })

  it('joins appended values the way Headers.append does', () => {
    const headers = new FetchyHeaders()

    headers.append('Accept', 'application/json')
    headers.append('accept', 'text/plain')

    expect(headers.get('accept')).toBe(
      new Headers([
        ['accept', 'application/json'],
        ['accept', 'text/plain'],
      ]).get('accept'),
    )
  })

  it('joins appended cookie values with a semicolon, as RFC 6265 separates cookie pairs', () => {
    const headers = new FetchyHeaders()

    headers.append('cookie', 'a=1')
    headers.append('Cookie', 'b=2')

    expect(headers.get('cookie')).toBe('a=1; b=2')
    expect([...headers]).toEqual([['cookie', 'a=1; b=2']])
  })

  // Another library may pollute Object.prototype. A key it adds there is no header the caller set, and copying it would
  // send it with every request.
  it('copies only the own headers of a record, never one inherited from a polluted Object.prototype', () => {
    Object.defineProperty(Object.prototype, 'x-polluted', {
      value: 'evil',
      enumerable: true,
      configurable: true,
      writable: true,
    })

    try {
      const headers = new FetchyHeaders({ accept: 'application/json' })

      expect([...headers]).toEqual([['accept', 'application/json']])
      expect(headers.has('x-polluted')).toBe(false)
    } finally {
      delete (Object.prototype as Record<string, unknown>)['x-polluted']
    }
  })

  // The record is a plain object, so a name its prototype carries must not read as a header that was set.
  it('does not report prototype members as headers', () => {
    const headers = new FetchyHeaders()

    expect(headers.has('constructor')).toBe(false)
    expect(headers.get('constructor')).toBeNull()
    expect(headers.has('toString')).toBe(false)

    headers.set('constructor', 'declared')

    expect(headers.has('constructor')).toBe(true)
    expect(headers.get('constructor')).toBe('declared')
  })

  it('forgets a deleted header', () => {
    const headers = new FetchyHeaders({ 'x-trace': '1' })

    headers.delete('X-Trace')

    expect(headers.has('x-trace')).toBe(false)
    expect([...headers]).toEqual([])
  })
})
