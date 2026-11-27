import { describe, expect, it, vi } from 'vitest'

import { CallbackCallAdapterFactory } from '../callback/index.js'
import { newClient } from '../client_builder.js'
import { API } from '../decorators/api.js'
import { Callback } from '../decorators/callback.js'
import { Params } from '../decorators/params.js'
import { Param } from '../decorators/params/param.js'
import { GET } from '../decorators/verbs.js'
import { ErrFetchyClientNotBuilt, ErrFetchyHTTP, ErrFetchyMissingCallbackArgument } from '../errors.js'
import { noop } from '../noop.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

interface User {
  id: string
  name: string
}

type UserCallback = (error: Error | null, user: User | null) => void

function buildClient(transportFactory: TestTransportFactory) {
  @API('/users')
  class UsersAPI {
    @GET('/{id}')
    @Callback()
    @Params([Param('id')])
    getUser(_id: string, _callback: UserCallback): void {
      return noop()
    }

    @GET('/{id}')
    @Callback()
    @Params([Param('id')])
    getUserField!: (id: string, callback: UserCallback) => void
  }

  const client = newClient()
    .baseURL('http://example.test')
    .transportFactory(transportFactory)
    .addCallAdapterFactory(new CallbackCallAdapterFactory())
    .build()

  return client.create(UsersAPI)
}

describe('@Callback() / CallbackCallAdapterFactory', () => {
  // The factory adapts only what carries @Callback(): the client's other operations keep returning a promise.
  it('leaves an operation without @Callback() returning a promise', async () => {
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
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addCallAdapterFactory(new CallbackCallAdapterFactory())
      .build()
      .create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    await expect(api.getUser('1')).resolves.toEqual({ id: '1', name: 'Ada' })
  })

  it('resolves via the callback instead of a Promise', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    let returned: unknown = 'not called'
    const result = await new Promise<[Error | null, User | null]>(resolve => {
      returned = api.getUser('1', (error, user) => resolve([error, user]))
    })

    expect(returned).toBeUndefined()
    expect(result).toEqual([null, { id: '1', name: 'Ada' }])
  })

  it('calls the callback with an ErrFetchyHTTP on a non-ok response', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(404, { message: 'not found' }, 'Not Found'))

    const [error, user] = await new Promise<[Error | null, User | null]>(resolve => {
      api.getUser('404', (err, data) => resolve([err, data]))
    })

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect(user).toBeNull()
  })

  it('throws ErrFetchyMissingCallbackArgument when called without a trailing function', () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(transportFactory)

    expect(() => (api.getUser as (id: string) => void)('1')).toThrow(ErrFetchyMissingCallbackArgument)
  })

  it('invokes a throwing callback exactly once, and leaves its error unhandled', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    const boom = new Error('boom')
    const throwingCallback = vi.fn<UserCallback>(() => {
      throw boom
    })

    let onUnhandled!: (reason: unknown) => void
    const unhandled = new Promise<unknown>(resolve => {
      onUnhandled = resolve
      process.on('unhandledRejection', onUnhandled)
    })

    try {
      api.getUser('1', throwingCallback)

      expect(await unhandled).toBe(boom)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    expect(throwingCallback).toHaveBeenCalledTimes(1)
  })

  // `util.promisify(api.getUser)` and the like hand a method on without its client. The adapter cannot make up for it:
  // there is no client to send through, and the call says so instead of calling back with nothing.
  it('throws ErrFetchyClientNotBuilt for a callback method called detached from its client', () => {
    const callback = vi.fn()
    const api = buildClient(new TestTransportFactory())
    const getUser = api.getUser

    expect(() => getUser('1', callback)).toThrow(ErrFetchyClientNotBuilt)
    expect(callback).not.toHaveBeenCalled()
  })

  it('works identically for a field-declared operation', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    const calls: [Error | null, User | null][] = []
    const called = new Promise<void>(resolve => {
      api.getUserField('1', (error, user) => {
        calls.push([error, user])
        resolve()
      })
    })

    await called

    expect(calls).toEqual([[null, { id: '1', name: 'Ada' }]])
  })
})
