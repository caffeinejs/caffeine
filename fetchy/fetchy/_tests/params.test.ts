import { describe, expect, it } from 'vitest'

import { API } from '../decorators/api.js'
import { Params } from '../decorators/params.js'
import { Header } from '../decorators/params/header.js'
import { Param } from '../decorators/params/param.js'
import { Query } from '../decorators/params/query.js'
import { QueryName } from '../decorators/params/query_name.js'
import { GET } from '../decorators/verbs.js'
import { newClient } from '../fetchy_builder.js'
import { noop } from '../noop.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

// A client of `TargetAPI` whose transport answers one call and records the request it sent.
function clientOf<T extends object>(TargetAPI: new () => T) {
  const transportFactory = new TestTransportFactory()
  const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(TargetAPI)
  const transport = transportFactory.transports[0]
  transport.willRespond(fakeJSONResponse(200, {}))

  return { api, transport }
}

// Every test calls with a different value for each argument, so a descriptor bound to the wrong position shows in the
// request.
describe('@Params', () => {
  it('binds every argument to its request part, in declaration order', async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}')
      @Params([Param('id'), Query('active'), QueryName(), Header('x-trace')])
      get!: (_id: string, _active: boolean, _flag: unknown, _trace: string) => Promise<unknown>
    }

    const { api, transport } = clientOf(UsersAPI)
    await api.get('u1', true, 'verbose', 'abc')

    expect(transport.lastRequest?.url).toBe('http://example.test/users/u1?active=true&verbose')
    expect(transport.lastRequest?.headers.get('x-trace')).toBe('abc')
  })

  // Both write into one entry the registrar keeps per member, so neither has to run first.
  it('binds the same arguments whether @Params is listed below or above the verb decorator', async () => {
    @API()
    class Below {
      @GET('/x/{id}')
      @Params([Param('id'), Query('q')])
      get(_id: string, _q: string): Promise<unknown> {
        return noop()
      }
    }

    @API()
    class Above {
      @Params([Param('id'), Query('q')])
      @GET('/x/{id}')
      get(_id: string, _q: string): Promise<unknown> {
        return noop()
      }
    }

    const below = clientOf(Below)
    const above = clientOf(Above)
    await below.api.get('1', 'v')
    await above.api.get('1', 'v')

    expect(below.transport.lastRequest?.url).toBe('http://example.test/x/1?q=v')
    expect(above.transport.lastRequest?.url).toBe('http://example.test/x/1?q=v')
  })
})
