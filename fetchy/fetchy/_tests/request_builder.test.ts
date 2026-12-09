import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'vitest'

import { API } from '../decorators/api.js'
import { FormURLEncoded } from '../decorators/form_url_encoded.js'
import { HeaderMap } from '../decorators/header_map.js'
import { Params } from '../decorators/params.js'
import { Body } from '../decorators/params/body.js'
import { Field } from '../decorators/params/field.js'
import { Header } from '../decorators/params/header.js'
import { Param } from '../decorators/params/param.js'
import { Query } from '../decorators/params/query.js'
import { QueryName } from '../decorators/params/query_name.js'
import { Signal } from '../decorators/params/signal.js'
import { DELETE, GET, POST } from '../decorators/verbs.js'
import { ErrFetchyInvalidArgument, ErrFetchyMissingPathArgument } from '../errors.js'
import { newClient } from '../fetchy_builder.js'
import { noop } from '../noop.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

// A client of `TargetAPI` whose transport answers `responses` calls, and records the request each one sent.
function clientOf<T extends object>(TargetAPI: new () => T, baseURL = 'http://example.test', responses = 1) {
  const transportFactory = new TestTransportFactory()
  const api = newClient().baseURL(baseURL).transportFactory(transportFactory).build().create(TargetAPI)
  const transport = transportFactory.transports[0]

  for (let i = 0; i < responses; i++) {
    transport.willRespond(fakeJSONResponse(200, {}))
  }

  return { api, transport }
}

describe('the request an operation builds', () => {
  it('substitutes path parameters', async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}/posts/{postID}')
      @Params([Param('id'), Param('postID')])
      getPost(_id: string, _postID: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.getPost('1', '2')

    expect(transport.lastRequest?.url).toBe('http://example.test/users/1/posts/2')
    expect(transport.lastRequest?.method).toBe('GET')
  })

  // A placeholder may repeat; every occurrence takes the same argument, as it did when the path was rewritten per call.
  it('fills every occurrence of a repeated placeholder', async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}/friends/{id}')
      @Params([Param('id')])
      friends(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.friends('1')

    expect(transport.lastRequest?.url).toBe('http://example.test/users/1/friends/1')
  })

  // `String(undefined)` is "undefined", and `/users/undefined` is a route like any other: a DELETE sent there acts on
  // whatever it names. A missing path argument has to stop the request instead.
  it('refuses to fill a path placeholder from an undefined or null argument', async () => {
    @API()
    class UsersAPI {
      @DELETE('/users/{id}')
      @Params([Param('id')])
      remove(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI, 'http://example.test', 0)

    await expect(api.remove(undefined as never)).rejects.toBeInstanceOf(ErrFetchyMissingPathArgument)
    await expect(api.remove(null as never)).rejects.toThrow(
      'Cannot build request "DELETE /users/{id}": the argument for "{id}" is null',
    )
    expect(transport.sendCount).toBe(0)
  })

  // undici's pool is bound to an origin and sends `path` as is, so a versioned base URL's own path has to be in the
  // request path, or every call would miss the `/v1`.
  it("keeps the base URL's own path in front of the method path", async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI, 'http://example.test/v1')
    await api.getUser('1')

    expect(transport.lastRequest?.origin).toBe('http://example.test')
    expect(transport.lastRequest?.path).toBe('/v1/users/1')
    expect(transport.lastRequest?.url).toBe('http://example.test/v1/users/1')
  })

  it('appends query parameters, including arrays as repeated entries', async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      @Params([Query('active'), Query('tag')])
      list(_active: boolean, _tag: string[]): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.list(true, ['a', 'b'])

    expect(transport.lastRequest?.url).toBe('http://example.test/users?active=true&tag=a&tag=b')
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
  ])('skips a query value that is %s', async (_name, value) => {
    @API()
    class UsersAPI {
      @GET('/users')
      @Params([Query('active')])
      list(_active: unknown): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.list(value)

    expect(transport.lastRequest?.url).toBe('http://example.test/users')
  })

  it("percent-encodes query characters outside RFC 3986's unreserved set, so every transport sends one form", async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      @Params([Query("a'b"), QueryName()])
      list(_value: string, _name: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.list("!'()* ~", '(x)')

    expect(transport.lastRequest?.url).toBe('http://example.test/users?a%27b=%21%27%28%29%2A%20~&%28x%29')
  })

  it('encodes a placeholder in the query the path writes as a query value, elsewhere with encodeURIComponent', async () => {
    @API()
    class ItemsAPI {
      @GET('/items/{id}?q={q}#{f}')
      @Params([Param('id'), Param('q'), Param('f')])
      get(_id: string, _q: string, _f: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(ItemsAPI)
    await api.get("it's", "it's", "it's")

    expect(transport.lastRequest?.url).toBe("http://example.test/items/it's?q=it%27s#it's")
  })

  it('appends header parameters on top of default headers', async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      @HeaderMap({ 'x-default': '1' })
      @Params([Header('x-trace')])
      list(_trace: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.list('abc')

    expect(transport.lastRequest?.headers.get('x-default')).toBe('1')
    expect(transport.lastRequest?.headers.get('x-trace')).toBe('abc')
  })

  // Header names are case-insensitive: a declared `accept` and an `Accept` argument are one header, joined the way
  // `Headers.append` joins them, never two headers the server has to pick between.
  it('joins a header argument onto a declared header of the same name, whatever its case', async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      @HeaderMap({ accept: 'application/json' })
      @Params([Header('Accept')])
      list(_accept: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.list('text/plain')

    expect([...(transport.lastRequest?.headers ?? [])]).toEqual([['accept', 'application/json, text/plain']])
  })

  it('JSON-stringifies an object body', async () => {
    @API()
    class UsersAPI {
      @POST('/users')
      @Params([Header('x-trace'), Body()])
      create(_trace: string, _body: { name: string }): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.create('abc', { name: 'Ada' })

    expect(transport.lastRequest?.method).toBe('POST')
    expect(transport.lastRequest?.headers.get('x-trace')).toBe('abc')
    expect(transport.lastRequest?.body).toBe('{"name":"Ada"}')
  })

  it('passes a string body through untouched', async () => {
    @API()
    class RawAPI {
      @POST('/raw')
      @Params([Body()])
      send(_body: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(RawAPI)
    await api.send('raw-text')

    expect(transport.lastRequest?.body).toBe('raw-text')
  })

  // undici cannot send a URLSearchParams at all, so it leaves the builder as the string fetch would have sent, with
  // the label fetch would have given it.
  it('sends a URLSearchParams body as a labelled form string', async () => {
    @API()
    class FormAPI {
      @POST('/form')
      @Params([Body()])
      send(_body: URLSearchParams): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(FormAPI)
    await api.send(new URLSearchParams({ a: '1', b: 'x y' }))

    expect(transport.lastRequest?.body).toBe('a=1&b=x+y')
    expect(transport.lastRequest?.headers.get('content-type')).toBe('application/x-www-form-urlencoded;charset=UTF-8')
  })

  it('builds a form-url-encoded body from form-field parameters', async () => {
    @API()
    class FormAPI {
      @POST('/form')
      @FormURLEncoded()
      @Params([Field('name'), Field('age')])
      submit(_name: string, _age: number): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(FormAPI)
    await api.submit('Ada', 30)

    expect(transport.lastRequest?.body).toBe('name=Ada&age=30')
    expect(transport.lastRequest?.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
  })

  it('binds a signal parameter', async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      @Params([Signal()])
      list(_signal: AbortSignal): Promise<unknown> {
        return noop()
      }
    }

    const controller = new AbortController()
    const reason = new Error('stop')
    const { api, transport } = clientOf(UsersAPI)
    await api.list(controller.signal)

    const sent = transport.lastRequest?.signal

    expect(sent?.aborted).toBe(false)
    controller.abort(reason)
    expect(sent?.aborted).toBe(true)
    expect(sent?.reason).toBe(reason)
  })
})

const ISO = '2026-10-01T12:34:56.789Z'
const AT = new Date(ISO)
const IN_URL = '2026-10-01T12%3A34%3A56.789Z' // ISO as both clients percent-encode it in a query
const LATER = new Date('2026-10-02T00:00:00.000Z')
const LATER_IN_URL = '2026-10-02T00%3A00%3A00.000Z'
const foreignDate = (): Date => runInNewContext(`new Date('${ISO}')`) as Date
const calledADate = { [Symbol.toStringTag]: 'Date', toString: () => 'not-a-date' }

@API()
class EventsAPI {
  @GET('/events')
  @Params([Query('since')])
  since(_since: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/events')
  @Params([Query('day')])
  days(_days: unknown[]): Promise<unknown> {
    return noop()
  }

  @GET('/events')
  @Params([Query()])
  map(_query: Map<string, unknown>): Promise<unknown> {
    return noop()
  }

  @GET('/events')
  @Params([QueryName()])
  name(_name: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/events')
  @Params([QueryName()])
  names(_names: unknown[]): Promise<unknown> {
    return noop()
  }

  @GET('/events?since={since}')
  @Params([Param('since')])
  inPath(_since: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/events/{id}?since={since}')
  @Params([Param('id'), Param('since')])
  inPathAndQuery(_id: unknown, _since: unknown): Promise<unknown> {
    return noop()
  }
}

describe('query Dates', () => {
  type Call = (api: EventsAPI) => Promise<unknown>

  it.each<[string, Call, string]>([
    ['a Query() Date', api => api.since(AT), `?since=${IN_URL}`],
    [
      'each Date of a Query() list in order, null left out',
      api => api.days([AT, null, LATER]),
      `?day=${IN_URL}&day=${LATER_IN_URL}`,
    ],
    ['a Date in a keyless Query() Map', api => api.map(new Map([['since', AT]])), `?since=${IN_URL}`],
    ['a QueryName() Date', api => api.name(AT), `?${IN_URL}`],
    ['each Date of a QueryName() list in order', api => api.names([AT, LATER]), `?${IN_URL}%2C${LATER_IN_URL}`],
    ['a Date in a placeholder the path query holds', api => api.inPath(AT), `?since=${IN_URL}`],
    [
      'each Date of a list in a placeholder the path query holds in order',
      api => api.inPath([AT, LATER]),
      `?since=${IN_URL}%2C${LATER_IN_URL}`,
    ],
    ['a Date from another realm', api => api.since(foreignDate()), `?since=${IN_URL}`],
  ])('sends %s as its ISO 8601 text', async (_case, call, query) => {
    const { api, transport } = clientOf(EventsAPI)
    await call(api)

    expect(transport.lastRequest?.url).toBe(`http://example.test/events${query}`)
  })

  it('sends an object that only calls itself a Date as String() writes it', async () => {
    const { api, transport } = clientOf(EventsAPI)
    await api.since(calledADate)

    expect(transport.lastRequest?.url).toBe('http://example.test/events?since=not-a-date')
  })

  it('sends a Date in a path segment as before, and only the one in the path query as its ISO 8601 text', async () => {
    const { api, transport } = clientOf(EventsAPI)
    await api.inPathAndQuery(AT, AT)

    expect(transport.lastRequest?.url).toBe(
      `http://example.test/events/${encodeURIComponent(String(AT))}?since=${IN_URL}`,
    )
  })

  it.each<[string, Call]>([
    ['Query(key)', api => api.since(new Date('x'))],
    ['a Query(key) list', api => api.days([AT, new Date('x')])],
    ['a keyless Query() Map', api => api.map(new Map([['since', new Date('x')]]))],
    ['QueryName()', api => api.name(new Date('x'))],
    ['a QueryName() list', api => api.names([AT, new Date('x')])],
    ['a placeholder in the path query', api => api.inPath(new Date('x'))],
    ['a list in a placeholder in the path query', api => api.inPath([AT, new Date('x')])],
  ])('refuses an invalid Date in %s and sends nothing', async (_case, call) => {
    const { api, transport } = clientOf(EventsAPI, 'http://example.test', 0)
    const error = await call(api).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrFetchyInvalidArgument)
    expect((error as ErrFetchyInvalidArgument).code).toBe('ERR_FETCHY_INVALID_ARGUMENT')
    expect(transport.sendCount).toBe(0)
  })
})
