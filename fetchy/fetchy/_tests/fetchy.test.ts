import { describe, expect, it, vi } from 'vitest'

import { Accept } from '../decorators/accept.js'
import { API } from '../decorators/api.js'
import { FormURLEncoded } from '../decorators/form_url_encoded.js'
import { HeaderMap } from '../decorators/header_map.js'
import { Multipart } from '../decorators/multipart.js'
import { Params } from '../decorators/params.js'
import { Body } from '../decorators/params/body.js'
import { Field } from '../decorators/params/field.js'
import { Header } from '../decorators/params/header.js'
import { Param } from '../decorators/params/param.js'
import { Part } from '../decorators/params/part.js'
import { Query } from '../decorators/params/query.js'
import { QueryName } from '../decorators/params/query_name.js'
import { Signal } from '../decorators/params/signal.js'
import { UseRequestBodyConverter } from '../decorators/request_body_converter.js'
import { UseResponseConverter } from '../decorators/response_converter.js'
import { DELETE, GET, HEAD, HTTP, OPTIONS, PATCH, POST, PUT } from '../decorators/verbs.js'
import {
  ErrFetchyClientNotBuilt,
  ErrFetchyConversion,
  ErrFetchyEmptyClient,
  ErrFetchyHTTP,
  ErrFetchyInvalidPathArgument,
  ErrFetchyInvalidRoute,
  ErrFetchyMissingAPIDecorator,
} from '../errors.js'
import { Fetchy } from '../fetchy.js'
import { type FetchyBuilder, newClient } from '../fetchy_builder.js'
import { noop } from '../noop.js'
import { JSONRequestBodyConverter, MultipartRequestBodyConverter } from '../request_body_converter.js'
import {
  JSONResponseConverter,
  type JSONReviver,
  type ResponseConverter as ResponseConverterInstance,
  TextResponseConverter,
} from '../response_converter.js'
import type { Transport } from '../transport.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

interface User {
  id: string
  name: string
}

const ISO = '2026-10-01T12:34:56.789Z'
const AT = new Date(ISO)
const revive = (_key: string, value: unknown) => (value === ISO ? new Date(ISO) : value)

describe('Fetchy end-to-end (fake TransportFactory)', () => {
  it('builds a request from decorators, dispatches it, and converts the JSON response', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id'), Query('active')])
      getUser(_id: string, _active: boolean): Promise<User> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const client = newClient().baseURL('http://example.test').transportFactory(transportFactory).build()
    const api = client.create(UsersAPI)

    const testTransport = transportFactory.transports[0]
    testTransport.willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    const user = await api.getUser('1', true)

    expect(testTransport.lastRequest?.method).toBe('GET')
    expect(testTransport.lastRequest?.url).toBe('http://example.test/users/1?active=true')
    expect(user).toEqual({ id: '1', name: 'Ada' })
  })

  it('dispatches a request for a field-declared operation', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser!: (id: string) => Promise<User>
    }

    const transportFactory = new TestTransportFactory()
    const client = newClient().baseURL('http://example.test').transportFactory(transportFactory).build()
    const api = client.create(UsersAPI)

    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    const user = await api.getUser('1')

    expect(transportFactory.transports[0].lastRequest?.url).toBe('http://example.test/users/1')
    expect(user).toEqual({ id: '1', name: 'Ada' })
  })

  it('throws ErrFetchyEmptyClient for a class with no decorated methods', () => {
    @API()
    class Empty {}

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Empty)).toThrow(ErrFetchyEmptyClient)
    expect(() => client.create(Empty)).toThrow(
      'Cannot create client for "Empty": neither the class nor its base classes declare an operation',
    )
  })

  it('throws ErrFetchyInvalidRoute when a GET method declares a body parameter', () => {
    @API()
    class Invalid {
      @GET('/x')
      @Params([Body()])
      bad(_body: unknown): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(ErrFetchyInvalidRoute)
  })

  it('throws ErrFetchyInvalidRoute when a path placeholder has no matching @Param, naming the operation Class.member', () => {
    @API()
    class Invalid {
      @GET('/{id}')
      bad(): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(ErrFetchyInvalidRoute)
    expect(() => client.create(Invalid)).toThrow('Invalid route configuration for method "Invalid.bad"')
  })

  it('throws ErrFetchyInvalidRoute when @Body() and @Field() are used on the same method', () => {
    @API()
    class Invalid {
      @POST('/x')
      @FormURLEncoded()
      @Params([Body(), Field('name')])
      bad(_body: unknown, _name: string): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(ErrFetchyInvalidRoute)
  })

  // Each describes a request fetchy cannot build, so the client refuses it when it is built, before any call.
  it('throws ErrFetchyInvalidRoute for an operation with no HTTP verb', () => {
    @API()
    class Invalid {
      @Params([Query('q')])
      bad(_q: string): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": missing an HTTP verb decorator (@GET/@POST/etc)',
    )
  })

  it('throws ErrFetchyInvalidRoute for two @Body() parameters', () => {
    @API()
    class Invalid {
      @POST('/x')
      @Params([Body(), Body()])
      bad(_first: unknown, _second: unknown): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": more than one @Body() parameter is not allowed',
    )
  })

  it('throws ErrFetchyInvalidRoute for a @Field() without @FormURLEncoded()', () => {
    @API()
    class Invalid {
      @POST('/x')
      @Params([Field('name')])
      bad(_name: string): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": @Field() requires @FormURLEncoded() on the method or class',
    )
  })

  // A form field is a body like any other: fetch refuses a GET that has one, and undici sends it where most servers
  // ignore it. Refused when the client is built, as a @Body() or a Part() is, rather than on every call.
  it.each(['GET', 'HEAD', 'OPTIONS'])('throws ErrFetchyInvalidRoute for a @Field() on %s', verb => {
    @API('/search')
    class SearchAPI {
      @HTTP(verb)
      @FormURLEncoded()
      @Params([Field('q')])
      search!: (q: string) => Promise<unknown>
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(SearchAPI)).toThrow(
      `Invalid route configuration for method "SearchAPI.search": ${verb} requests cannot have a body`,
    )
  })

  // A class-level @FormURLEncoded() reaches every operation, a bodiless GET included, which sends no form.
  it('builds a GET without fields under a class-level @FormURLEncoded()', async () => {
    @API('/users')
    @FormURLEncoded()
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.get('1')).resolves.toEqual({ id: '1' })
    expect(transportFactory.transports[0].lastRequest?.body).toBeNull()
  })

  it('throws ErrFetchyInvalidRoute for a @Param() the path has no placeholder for', () => {
    @API()
    class Invalid {
      @GET('/users')
      @Params([Param('id')])
      bad(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": @Param("id") has no matching "{id}" placeholder in path "/users"',
    )
  })

  // A base URL is often written with a trailing slash. Joined to a path that starts with one, it must not double it.
  it('drops the trailing slash of a base URL', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test/v1/')
      .transportFactory(transportFactory)
      .build()
      .create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, {}))

    await api.getUser('1')

    expect(transportFactory.transports[0].lastRequest!.url).toBe('http://example.test/v1/users/1')
  })

  // In a browser, fetch resolves a path against the page's origin, so a client without a base URL calls its own site.
  it('sends to the path alone when the client has no base URL', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient().transportFactory(transportFactory).build().create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, {}))

    await api.getUser('1')

    expect(transportFactory.transports[0].lastRequest!.url).toBe('/users/1')
  })

  it('converts every response with the client-wide converter where an operation names none', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/greeting')
      greet(): Promise<string> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .responseConverter(TextResponseConverter)
      .build()
      .create(UsersAPI)
    transportFactory.transports[0].willRespond(new Response('hello'))

    await expect(api.greet()).resolves.toBe('hello')
  })

  describe('reviver', () => {
    @API('/events')
    class EventsAPI {
      @GET('/')
      get(): Promise<{ at: unknown }> {
        return noop()
      }

      @GET('/raw')
      @UseResponseConverter(new JSONResponseConverter())
      raw(): Promise<{ at: unknown }> {
        return noop()
      }
    }

    function clientWith(configure: (builder: FetchyBuilder) => FetchyBuilder) {
      const transportFactory = new TestTransportFactory()
      const api = configure(newClient().baseURL('http://example.test').transportFactory(transportFactory))
        .build()
        .create(EventsAPI)

      return { api, transport: transportFactory.transports[0] }
    }

    const err = new Error('x')
    const throwing = () => {
      throw err
    }

    it("`.reviver()` turns the dates of every operation's result into Dates", async () => {
      const { api, transport } = clientWith(b => b.reviver(revive))
      transport.willRespond(fakeJSONResponse(200, { at: ISO }))

      expect(await api.get()).toEqual({ at: AT })
    })

    it('`.reviver()` reaches the body of an `ErrFetchyHTTP`', async () => {
      const { api, transport } = clientWith(b => b.reviver(revive))
      transport.willRespond(fakeJSONResponse(404, { at: ISO }))

      const error = await api.get().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrFetchyHTTP)
      expect((error as ErrFetchyHTTP).body).toEqual({ at: AT })
    })

    it('a reviver that throws on an error body leaves the body its exact text', async () => {
      const { api, transport } = clientWith(b => b.reviver(throwing))
      transport.willRespond(new Response('{"at":"x"}', { status: 404 }))

      const error = await api.get().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrFetchyHTTP)
      expect((error as ErrFetchyHTTP).body).toBe('{"at":"x"}')
    })

    it.each<[string, (builder: FetchyBuilder, reviver: JSONReviver) => FetchyBuilder]>([
      ['reviver first', (b, reviver) => b.reviver(reviver).responseConverter(TextResponseConverter)],
      ['converter first', (b, reviver) => b.responseConverter(TextResponseConverter).reviver(reviver)],
    ])(
      'a converter set with `.responseConverter()` wins over `.reviver()`, in either order: %s',
      async (_order, configure) => {
        const reviver = vi.fn(revive)
        const { api, transport } = clientWith(b => configure(b, reviver))
        transport.willRespond(new Response(JSON.stringify({ at: ISO })))

        await expect(api.get()).resolves.toBe(JSON.stringify({ at: ISO }))
        expect(reviver).toHaveBeenCalledTimes(0)
      },
    )

    it('`@UseResponseConverter()` on an operation wins over `.reviver()`', async () => {
      const { api, transport } = clientWith(b => b.reviver(revive))
      transport.willRespond(fakeJSONResponse(200, { at: ISO }))
      transport.willRespond(fakeJSONResponse(200, { at: ISO }))

      expect(await api.raw()).toEqual({ at: ISO })
      expect(await api.get()).toEqual({ at: AT })
    })

    it('a reviver that throws rejects the call as `ErrFetchyConversion` with the error as cause', async () => {
      const { api, transport } = clientWith(b => b.reviver(throwing))
      transport.willRespond(fakeJSONResponse(200, { at: ISO }))

      const error = await api.get().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrFetchyConversion)
      expect((error as ErrFetchyConversion).cause).toBe(err)
    })

    it('`new JSONResponseConverter({ reviver })` given to `.responseConverter()` revives every operation', async () => {
      const { api, transport } = clientWith(b => b.responseConverter(new JSONResponseConverter({ reviver: revive })))
      transport.willRespond(fakeJSONResponse(200, { at: ISO }))

      expect(await api.get()).toEqual({ at: AT })
    })

    it('a client built directly converts JSON with the default converter', async () => {
      const transportFactory = new TestTransportFactory()
      const api = new Fetchy({
        baseURL: 'http://example.test',
        transportFactory,
        interceptors: [],
        callAdapterFactories: [],
      }).create(EventsAPI)
      transportFactory.transports[0].willRespond(fakeJSONResponse(200, { at: ISO }))

      expect(await api.get()).toEqual({ at: ISO })
    })
  })

  it('@ResponseConverter overrides the converter for that method, ahead of the client-wide default', async () => {
    const upper: ResponseConverterInstance = {
      async convert(response) {
        return (await response.text()).toUpperCase()
      },
    }

    @API()
    class UsersAPI {
      @GET('/greeting')
      @UseResponseConverter(upper)
      getGreeting(): Promise<string> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const client = newClient().baseURL('http://example.test').transportFactory(transportFactory).build()
    const api = client.create(UsersAPI)

    transportFactory.transports[0].willRespond(new Response('hello', { status: 200 }))

    await expect(api.getGreeting()).resolves.toBe('HELLO')
  })

  it('wires each create() call independently, even for the same decorated class', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const firstFactory = new TestTransportFactory()
    const firstClient = newClient().baseURL('http://first.test').transportFactory(firstFactory).build()
    const firstAPI = firstClient.create(UsersAPI)

    const secondFactory = new TestTransportFactory()
    const secondClient = newClient().baseURL('http://second.test').transportFactory(secondFactory).build()
    const secondAPI = secondClient.create(UsersAPI)

    firstFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))
    secondFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    await firstAPI.getUser('1')
    await secondAPI.getUser('1')

    expect(firstFactory.transports[0].lastRequest?.url).toBe('http://first.test/users/1')
    expect(secondFactory.transports[0].lastRequest?.url).toBe('http://second.test/users/1')
  })

  // A client is shaped like any instance of its class: methods stay on the prototype and fields are own enumerable
  // properties. All `create()` adds is one symbol-keyed property per operation, which nothing enumerates.
  it('keeps methods on the prototype and fields on the instance, as an ordinary class would', () => {
    @API()
    class UsersAPI {
      @GET('/method')
      listViaMethod(): Promise<unknown> {
        return noop()
      }

      @GET('/field')
      listViaField!: () => Promise<unknown>
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()
    const api = client.create(UsersAPI)

    expect(Object.hasOwn(api, 'listViaMethod')).toBe(false)
    expect(api.listViaMethod).toBe(UsersAPI.prototype.listViaMethod)
    expect(Object.keys(api)).toEqual(['listViaField'])
  })

  // TC39 applies class decorators bottom-up, and nothing checks their order. `@API()` used to snapshot the class
  // configuration when it ran, so a `@HeaderMap` listed above it was dropped: requests went out without a header the
  // server needed.
  it('applies class decorators listed above @API()', async () => {
    @HeaderMap({ 'x-api-key': 'secret' })
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    await api.getUser('1')

    expect(transportFactory.transports[0].lastRequest?.url).toBe('http://example.test/users/1')
    expect(transportFactory.transports[0].lastRequest?.headers.get('x-api-key')).toBe('secret')
  })

  // A constructor may open a connection or start a timer. `create()` used to run it and only then reject the class's
  // routes, so a class that could never become a client still did that work. A failed class is not remembered as
  // valid either: every `create()` rejects it.
  it('does not run the constructor of a class whose route is invalid', () => {
    let constructed = 0

    @API()
    class Invalid {
      constructor() {
        constructed++
      }

      @GET('/{id}')
      bad(): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Invalid)).toThrow(ErrFetchyInvalidRoute)
    expect(() => client.create(Invalid)).toThrow(ErrFetchyInvalidRoute)
    expect(constructed).toBe(0)
  })

  it('throws ErrFetchyMissingAPIDecorator for a class never decorated with @API()', () => {
    class Undecorated {
      @GET('/x')
      bad(): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(Undecorated)).toThrow(ErrFetchyMissingAPIDecorator)
  })
})

describe('the request an operation builds', () => {
  @API('/search')
  @Accept('application/json')
  class SearchAPI {
    @GET('')
    @Params([Query('q'), QueryName(), QueryName()])
    search(_q: string, _flag: string | null, _other: string | null): Promise<unknown> {
      return noop()
    }

    @GET('')
    @Params([QueryName(), Query('tag')])
    flagged(_flag: string, _tags: string[]): Promise<unknown> {
      return noop()
    }

    @GET('')
    @Params([Query('tag'), Query('q')])
    tagged(_tags: string[], _q: string): Promise<unknown> {
      return noop()
    }

    @GET('/export')
    @Accept('text/csv')
    @Params([Header('x-trace'), Signal()])
    export(_trace: string | null, _signal: AbortSignal | null): Promise<unknown> {
      return noop()
    }

    @POST('/subscribers')
    @FormURLEncoded()
    @Params([Field('name'), Field('nick')])
    subscribe(_name: string, _nick: string | null): Promise<unknown> {
      return noop()
    }
  }

  function clientOf<T extends object>(TargetAPI: new () => T) {
    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(TargetAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(200, {})).willRespond(fakeJSONResponse(200, {}))

    return { api, transport }
  }

  it('appends value-less query names wherever they sit, and leaves out an absent one', async () => {
    const { api, transport } = clientOf(SearchAPI)

    await api.search('ada', 'exact', null)
    expect(transport.lastRequest!.path).toBe('/search?q=ada&exact')

    await api.flagged('exact', ['math', 'history'])
    expect(transport.lastRequest!.path).toBe('/search?exact&tag=math&tag=history')
  })

  it('opens the query string with a repeated entry as with any other', async () => {
    const { api, transport } = clientOf(SearchAPI)

    await api.tagged(['math', 'history'], 'ada')

    expect(transport.lastRequest!.path).toBe('/search?tag=math&tag=history&q=ada')
  })

  // An optional argument left out is not sent, rather than sent as the text "null".
  it('leaves out a header or a form field given as null, and a null signal does not break the call', async () => {
    const { api, transport } = clientOf(SearchAPI)

    await api.export(null, null)

    expect(transport.lastRequest!.headers.has('x-trace')).toBe(false)
    expect(transport.lastRequest!.signal!.aborted).toBe(false)

    await api.subscribe('Ada', null)

    expect(transport.lastRequest!.body).toBe('name=Ada')
  })

  it("sends the accept header a method declares in place of its class's", async () => {
    const { api, transport } = clientOf(SearchAPI)

    await api.export('t-1', null)
    expect(transport.lastRequest!.headers.get('accept')).toBe('text/csv')

    await api.search('ada', null, null)
    expect(transport.lastRequest!.headers.get('accept')).toBe('application/json')
  })

  // Paths are written by hand, with or without their slashes; they still join into one path with single slashes, and a
  // trailing slash the operation writes is sent, as a server may route `/users/active/` apart from `/users/active`.
  it('joins paths written without their leading slash, keeping the trailing slash the operation writes', async () => {
    @API('users/')
    class UsersAPI {
      @GET('active/')
      active(): Promise<unknown> {
        return noop()
      }
    }

    @API()
    class RootAPI {
      @GET('')
      root(): Promise<unknown> {
        return noop()
      }
    }

    const users = clientOf(UsersAPI)
    const root = clientOf(RootAPI)

    await users.api.active()
    await root.api.root()

    expect(users.transport.lastRequest!.url).toBe('http://example.test/users/active/')
    expect(root.transport.lastRequest!.url).toBe('http://example.test/')
  })

  @API()
  class StaticQueryAPI {
    @GET('/search?type=user')
    @Params([Query('q')])
    search!: (q: string | null) => Promise<unknown>

    @GET('/search?type=user')
    @Params([QueryName()])
    flagged!: (flag: string) => Promise<unknown>

    @GET('/search?')
    @Params([Query('q')])
    open!: (q: string) => Promise<unknown>

    @GET('/users/{id}?expand=true')
    @Params([Param('id'), Query('fields')])
    user!: (id: string, fields: string) => Promise<unknown>

    @GET('/search?type=user#section')
    @Params([Query('q')])
    section!: (q: string) => Promise<unknown>

    @GET('/search#section')
    @Params([Query('q')])
    anchored!: (q: string) => Promise<unknown>
  }

  // A path may write a query string of its own, as `@GET('/search?type=user')`. The parameters continue it: a second
  // `?` would reach the server as part of the last value, `type` = `user?q=ada`.
  it.each([
    ['continues a query string the path writes', (api: StaticQueryAPI) => api.search('ada'), '/search?type=user&q=ada'],
    ['continues it with a query name', (api: StaticQueryAPI) => api.flagged('exact'), '/search?type=user&exact'],
    ['leaves it as written with no argument to add', (api: StaticQueryAPI) => api.search(null), '/search?type=user'],
    ['adds no separator to a query the path leaves open', (api: StaticQueryAPI) => api.open('ada'), '/search?q=ada'],
    [
      'continues it after a path placeholder',
      (api: StaticQueryAPI) => api.user('1', 'name'),
      '/users/1?expand=true&fields=name',
    ],
    // fetch sends nothing after a `#`, so a parameter placed after the fragment never left the client.
    [
      'continues it before a fragment the path writes',
      (api: StaticQueryAPI) => api.section('ada'),
      '/search?type=user&q=ada#section',
    ],
    [
      'opens it before a fragment the path writes',
      (api: StaticQueryAPI) => api.anchored('ada'),
      '/search?q=ada#section',
    ],
  ])('%s', async (_case, call, path) => {
    const { api, transport } = clientOf(StaticQueryAPI)

    await call(api)

    expect(transport.lastRequest!.path).toBe(path)
  })

  @API('/search')
  class TagsAPI {
    @GET('')
    @Params([Query('tag')])
    tagged!: (tags: (string | null | undefined)[]) => Promise<unknown>
  }

  // A value left out of a list is not sent, as a lone one is not, and as Part() leaves it out: never as the text
  // "null" or "undefined", which a server would filter by.
  it.each([
    ['between values', ['math', null, undefined, 'history'], '/search?tag=math&tag=history'],
    ['when the list holds nothing else', [null, undefined], '/search'],
  ])('leaves null and undefined out of a query array %s', async (_case, tags, path) => {
    const { api, transport } = clientOf(TagsAPI)

    await api.tagged(tags)

    expect(transport.lastRequest!.path).toBe(path)
  })
})

// A base URL may carry a path of its own: a versioned API, or a service mounted under a prefix. An operation that adds
// no path calls that URL as written, since a slash fetchy added would miss a server that tells `/v1` from `/v1/`; a
// slash the operation writes is its own, and kept.
describe('the URL an operation calls', () => {
  async function urlOf(
    baseURL: string,
    TargetAPI: new () => { call: () => Promise<unknown> },
  ): Promise<string | undefined> {
    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL(baseURL).transportFactory(transportFactory).build().create(TargetAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, {}))

    await api.call()

    return transportFactory.transports[0].lastRequest?.url
  }

  @API()
  class Bare {
    @GET()
    call!: () => Promise<unknown>
  }

  @API()
  class Slash {
    @GET('/')
    call!: () => Promise<unknown>
  }

  @API('/users')
  class Users {
    @GET()
    call!: () => Promise<unknown>
  }

  @API('/')
  class RootUsers {
    @GET('/users')
    call!: () => Promise<unknown>
  }

  @API('/')
  class RootSlash {
    @GET('/')
    call!: () => Promise<unknown>
  }

  @API('/')
  class RootBare {
    @GET()
    call!: () => Promise<unknown>
  }

  it('is the base URL as written when neither the class nor the operation adds a path', async () => {
    expect(await urlOf('http://example.test/v1', Bare)).toBe('http://example.test/v1')
  })

  it('is the root when the base URL has no path either', async () => {
    expect(await urlOf('http://example.test', Bare)).toBe('http://example.test/')
  })

  it('keeps the slash an operation writes', async () => {
    expect(await urlOf('http://example.test/v1', Slash)).toBe('http://example.test/v1/')
  })

  it("puts the class's path after the base URL's own", async () => {
    expect(await urlOf('http://example.test/v1', Users)).toBe('http://example.test/v1/users')
  })

  // `@API('/')` names the root, as `@API('')` does. Joined as written, its slash and the operation's made `//users`, a
  // path many servers route apart from `/users` or answer with 404.
  it.each([
    ['joins an operation path with one slash', 'http://example.test', RootUsers, 'http://example.test/users'],
    ["keeps the operation's own slash alone", 'http://example.test', RootSlash, 'http://example.test/'],
    [
      "puts an operation path after the base URL's own",
      'http://example.test/v1',
      RootUsers,
      'http://example.test/v1/users',
    ],
    [
      'calls the base URL as written for an operation with no path',
      'http://example.test/v1',
      RootBare,
      'http://example.test/v1',
    ],
  ])("%s under a class path of '/'", async (_case, baseURL, TargetAPI, expected) => {
    expect(await urlOf(baseURL, TargetAPI)).toBe(expected)
  })

  // The query and the fragment are never sent, so a slash right before one is the base URL's trailing slash.
  it.each([
    ['a query, for an operation path', 'http://example.test/v1/?k=1', RootUsers, 'http://example.test/v1/users'],
    ['a fragment, for an operation path', 'http://example.test/v1/#f', RootUsers, 'http://example.test/v1/users'],
    ['a query, for an operation with no path', 'http://example.test/v1/?k=1', Bare, 'http://example.test/v1'],
    ["a query, keeping the operation's own", 'http://example.test/v1/?k=1', Slash, 'http://example.test/v1/'],
  ])('drops the slash of the base URL before %s', async (_case, baseURL, TargetAPI, expected) => {
    expect(await urlOf(baseURL, TargetAPI)).toBe(expected)
  })

  // A transport factory may read the query it is given, where a slash is part of a value.
  it('hands the transport factory a query with its slashes', () => {
    const given: string[] = []
    const provide = (baseURL: string) => {
      given.push(baseURL)
      return new TestTransportFactory().provide(baseURL)
    }

    newClient().baseURL('http://example.test/v1?to=/docs/#f').transportFactory({ provide }).build()
    newClient().baseURL('http://example.test/v1/?to=/docs/#f').transportFactory({ provide }).build()

    expect(given).toEqual(['http://example.test/v1?to=/docs/#f', 'http://example.test/v1?to=/docs/#f'])
  })

  it('drops one slash of a base URL that ends in two', async () => {
    expect(await urlOf('http://example.test/v1//', Users)).toBe('http://example.test/v1//users')
  })
})

// A path argument is encoded to stay one segment, but encoding leaves a dot alone. A URL parser drops a "." segment and
// resolves ".." against the segment before it, and many servers merge the slashes around an empty one, so an argument
// taken from a request, as a backend for a frontend passes one on, would pick the endpoint the call reaches.
describe('a path argument that would send the call to another path', () => {
  @API('/users')
  class UsersAPI {
    @DELETE('/{id}/sessions')
    @Params([Param('id')])
    revokeSessions!: (id: string) => Promise<unknown>

    @DELETE('/{id}')
    @Params([Param('id')])
    remove!: (id: string) => Promise<unknown>
  }

  @API('/files')
  class FilesAPI {
    @GET('/{name}.{ext}')
    @Params([Param('name'), Param('ext')])
    named!: (name: string, ext: string) => Promise<unknown>

    @GET('/{name}.pdf')
    @Params([Param('name')])
    pdf!: (name: string) => Promise<unknown>

    @GET('/%2e{name}')
    @Params([Param('name')])
    hidden!: (name: string) => Promise<unknown>

    @GET('/v{version}/latest')
    @Params([Param('version')])
    versioned!: (version: string) => Promise<unknown>

    @GET('/search?under=/{dir}')
    @Params([Param('dir')])
    search!: (dir: string) => Promise<unknown>
  }

  async function callOn<T extends object>(TargetAPI: new () => T, call: (api: T) => Promise<unknown>) {
    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(TargetAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(200, {}))

    const error = await call(api).then(
      () => undefined,
      (err: unknown) => err,
    )

    return { error, transport }
  }

  it.each([
    [
      '".." in a segment of its own',
      () => callOn(UsersAPI, api => api.revokeSessions('..')),
      'Cannot build request "DELETE /users/{id}/sessions": the argument for "{id}" makes the path segment "..", which a URL parser removes along with the segment before it',
    ],
    [
      '"." in a segment of its own',
      () => callOn(UsersAPI, api => api.revokeSessions('.')),
      'Cannot build request "DELETE /users/{id}/sessions": the argument for "{id}" makes the path segment ".", which a URL parser drops',
    ],
    [
      'an empty segment',
      () => callOn(UsersAPI, api => api.revokeSessions('')),
      'Cannot build request "DELETE /users/{id}/sessions": the argument for "{id}" leaves the path segment empty, which many servers drop',
    ],
    // `/users/` is the collection, not one of its users.
    [
      'an empty last segment',
      () => callOn(UsersAPI, api => api.remove('')),
      'Cannot build request "DELETE /users/{id}": the argument for "{id}" leaves the path segment empty, which many servers drop',
    ],
    // Placeholders that share a segment make a dot segment together, with the dot the path writes between them.
    [
      'empty arguments beside a dot',
      () => callOn(FilesAPI, api => api.named('', '')),
      'Cannot build request "GET /files/{name}.{ext}": the argument for "{name}" makes the path segment ".", which a URL parser drops',
    ],
    [
      'a dot and an empty argument beside a dot',
      () => callOn(FilesAPI, api => api.named('.', '')),
      'Cannot build request "GET /files/{name}.{ext}": the argument for "{name}" makes the path segment "..", which a URL parser removes along with the segment before it',
    ],
    // A URL parser reads `%2e` as a dot.
    [
      'an empty argument beside a %2e',
      () => callOn(FilesAPI, api => api.hidden('')),
      'Cannot build request "GET /files/%2e{name}": the argument for "{name}" makes the path segment "%2e", which a URL parser drops',
    ],
  ])('refuses %s, and sends nothing', async (_case, call, firstLine) => {
    const { error, transport } = await call()

    expect(error).toBeInstanceOf(ErrFetchyInvalidPathArgument)
    expect((error as Error).message.split('\n')[0]).toBe(firstLine)
    expect(transport.sendCount).toBe(0)
  })

  // Only a whole segment of dots, or none at all, moves the call: refusing more would fail calls to the path they name.
  it.each([
    ['three dots', () => callOn(UsersAPI, api => api.revokeSessions('...')), '/users/.../sessions'],
    [
      'an encoded dot, encoded again',
      () => callOn(UsersAPI, api => api.revokeSessions('%2e')),
      '/users/%252e/sessions',
    ],
    ['an empty argument beside text', () => callOn(FilesAPI, api => api.pdf('')), '/files/.pdf'],
    ['a dot beside text', () => callOn(FilesAPI, api => api.versioned('.')), '/files/v./latest'],
    ['dots in a query the path writes', () => callOn(FilesAPI, api => api.search('..')), '/files/search?under=/..'],
  ])('sends %s as it is', async (_case, call, path) => {
    const { error, transport } = await call()

    expect(error).toBeUndefined()
    expect(transport.lastRequest?.path).toBe(path)
  })
})

// The verb is what a server routes on first: each decorator sends its own, and HTTP() any other, as servers spell it.
describe('the method an operation sends', () => {
  @API('/resources')
  class ResourcesAPI {
    @PATCH('/{id}')
    @Params([Param('id')])
    patch!: (id: string) => Promise<unknown>

    @PUT('/{id}')
    @Params([Param('id')])
    put!: (id: string) => Promise<unknown>

    @DELETE('/{id}')
    @Params([Param('id')])
    remove!: (id: string) => Promise<unknown>

    @OPTIONS()
    options!: () => Promise<unknown>

    @HEAD('/{id}')
    @Params([Param('id')])
    head!: (id: string) => Promise<unknown>

    @HTTP('purge', '/{id}')
    @Params([Param('id')])
    purge!: (id: string) => Promise<unknown>
  }

  it.each([
    ['@PATCH()', 'PATCH', (api: ResourcesAPI) => api.patch('1')],
    ['@PUT()', 'PUT', (api: ResourcesAPI) => api.put('1')],
    ['@DELETE()', 'DELETE', (api: ResourcesAPI) => api.remove('1')],
    ['@OPTIONS()', 'OPTIONS', (api: ResourcesAPI) => api.options()],
    ['@HEAD()', 'HEAD', (api: ResourcesAPI) => api.head('1')],
    ["@HTTP('purge')", 'PURGE', (api: ResourcesAPI) => api.purge('1')],
  ])('%s sends %s', async (_decorator, method, call) => {
    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .build()
      .create(ResourcesAPI)
    transportFactory.transports[0].willRespond(new Response(null, { status: 204 }))

    await call(api)

    expect(transportFactory.transports[0].lastRequest?.method).toBe(method)
  })
})

describe('a client behaves like an instance of its class', () => {
  function clientAt(baseURL: string, transportFactory = new TestTransportFactory()) {
    return newClient().baseURL(baseURL).transportFactory(transportFactory).build()
  }

  // Every client shares one function per method, so a spy or a breakpoint on the class sees all of them, while each
  // client still sends through its own wiring.
  it('lets one spy on the prototype observe every client, each still reaching its own base URL', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const spy = vi.spyOn(UsersAPI.prototype, 'getUser')
    const first = new TestTransportFactory()
    const second = new TestTransportFactory()
    const firstAPI = clientAt('http://first.test', first).create(UsersAPI)
    const secondAPI = clientAt('http://second.test', second).create(UsersAPI)
    first.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))
    second.transports[0].willRespond(fakeJSONResponse(200, { id: '2', name: 'Grace' }))

    await firstAPI.getUser('1')
    await secondAPI.getUser('2')

    expect(spy).toHaveBeenCalledTimes(2)
    expect(first.transports[0].lastRequest?.url).toBe('http://first.test/users/1')
    expect(second.transports[0].lastRequest?.url).toBe('http://second.test/users/2')
  })

  // A decorator that wraps an operation, for logging or timing, has to run. TC39 applies a method's decorators bottom
  // up but runs a field's initializers top down, so the wrapper composes when listed above a method's verb and below
  // a field's. In the other position the verb replaces what the wrapper returned.
  it('composes with a wrapping decorator above a method verb or below a field verb', async () => {
    const seen: string[] = []

    function logged<This, Args extends unknown[], Return>(
      method: (this: This, ...args: Args) => Return,
      context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Return>,
    ): (this: This, ...args: Args) => Return {
      return function (this: This, ...args: Args): Return {
        seen.push(String(context.name))
        return method.apply(this, args)
      }
    }

    function loggedField<This, Value>(
      _value: undefined,
      context: ClassFieldDecoratorContext<This, Value>,
    ): (operation: Value) => Value {
      return operation =>
        ((...args: unknown[]): unknown => {
          seen.push(String(context.name))
          return (operation as (...args: unknown[]) => unknown)(...args)
        }) as Value
    }

    @API('/users')
    class UsersAPI {
      @logged
      @GET('/a')
      wrappedMethod(): Promise<unknown> {
        return noop()
      }

      @GET('/b')
      @logged
      unwrappedMethod(): Promise<unknown> {
        return noop()
      }

      @GET('/c')
      @loggedField
      wrappedField!: () => Promise<unknown>

      @loggedField
      @GET('/d')
      unwrappedField!: () => Promise<unknown>
    }

    const transportFactory = new TestTransportFactory()
    const api = clientAt('http://example.test', transportFactory).create(UsersAPI)
    for (let i = 0; i < 4; i++) {
      transportFactory.transports[0].willRespond(fakeJSONResponse(200, {}))
    }

    await api.wrappedMethod()
    await api.unwrappedMethod()
    await api.wrappedField()
    await api.unwrappedField()

    expect(seen).toEqual(['wrappedMethod', 'wrappedField'])
  })

  // A method needs its client as `this`, as any method needs its instance. Without one there is nothing to send
  // through, and the call fails at once rather than in a promise a caller might not await.
  it('throws ErrFetchyClientNotBuilt synchronously for a method called detached from its client', () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const api = clientAt('http://example.test').create(UsersAPI)
    const getUser = api.getUser

    expect(() => getUser('1')).toThrow(ErrFetchyClientNotBuilt)
    expect(() => UsersAPI.prototype.getUser.call({}, '1')).toThrow(ErrFetchyClientNotBuilt)
  })

  it('runs the operation of the client a method is called on', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const first = new TestTransportFactory()
    const second = new TestTransportFactory()
    const firstAPI = clientAt('http://first.test', first).create(UsersAPI)
    const secondAPI = clientAt('http://second.test', second).create(UsersAPI)
    second.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    await firstAPI.getUser.call(secondAPI, '1')

    expect(first.transports[0].lastRequest).toBeNull()
    expect(second.transports[0].lastRequest?.url).toBe('http://second.test/users/1')
  })

  // A field operation is bound to its client, as an arrow-function field is bound to its instance.
  it('binds a field operation to its client, so it works destructured and each client has its own', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser!: (id: string) => Promise<User>
    }

    const first = new TestTransportFactory()
    const second = new TestTransportFactory()
    const firstAPI = clientAt('http://first.test', first).create(UsersAPI)
    const secondAPI = clientAt('http://second.test', second).create(UsersAPI)
    first.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))
    second.transports[0].willRespond(fakeJSONResponse(200, { id: '2', name: 'Grace' }))

    const { getUser: firstGetUser } = firstAPI
    const { getUser: secondGetUser } = secondAPI
    await firstGetUser('1')
    await secondGetUser('2')

    expect(first.transports[0].sendCount).toBe(1)
    expect(first.transports[0].lastRequest?.url).toBe('http://first.test/users/1')
    expect(second.transports[0].sendCount).toBe(1)
    expect(second.transports[0].lastRequest?.url).toBe('http://second.test/users/2')
    expect(firstAPI.getUser).not.toBe(secondAPI.getUser)
  })

  // `create()` wires the client once its constructor has returned, so the constructor cannot call an operation yet.
  it('throws ErrFetchyClientNotBuilt for an operation called from the constructor', () => {
    @API('/users')
    class UsersAPI {
      constructor() {
        void this.ping()
      }

      @GET('/ping')
      ping(): Promise<unknown> {
        return noop()
      }
    }

    expect(() => clientAt('http://example.test').create(UsersAPI)).toThrow(ErrFetchyClientNotBuilt)
  })

  // di's AOP weave hands out a proxy that runs a method with the proxy as `this` and forwards every other read to the
  // client, receiver included. The operation has to reach its client through it.
  it('dispatches through a proxy that forwards reads to the client, as di AOP weaving does', async () => {
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = clientAt('http://example.test', transportFactory).create(UsersAPI)
    const woven = new Proxy(api, { get: (target, key, receiver) => Reflect.get(target, key, receiver) })
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    await expect(woven.getUser('1')).resolves.toEqual({ id: '1', name: 'Ada' })
  })

  // A class decorator may return a replacement class. The replacement is what the module exports and what `create()`
  // receives, and today's emitters give it the metadata the members wrote.
  it('builds a class replaced by a class decorator listed above @API()', async () => {
    function traced<C extends new (...args: any[]) => object>(Target: C, _context: ClassDecoratorContext<C>): C {
      return class extends Target {
        readonly traced = true
      }
    }

    @traced
    @API('/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<User> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = clientAt('http://example.test', transportFactory).create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    await expect(api.getUser('1')).resolves.toEqual({ id: '1', name: 'Ada' })
    expect((api as UsersAPI & { traced?: boolean }).traced).toBe(true)
  })

  it('lets the TypeError through when the class freezes its instances', () => {
    @API('/users')
    class Frozen {
      constructor() {
        Object.freeze(this)
      }

      @GET('/x')
      x(): Promise<unknown> {
        return noop()
      }
    }

    expect(() => clientAt('http://example.test').create(Frozen)).toThrow(TypeError)
  })
})

describe('Fetchy.close()', () => {
  function closingTransport(onClose: () => void): Transport {
    return {
      send: () => Promise.reject(new Error('no request expected')),
      close: () => {
        onClose()
        return Promise.resolve()
      },
    }
  }

  // A transport that owns connections, such as undici's pool, has to be told when the application is done with them,
  // and a shutdown path that closes twice must not close twice.
  it('closes the transport once, however many times it is called', async () => {
    let closes = 0
    const client = newClient()
      .baseURL('http://example.test')
      .transportFactory({ provide: () => closingTransport(() => closes++) })
      .build()

    const first = client.close()
    const second = client.close()
    await first

    expect(second).toBe(first)
    expect(closes).toBe(1)
  })

  it('resolves when the transport has nothing to release', async () => {
    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    await expect(client.close()).resolves.toBeUndefined()
  })

  // `await using client = newClient()...build()` calls this when the block ends.
  it('closes the transport through Symbol.asyncDispose', async () => {
    let closes = 0
    const client = newClient()
      .baseURL('http://example.test')
      .transportFactory({ provide: () => closingTransport(() => closes++) })
      .build()

    await client[Symbol.asyncDispose]()

    expect(closes).toBe(1)
  })

  // An authenticator wraps what operations send through, not what the client owns: the transport's connections still
  // have to be released.
  it('closes the transport when an authenticator is set', async () => {
    let closes = 0
    const client = newClient()
      .baseURL('http://example.test')
      .transportFactory({ provide: () => closingTransport(() => closes++) })
      .authenticator({ authenticate: () => Promise.resolve(null) })
      .build()

    await client.close()

    expect(closes).toBe(1)
  })
})

// Each is refused when the client is built, before any call: the request it describes cannot reach a server intact.
describe('the validation of a multipart operation', () => {
  function create(TargetAPI: new () => object): () => unknown {
    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    return () => client.create(TargetAPI)
  }

  it('refuses a Part() without @Multipart()', () => {
    @API()
    class Invalid {
      @POST('/x')
      @Params([Part('file')])
      bad(_file: Blob): Promise<unknown> {
        return noop()
      }
    }

    expect(create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": @Part() requires @Multipart() on the method or class',
    )
  })

  it('refuses @Body() and Part() on one method', () => {
    @API()
    class Invalid {
      @POST('/x')
      @Multipart()
      @Params([Body(), Part('file')])
      bad(_body: unknown, _file: Blob): Promise<unknown> {
        return noop()
      }
    }

    expect(create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": @Body() and @Part() cannot be used on the same method',
    )
  })

  // A method cannot opt out of the encoding its class sets, so the two conflict wherever each one is declared.
  it('refuses @Multipart() and @FormURLEncoded() on one method, or one of them from its class', () => {
    @API()
    class OnMethod {
      @POST('/x')
      @Multipart()
      @FormURLEncoded()
      bad(): Promise<unknown> {
        return noop()
      }
    }

    @API()
    @FormURLEncoded()
    class FromClass {
      @POST('/x')
      @Multipart()
      bad(): Promise<unknown> {
        return noop()
      }
    }

    const reason =
      '@Multipart() and @FormURLEncoded() cannot both apply to one method, whether set on the method or its class'

    expect(create(OnMethod)).toThrow(`Invalid route configuration for method "OnMethod.bad": ${reason}`)
    expect(create(FromClass)).toThrow(`Invalid route configuration for method "FromClass.bad": ${reason}`)
  })

  // A part is a body like any other: fetch refuses a GET that has one, and undici would send it.
  it('refuses a Part() on a GET', () => {
    @API()
    class Invalid {
      @GET('/x')
      @Multipart()
      @Params([Part('file')])
      bad(_file: Blob): Promise<unknown> {
        return noop()
      }
    }

    expect(create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": GET requests cannot have a body',
    )
  })

  // A body that is always multipart goes out under the boundary and the length the transport encodes it with, so a
  // content-type or content-length argument would be dropped on every call. Refused when the client is built, it cannot
  // go unnoticed.
  it.each(['Content-Type', 'Content-Length'])(
    'refuses a %s Header() with Part() parameters, however it is spelled',
    header => {
      @API()
      class Invalid {
        @POST('/x')
        @Multipart()
        @Params([Part('file'), Header(header)])
        bad(_file: Blob, _value: string): Promise<unknown> {
          return noop()
        }
      }

      expect(create(Invalid)).toThrow(
        `Invalid route configuration for method "Invalid.bad": @Header("${header}") cannot be used on a multipart body: the transport sets content-type and content-length when it encodes the parts`,
      )
    },
  )

  it('refuses a content-type Header() with a @Body() that MultipartRequestBodyConverter converts, flag or not', () => {
    @API()
    class Invalid {
      @POST('/x')
      @UseRequestBodyConverter(MultipartRequestBodyConverter)
      @Params([Body(), Header('content-type')])
      bad(_body: unknown, _contentType: string): Promise<unknown> {
        return noop()
      }
    }

    expect(create(Invalid)).toThrow(
      'Invalid route configuration for method "Invalid.bad": @Header("content-type") cannot be used on a multipart body',
    )
  })

  // The converter listed above @Multipart() decides what the body is, and may well send it under a type of its own.
  it('allows a content-type Header() where another converter decides the body', () => {
    @API()
    class Valid {
      @POST('/x')
      @UseRequestBodyConverter(JSONRequestBodyConverter)
      @Multipart()
      @Params([Body(), Header('content-type')])
      send(_body: unknown, _contentType: string): Promise<unknown> {
        return noop()
      }
    }

    expect(create(Valid)).not.toThrow()
  })

  // A class-level @Multipart() reaches every operation, a bodiless GET included, which has no boundary to protect.
  it('allows a content-type Header() on an operation with no body', () => {
    @API()
    @Multipart()
    class Valid {
      @GET('/x')
      @Params([Header('content-type')])
      read(_contentType: string): Promise<unknown> {
        return noop()
      }
    }

    expect(create(Valid)).not.toThrow()
  })
})
