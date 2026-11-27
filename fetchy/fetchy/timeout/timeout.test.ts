import { type Duration, Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CallbackCallAdapterFactory } from '../callback/index.js'
import { type FetchyBuilder, newClient } from '../client_builder.js'
import { API, Callback, GET, Param, Params, RawResponse, Signal } from '../decorators/index.js'
import { ErrFetchyHTTP, ErrFetchyInvalidDecoratorTarget } from '../errors.js'
import type { FetchyResponse } from '../response.js'
import { Retry, RetryInterceptor } from '../retry/index.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'
import { ErrFetchyInvalidTimeout, Timeout } from './index.js'

@API('/items')
class ItemsAPI {
  @GET('/{id}')
  @Params([Param('id'), Signal()])
  get!: (id: string, signal?: AbortSignal | null) => Promise<unknown>
}

function client<T extends object>(TargetAPI: new () => T, configure: (b: FetchyBuilder) => FetchyBuilder = b => b) {
  const factory = new TestTransportFactory()
  const api = configure(newClient().baseURL('http://example.test').transportFactory(factory)).build().create(TargetAPI)
  return { api, transport: factory.transports[0] }
}

// Records when a call settles, so a test can tell a call still running from one that ended.
function track(call: Promise<unknown>) {
  const state = { settled: false, error: undefined as unknown }
  call.then(
    () => {
      state.settled = true
    },
    error => {
      state.settled = true
      state.error = error
    },
  )
  return state
}

async function expectTimeoutAt(call: Promise<unknown>, at: Duration) {
  const state = track(call)

  await vi.advanceTimersByTimeAsync(at - Millisecond)
  expect(state.settled).toBe(false)

  await vi.advanceTimersByTimeAsync(Millisecond)
  expect(state.settled).toBe(true)
  expect(state.error).toMatchObject({ name: 'TimeoutError' })

  return state
}

const INVALID_TIMEOUT = expect.objectContaining({
  name: 'ErrFetchyInvalidTimeout',
  code: 'ERR_FETCHY_INVALID_TIMEOUT',
})

const INVALID_TIMEOUTS = [0, -1, NaN, Infinity, 2_147_483_648 * Millisecond]

describe('timeout', () => {
  beforeEach(() => {
    // `performance` too: a retry compares it with the call's deadline.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  })

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync()
    vi.useRealTimers()
  })

  it('aborts a call after 10 seconds when nothing sets a timeout', async () => {
    const { api, transport } = client(ItemsAPI)
    transport.willHang()

    const state = await expectTimeoutAt(api.get('1'), 10 * Second)

    expect(state.error).toMatchObject({ message: 'Cannot complete "ItemsAPI.get": it did not finish within 10s' })
    expect(transport.lastRequest!.signal!.aborted).toBe(true)
  })

  it('aborts at the timeout FetchyBuilder.timeout() sets instead of the default', async () => {
    const { api, transport } = client(ItemsAPI, b => b.timeout(2 * Second))
    transport.willHang()

    await expectTimeoutAt(api.get('1'), 2 * Second)
  })

  it('lets a class @Timeout replace the builder timeout', async () => {
    @API('/items')
    @Timeout(1 * Second)
    class ClassTimeoutAPI {
      @GET('/{id}')
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    const { api, transport } = client(ClassTimeoutAPI, b => b.timeout(5 * Second))
    transport.willHang()

    await expectTimeoutAt(api.get('1'), 1 * Second)
  })

  it('lets a method @Timeout replace its class @Timeout', async () => {
    @API('/items')
    @Timeout(1 * Second)
    class MethodTimeoutAPI {
      @GET('/{id}')
      @Timeout(3 * Second)
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    const { api, transport } = client(MethodTimeoutAPI)
    transport.willHang()

    await expectTimeoutAt(api.get('1'), 3 * Second)
  })

  it("lets a subclass @Timeout replace its base class's for an inherited operation", async () => {
    @API('/items')
    @Timeout(1 * Second)
    class BaseAPI {
      @GET('/{id}')
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    @Timeout(3 * Second)
    class SubAPI extends BaseAPI {}

    const { api, transport } = client(SubAPI)
    transport.willHang()

    await expectTimeoutAt(api.get('1'), 3 * Second)
  })

  it('ends a call at the client timeout while its signal argument has not aborted', async () => {
    const { api, transport } = client(ItemsAPI, b => b.timeout(5 * Second))
    transport.willHang()
    const controller = new AbortController()

    await expectTimeoutAt(api.get('1', controller.signal), 5 * Second)
  })

  it('ends a call with the reason of a signal argument that aborts before the timeout', async () => {
    const { api, transport } = client(ItemsAPI)
    transport.willHang()
    const controller = new AbortController()
    const reason = new Error('caller stopped waiting')
    const call = api.get('1', controller.signal)
    const rejected = expect(call).rejects.toBe(reason)

    await vi.advanceTimersByTimeAsync(1 * Second)
    controller.abort(reason)

    await rejected
  })

  it('still applies the timeout when the signal argument is null', async () => {
    const { api, transport } = client(ItemsAPI)
    transport.willHang()

    await expectTimeoutAt(api.get('1', null), 10 * Second)
  })

  // A wait the call has no time left for would only end it with TimeoutError, hiding what the server answered.
  it('stops before a retry wait that would outlast the call and rejects with the last 503', async () => {
    @API('/items')
    class RetryingAPI {
      @GET('/{id}')
      @Retry({ maxAttempts: 5, backoff: 1 * Second })
      @Timeout(2_500 * Millisecond)
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    const { api, transport } = client(RetryingAPI, b => b.addInterceptor(RetryInterceptor.INSTANCE))

    for (let i = 0; i < 5; i++) {
      transport.willRespond(new Response('busy', { status: 503 }))
    }

    const state = track(api.get('1'))

    await vi.advanceTimersByTimeAsync(2 * Second - Millisecond)
    expect(state.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(Millisecond)
    expect(state.settled).toBe(true)
    expect(state.error).toBeInstanceOf(ErrFetchyHTTP)
    expect((state.error as ErrFetchyHTTP).status).toBe(503)
    expect(transport.sendCount).toBe(3)
  })

  it('bounds the whole call, a retry that hangs included', async () => {
    @API('/items')
    class RetryingAPI {
      @GET('/{id}')
      @Retry({ maxAttempts: 5, backoff: 1 * Second })
      @Timeout(2_500 * Millisecond)
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    const { api, transport } = client(RetryingAPI, b => b.addInterceptor(RetryInterceptor.INSTANCE))
    transport.willRespond(new Response('busy', { status: 503 })).willHang()

    await expectTimeoutAt(api.get('1'), 2_500 * Millisecond)
    expect(transport.sendCount).toBe(2)
  })

  it('bounds reading and converting the response body', async () => {
    const { api, transport } = client(ItemsAPI)
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller
      },
    })
    transport.willRespond(new Response(stream, { headers: { 'content-type': 'application/json' } }))
    const call = api.get('1')

    // The body fails once the call's signal aborts, as fetch's and undici's do.
    await vi.advanceTimersByTimeAsync(0)
    const signal = transport.lastRequest!.signal!
    signal.addEventListener('abort', () => body.error(signal.reason), { once: true })

    await expectTimeoutAt(call, 10 * Second)
  })

  it("bounds an authenticator's follow-up", async () => {
    const { api, transport } = client(ItemsAPI, b =>
      b.authenticator({ authenticate: request => Promise.resolve(request.clone()) }),
    )
    transport.willRespond(new Response(null, { status: 401 })).willHang()

    await expectTimeoutAt(api.get('1'), 10 * Second)
    expect(transport.sendCount).toBe(2)
  })

  it('honours the largest timeout a timer can hold without firing early', async () => {
    const { api, transport } = client(ItemsAPI, b => b.timeout(2_147_483_647 * Millisecond))
    transport.willHang()
    const state = track(api.get('1'))

    await vi.advanceTimersByTimeAsync(1 * Second)

    expect(state.settled).toBe(false)
  })

  it('leaves no timer behind once a call settles', async () => {
    const { api, transport } = client(ItemsAPI)
    transport.willRespond(fakeJSONResponse(200, {}))

    await api.get('1')
    expect(vi.getTimerCount()).toBe(0)

    transport.willFail(new Error('boom'))

    await expect(api.get('1')).rejects.toThrow()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not bound a raw response body read after the call returns', async () => {
    @API('/items')
    class RawAPI {
      @GET('/')
      @RawResponse()
      get!: () => Promise<FetchyResponse>
    }

    const { api, transport } = client(RawAPI)
    transport.willRespond(new Response('late'))

    const response = await api.get()
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(transport.lastRequest!.signal!.aborted).toBe(false)
    await expect(response.text()).resolves.toBe('late')
  })

  it('calls back with a TimeoutError on a @Callback() operation', async () => {
    @API('/items')
    class CallbackAPI {
      @GET('/{id}')
      @Callback()
      @Params([Param('id')])
      get!: (id: string, cb: (error: Error | null, value: unknown) => void) => void
    }

    const { api, transport } = client(CallbackAPI, b => b.addCallAdapterFactory(new CallbackCallAdapterFactory()))
    transport.willHang()
    const cb = vi.fn()

    api.get('1', cb)
    await vi.advanceTimersByTimeAsync(10 * Second)
    await vi.advanceTimersByTimeAsync(0)

    expect(cb).toHaveBeenCalledOnce()
    expect(cb.mock.calls[0][0]).toMatchObject({ name: 'TimeoutError' })
  })

  it.each(INVALID_TIMEOUTS)('refuses @Timeout(%s) where the class is declared', value => {
    expect(() => {
      @Timeout(value)
      class Declared {}

      return Declared
    }).toThrow(ErrFetchyInvalidTimeout)
    expect(() => Timeout(value)).toThrow(INVALID_TIMEOUT)
  })

  it.each(INVALID_TIMEOUTS)('refuses FetchyBuilder.timeout(%s) when the client is built', value => {
    expect(() => newClient().timeout(value).build()).toThrow(INVALID_TIMEOUT)
  })

  it('refuses @Timeout on a static method', () => {
    expect(() => {
      class Declared {
        @Timeout(1 * Second)
        static get(): void {}
      }

      return Declared
    }).toThrow(ErrFetchyInvalidDecoratorTarget)
  })
})
