import { describe, expect, it } from 'vitest'

import { newClient } from '../client_builder.js'
import { Accept } from '../decorators/accept.js'
import { API } from '../decorators/api.js'
import { HeaderMap } from '../decorators/header_map.js'
import { Params } from '../decorators/params.js'
import { Param } from '../decorators/params/param.js'
import { GET, POST } from '../decorators/verbs.js'
import { noop } from '../noop.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

// A client of `TargetAPI` whose transport answers `responses` calls. `offered` lists the name of every operation the
// client was built with, in the order it offered them to a call-adapter factory, which declines each.
function clientOf<T extends object>(TargetAPI: new () => T, responses = 1) {
  const transportFactory = new TestTransportFactory()
  const offered: string[] = []
  const api = newClient()
    .baseURL('http://example.test')
    .transportFactory(transportFactory)
    .addCallAdapterFactory({
      provide(spec) {
        offered.push(spec.name)
        return null
      },
    })
    .build()
    .create(TargetAPI)
  const transport = transportFactory.transports[0]

  for (let i = 0; i < responses; i++) {
    transport.willRespond(fakeJSONResponse(200, {}))
  }

  return { api, transport, offered }
}

describe('the operations a client serves', () => {
  // Every class keeps its own configuration, even for one member name.
  it('never shares an operation between two independent classes', async () => {
    @API('/readers')
    class Readers {
      @GET('/{id}')
      @Params([Param('id')])
      get(_id: string): Promise<unknown> {
        return noop()
      }
    }

    @API('/writers')
    class Writers {
      @POST('/{id}')
      @Params([Param('id')])
      get(_id: string): Promise<unknown> {
        return noop()
      }

      @GET('/all')
      all(): Promise<unknown> {
        return noop()
      }
    }

    const readers = clientOf(Readers)
    const writers = clientOf(Writers, 2)

    await readers.api.get('1')
    await writers.api.get('2')

    expect(readers.offered).toEqual(['get'])
    expect(writers.offered).toEqual(['get', 'all'])
    expect([readers.transport.lastRequest?.method, readers.transport.lastRequest?.url]).toEqual([
      'GET',
      'http://example.test/readers/1',
    ])
    expect([writers.transport.lastRequest?.method, writers.transport.lastRequest?.url]).toEqual([
      'POST',
      'http://example.test/writers/2',
    ])
  })

  // Each decorator adds to the operation or the class it sits on, whichever runs first.
  it('builds one operation from every decorator stacked on one member', async () => {
    @API()
    class UsersAPI {
      @Accept('text/plain')
      @GET('/users/{id}')
      @HeaderMap({ 'x-trace': '1' })
      @Params([Param('id')])
      get(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport, offered } = clientOf(UsersAPI)
    await api.get('7')

    expect(offered).toEqual(['get'])
    expect(transport.lastRequest?.url).toBe('http://example.test/users/7')
    expect(transport.lastRequest?.headers.record).toEqual({ accept: 'text/plain', 'x-trace': '1' })
  })

  it('applies stacked class decorators to one class configuration, the one applied last winning', async () => {
    @API('/second')
    @HeaderMap({ 'x-trace': '1' })
    @API('/first')
    class UsersAPI {
      @GET('/x')
      get(): Promise<unknown> {
        return noop()
      }
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.get()

    expect(transport.lastRequest?.url).toBe('http://example.test/second/x')
    expect(transport.lastRequest?.headers.get('x-trace')).toBe('1')
  })

  it('serves the operations of the classes around one whose own metadata is not an object', async () => {
    @API('/users')
    class Base {
      @GET('/a')
      a(): Promise<unknown> {
        return noop()
      }
    }

    class Child extends Base {}
    Object.defineProperty(Child, Symbol.metadata, { value: null, configurable: true })

    const { api, transport, offered } = clientOf(Child)
    await api.a()

    expect(offered).toEqual(['a'])
    expect(transport.lastRequest?.url).toBe('http://example.test/users/a')
  })

  // A mixin that copies a class's statics copies its metadata too, which would serve the same operations twice.
  it('serves an operation once when two classes own the same metadata object', async () => {
    @API('/users')
    class Base {
      @GET('/a')
      a(): Promise<unknown> {
        return noop()
      }
    }

    class Copy extends Base {}
    Object.defineProperty(Copy, Symbol.metadata, { value: Base[Symbol.metadata], configurable: true })

    const { api, transport, offered } = clientOf(Copy)
    await api.a()

    expect(offered).toEqual(['a'])
    expect(transport.lastRequest?.url).toBe('http://example.test/users/a')
  })
})
