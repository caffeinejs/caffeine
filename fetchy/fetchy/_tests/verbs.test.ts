import { describe, expect, it } from 'vitest'

import { newClient } from '../client_builder.js'
import { API } from '../decorators/api.js'
import { Callback } from '../decorators/callback.js'
import { HeaderMap } from '../decorators/header_map.js'
import { Params } from '../decorators/params.js'
import { Param } from '../decorators/params/param.js'
import { RawResponse } from '../decorators/raw_response.js'
import { DELETE, GET, HEAD, HTTP, OPTIONS, PATCH, POST, PUT } from '../decorators/verbs.js'
import {
  ErrFetchyClientNotBuilt,
  ErrFetchyInvalidDecoratorTarget,
  ErrFetchyInvalidRoute,
  ErrFetchyMissingAPIDecorator,
} from '../errors.js'
import { noop } from '../noop.js'
import { NoRetry } from '../retry/index.js'
import { TestTransportFactory } from '../transport.testkit.js'

// A client of `TargetAPI` whose transport answers `responses` calls with an empty 204, and records each request.
function clientOf<T extends object>(TargetAPI: new () => T, responses = 1) {
  const transportFactory = new TestTransportFactory()
  const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(TargetAPI)
  const transport = transportFactory.transports[0]

  for (let i = 0; i < responses; i++) {
    transport.willRespond(new Response(null, { status: 204 }))
  }

  return { api, transport }
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }

  return undefined
}

describe('verb decorators', () => {
  it('sends the verb and path of each method-declared operation', async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      list(): Promise<unknown> {
        return noop()
      }

      @POST('/users')
      create(): Promise<unknown> {
        return noop()
      }

      @PUT('/users/{id}')
      @Params([Param('id')])
      update(_id: string): Promise<unknown> {
        return noop()
      }

      @DELETE('/users/{id}')
      @Params([Param('id')])
      remove(_id: string): Promise<unknown> {
        return noop()
      }

      @PATCH('/users/{id}')
      @Params([Param('id')])
      patch(_id: string): Promise<unknown> {
        return noop()
      }

      @HEAD('/users')
      head(): Promise<unknown> {
        return noop()
      }

      @OPTIONS('/users')
      options(): Promise<unknown> {
        return noop()
      }

      @HTTP('get', '/users/custom')
      custom(): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI, 8)
    const calls: [() => Promise<unknown>, string, string][] = [
      [() => api.list(), 'GET', 'http://example.test/users'],
      [() => api.create(), 'POST', 'http://example.test/users'],
      [() => api.update('1'), 'PUT', 'http://example.test/users/1'],
      [() => api.remove('2'), 'DELETE', 'http://example.test/users/2'],
      [() => api.patch('3'), 'PATCH', 'http://example.test/users/3'],
      [() => api.head(), 'HEAD', 'http://example.test/users'],
      [() => api.options(), 'OPTIONS', 'http://example.test/users'],
      [() => api.custom(), 'GET', 'http://example.test/users/custom'],
    ]

    for (const [call, method, url] of calls) {
      await call()

      expect([transport.lastRequest?.method, transport.lastRequest?.url]).toEqual([method, url])
    }
  })

  it('throws ErrFetchyClientNotBuilt when a decorated method is called without create()', () => {
    class UsersAPI {
      @GET('/users')
      list(): Promise<unknown> {
        return noop()
      }
    }

    const error = thrownBy(() => new UsersAPI().list())

    expect(error).toBeInstanceOf(ErrFetchyClientNotBuilt)
    expect((error as ErrFetchyClientNotBuilt).message.split('\n')[0]).toBe(
      'Cannot call "list": "this" is not a client built by FetchyClient.create() that includes it',
    )
  })

  it('sends the verb and path of each field-declared operation', async () => {
    @API()
    class UsersAPI {
      @GET('/users')
      list!: () => Promise<unknown>

      @POST('/users')
      create!: () => Promise<unknown>
    }

    const { api, transport } = clientOf(UsersAPI, 2)

    await api.list()
    expect([transport.lastRequest?.method, transport.lastRequest?.url]).toEqual(['GET', 'http://example.test/users'])

    await api.create()
    expect([transport.lastRequest?.method, transport.lastRequest?.url]).toEqual(['POST', 'http://example.test/users'])
  })

  it('throws ErrFetchyClientNotBuilt when a field-declared operation is called without create()', () => {
    class UsersAPI {
      @GET('/users')
      list!: () => Promise<unknown>
    }

    const error = thrownBy(() => new UsersAPI().list())

    expect(error).toBeInstanceOf(ErrFetchyClientNotBuilt)
    expect((error as ErrFetchyClientNotBuilt).message.split('\n')[0]).toBe(
      'Cannot call "list": "this" is not a client built by FetchyClient.create() that includes it',
    )
  })

  // Two verbs on one member describe two different requests. The verb applied last used to win in silence, so the
  // other request the author wrote never happened.
  it('rejects a second HTTP verb on the same member when the class is defined', () => {
    expect(
      () =>
        class {
          @GET('/a')
          @POST('/b')
          both(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidRoute)

    expect(
      () =>
        class {
          @HTTP('GET', '/a')
          @GET('/b')
          twice(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow('more than one HTTP verb decorator ("GET" and "GET")')
  })

  // Static and instance members share one registry, keyed by name. A static operation was served on the instance by
  // create() and threw on the class, and a static member's configuration leaked into the instance member of the same
  // name.
  it('rejects a static member, for verbs and for every other member decorator', () => {
    expect(
      () =>
        class {
          @GET('/users')
          static list(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)

    expect(
      () =>
        class {
          @HeaderMap({ 'x-trace': '1' })
          static list(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)

    expect(
      () =>
        class {
          @Params([Param('id')])
          static list(_id: string): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)
  })

  it('rejects @Callback(), @NoRetry() and @RawResponse() on a static member', () => {
    expect(
      () =>
        class {
          @Callback()
          static list(): void {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)

    expect(
      () =>
        class {
          @NoRetry()
          static list(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)

    expect(
      () =>
        class {
          @RawResponse()
          static list(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)
  })

  // The types keep @API() on classes, but plain JavaScript can put it anywhere, and it must fail there as loudly.
  it('rejects @API() on anything but a class', () => {
    expect(
      () =>
        class {
          // @ts-expect-error -- @API() decorates a class
          @API()
          list(): Promise<unknown> {
            return noop()
          }
        },
    ).toThrow(ErrFetchyInvalidDecoratorTarget)
  })

  it('@API(path) sets the class-level base path', async () => {
    @API('/api/users')
    class UsersAPI {
      @GET('/{id}')
      @Params([Param('id')])
      get(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.get('7')

    expect(transport.lastRequest?.url).toBe('http://example.test/api/users/7')
  })

  // `create()` accepts a class only when the class or a base class carries `@API()`.
  it('@API() lets create() accept the class, and other class decorators do not', () => {
    @API()
    class Marked {
      @GET('/users')
      list(): Promise<unknown> {
        return noop()
      }
    }

    @HeaderMap({ 'x-trace': 'on' })
    class Unmarked {
      @GET('/users')
      list(): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(client.create(Marked)).toBeInstanceOf(Marked)
    expect(() => client.create(Unmarked)).toThrow(ErrFetchyMissingAPIDecorator)
  })

  // The verb installs one function per method on the prototype. It has to look like the method it replaces in a stack
  // trace or a spy, and must not be usable as a constructor.
  it('installs a method wrapper named after the member, taking no declared parameters and not constructible', () => {
    const tag = Symbol('lookup')

    class UsersAPI {
      @GET('/users')
      list(_page: number): Promise<unknown> {
        return noop()
      }

      @GET('/users/lookup')
      [tag](): Promise<unknown> {
        return noop()
      }
    }

    const list = UsersAPI.prototype.list as unknown as new () => unknown

    expect(UsersAPI.prototype.list.name).toBe('list')
    expect(UsersAPI.prototype.list.length).toBe(0)
    expect(UsersAPI.prototype[tag].name).toBe('[lookup]')
    expect(() => new list()).toThrow(TypeError)
  })
})
