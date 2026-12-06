import { Readable } from 'node:stream'

import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { API } from '../decorators/api.js'
import { HeaderMap } from '../decorators/header_map.js'
import { Params } from '../decorators/params.js'
import { Body } from '../decorators/params/body.js'
import { Header } from '../decorators/params/header.js'
import { Param } from '../decorators/params/param.js'
import { Signal } from '../decorators/params/signal.js'
import { RawResponse } from '../decorators/raw_response.js'
import type { MethodSpec } from '../decorators/registrar/index.js'
import { UseRequestBodyConverter } from '../decorators/request_body_converter.js'
import { GET, HTTP, POST, PUT } from '../decorators/verbs.js'
import {
  ErrFetchyConnectionFailed,
  ErrFetchyConnectionLost,
  ErrFetchyHTTP,
  ErrFetchyNetwork,
  ErrFetchyTransport,
} from '../errors.js'
import { FetchTransportFactory } from '../fetch/index.js'
import { newClient } from '../fetchy_builder.js'
import { noop } from '../noop.js'
import type { FetchyRequest } from '../request.js'
import { RawRequestBodyConverter } from '../request_body_converter.js'
import { MAX_TIMER_DELAY, Timeout } from '../timeout/timeout.js'
import type { TransportFactory } from '../transport.js'
import { fakeJSONResponse, fetchFailure, TestTransportFactory, undiciFailure } from '../transport.testkit.js'
import {
  DEFAULT_RETRY_OPTIONS,
  ErrFetchyInvalidRetryOptions,
  Retry,
  NoRetry,
  RetryInterceptor,
  type RetryOptions,
  type RetryOutcome,
} from './index.js'

interface User {
  id: string
}

@API('/users')
class RetryAPI {
  @GET('/{id}')
  @Retry({ backoff: 5 * Millisecond })
  @Params([Param('id')])
  getUser(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @Params([Param('id')])
  getUserNoRetryDecorator(_id: string): Promise<User> {
    return noop()
  }

  @PUT('/{id}')
  @Retry({ backoff: 5 * Millisecond })
  @Params([Param('id'), Body()])
  putUser(_id: string, _body: unknown): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @Retry({ backoff: 5 * Millisecond, methods: ['PUT'] })
  @Params([Param('id')])
  getUserWrongMethod(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @Retry({ backoff: 5 * Millisecond, statusCodes: [404] })
  @Params([Param('id')])
  getUserWrongStatus(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @Retry({ backoff: 200 * Millisecond })
  @Params([Param('id'), Signal()])
  getUserSlow(_id: string, _signal: AbortSignal): Promise<User> {
    return noop()
  }
}

@API('/users')
@Retry({ backoff: 5 * Millisecond })
class RetryClassDefaultAPI {
  @GET('/{id}')
  @Params([Param('id')])
  getUser(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @Retry({ statusCodes: [404], backoff: 5 * Millisecond })
  @Params([Param('id')])
  overwriteDefaults(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @NoRetry()
  @Params([Param('id')])
  noRetry(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @NoRetry()
  @Params([Param('id')])
  noRetryField!: (id: string) => Promise<User>
}

function buildClient(TargetAPI: new () => object, transportFactory: TransportFactory): any {
  const client = newClient()
    .baseURL('http://example.test')
    .transportFactory(transportFactory)
    .addInterceptor(RetryInterceptor.INSTANCE)
    .build()

  return client.create(TargetAPI)
}

describe('@Retry() / @NoRetry() / RetryInterceptor', () => {
  it('retries a failing response until it succeeds, per @Retry() defaults', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport
      .willRespond(fakeJSONResponse(500, { error: true }))
      .willRespond(fakeJSONResponse(500, { error: true }))
      .willRespond(fakeJSONResponse(200, { id: '1' }))

    const result = await api.getUser('1')

    expect(result).toEqual({ id: '1' })
  })

  it('does not retry a method without @Retry()', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryAPI, transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(500, { error: true }))

    await expect(api.getUserNoRetryDecorator('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
  })

  it('resends an intact request body on a retried attempt', async () => {
    const { api, transport, sent } = retryingClient(RetryAPI)
    transport.willRespond(fakeJSONResponse(500, { error: true })).willRespond(fakeJSONResponse(200, { id: '1' }))

    const result = await api.putUser('1', { name: 'Ada' })

    expect(result).toEqual({ id: '1' })
    expect(sent.map(request => request.body)).toEqual(['{"name":"Ada"}', '{"name":"Ada"}'])
  })

  it('does not retry when the request method is not in the configured methods list', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryAPI, transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(500, { error: true }))

    await expect(api.getUserWrongMethod('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
  })

  it('does not retry when the response status is not in the configured statusCodes list', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryAPI, transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(500, { error: true }))

    await expect(api.getUserWrongStatus('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
  })

  // Cancelled as its failure arrived, the call has nothing left to wait for: it must not sit out the retry delay first.
  // A hook that logs or counts retries must not report one that an aborted call will never send.
  it('does not tell onRetry about a retry of a call already aborted', async () => {
    const retries: number[] = []

    @API('/users')
    class AbortedAPI {
      @GET('/{id}')
      @Retry({ backoff: 1 * Millisecond, onRetry: event => retries.push(event.request.attempt) })
      @Params([Param('id'), Signal()])
      getUser(_id: string, _signal: AbortSignal): Promise<User> {
        return noop()
      }
    }

    const controller = new AbortController()
    const reason = new Error('navigated away')
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory({
        provide: () => ({
          send() {
            controller.abort(reason)
            return Promise.resolve(new Response(null, { status: 503 }))
          },
        }),
      })
      .addInterceptor(RetryInterceptor.INSTANCE)
      .build()
      .create(AbortedAPI)

    await expect(api.getUser('1', controller.signal)).rejects.toBe(reason)
    expect(retries).toEqual([])
  })

  it('rejects at once when the call is aborted before its retry waits', async () => {
    @API('/users')
    class PatientAPI {
      @GET('/{id}')
      @Retry({ backoff: 60 * Second })
      @Params([Param('id'), Signal()])
      getUser(_id: string, _signal: AbortSignal): Promise<User> {
        return noop()
      }
    }

    const controller = new AbortController()
    const reason = new Error('navigated away')
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory({
        provide: () => ({
          send() {
            controller.abort(reason)
            return Promise.resolve(new Response(null, { status: 503 }))
          },
        }),
      })
      .addInterceptor(RetryInterceptor.INSTANCE)
      .build()
      .create(PatientAPI)

    await expect(api.getUser('1', controller.signal)).rejects.toBe(reason)
  })

  it('rejects and stops retrying once the request is aborted during the delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const transportFactory = new TestTransportFactory()
      const api = buildClient(RetryAPI, transportFactory)
      const transport = transportFactory.transports[0]
      transport.willRespond(fakeJSONResponse(500, { error: true })).willRespond(fakeJSONResponse(200, {}))

      const controller = new AbortController()
      const reason = new Error('aborted')
      const call = settled(api.getUserSlow('1', controller.signal))

      await vi.advanceTimersByTimeAsync(100 * Millisecond)
      expect(transport.sendCount).toBe(1)
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(0)

      expect(call.done).toBe(true)
      expect(call.error).toBe(reason)

      await vi.advanceTimersByTimeAsync(300 * Millisecond)

      expect(transport.sendCount).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('inherits the class-level @Retry() default', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryClassDefaultAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(500, { error: true })).willRespond(fakeJSONResponse(200, { id: '1' }))

    const result = await api.getUser('1')

    expect(result).toEqual({ id: '1' })
  })

  it('a method-level @Retry() fully overrides the class-level default', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryClassDefaultAPI, transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(500, { error: true }))

    await expect(api.overwriteDefaults('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
  })

  // A response being retried is thrown away. When its body cannot be cancelled, as one whose connection broke mid-body,
  // the retry still goes out: there is nothing left to free.
  it('retries a failing response whose body cannot be cancelled', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    const broken = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('socket reset'))
        },
      }),
      { status: 503 },
    )
    transport.willRespond(broken).willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.getUser('1')).resolves.toEqual({ id: '1' })
    expect(transport.sendCount).toBe(2)
  })

  it('@NoRetry() cancels the inherited class-level default', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryClassDefaultAPI, transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(500, { error: true }))

    await expect(api.noRetry('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
  })

  it('@NoRetry() cancels the class-level default for a field-declared operation too', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(RetryClassDefaultAPI, transportFactory)
    transportFactory.transports[0].willRespond(fakeJSONResponse(500, { error: true }))

    await expect(api.noRetryField('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
    expect(transportFactory.transports[0].sendCount).toBe(1)
  })

  it('shows no retry in chain.meta() of a @NoRetry() operation of a @Retry() class', async () => {
    const metas: MethodSpec[] = []
    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addInterceptor(RetryInterceptor.INSTANCE)
      .addInterceptor(chain => {
        metas.push(chain.meta())
        return chain.proceed(chain.request())
      })
      .build()
      .create(RetryClassDefaultAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1' }))

    await api.noRetry('1')

    expect(metas[0].retry).toBe(undefined)
    expect(metas[0].noRetry).toBe(true)
  })
})

@API('/users')
class NetworkRetryAPI {
  @GET('/{id}')
  @Retry({ backoff: 1 * Millisecond })
  @Params([Param('id')])
  getUser(_id: string): Promise<User> {
    return noop()
  }

  @GET('/{id}')
  @Retry({ backoff: 1 * Millisecond })
  @Params([Param('id'), Signal()])
  getUserWithSignal(_id: string, _signal: AbortSignal): Promise<User> {
    return noop()
  }

  @POST('/')
  @Retry({ backoff: 1 * Millisecond })
  @Params([Body()])
  createUser(_user: unknown): Promise<User> {
    return noop()
  }
}

describe('RetryInterceptor on network failures', () => {
  // A connection reset or refused on an idempotent request is the transient failure retrying exists for.
  it('retries a fetch failure whose cause carries a transient code, until it succeeds', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(NetworkRetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport
      .willFail(fetchFailure('ECONNRESET'))
      .willFail(fetchFailure('ECONNREFUSED'))
      .willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.getUser('1')).resolves.toEqual({ id: '1' })
    expect(transport.sendCount).toBe(3)
  })

  // An interceptor registered after this one fails below it, unwrapped: its code still names a transient failure.
  it('retries a coded error an interceptor registered after it throws', async () => {
    const transportFactory = new TestTransportFactory()
    let thrown = false
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addInterceptor(RetryInterceptor.INSTANCE)
      .addInterceptor(chain => {
        if (!thrown) {
          thrown = true
          throw undiciFailure('ECONNRESET')
        }

        return chain.proceed(chain.request())
      })
      .build()
      .create(NetworkRetryAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.getUser('1')).resolves.toEqual({ id: '1' })
    expect(transport.sendCount).toBe(1)
  })

  // Only FetchTransport's fetch promises that a TypeError is a network error: one an interceptor throws is its own bug.
  it('does not retry a TypeError without a code an interceptor registered after it throws', async () => {
    const transportFactory = new TestTransportFactory()
    const bug = new TypeError('Cannot read properties of undefined')
    let calls = 0
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addInterceptor(RetryInterceptor.INSTANCE)
      .addInterceptor(() => {
        calls++
        throw bug
      })
      .build()
      .create(NetworkRetryAPI)
    const transport = transportFactory.transports[0]

    await expect(api.getUser('1')).rejects.toBe(bug)
    expect(calls).toBe(1)
    expect(transport.sendCount).toBe(0)
  })

  it('retries an undici failure that carries the code itself', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(NetworkRetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport.willFail(undiciFailure('UND_ERR_SOCKET')).willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.getUser('1')).resolves.toEqual({ id: '1' })
    expect(transport.sendCount).toBe(2)
  })

  it('gives up after the attempt limit, with the last failure', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(NetworkRetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    const last = undiciFailure('ECONNRESET')
    transport.willFail(undiciFailure('ECONNRESET')).willFail(undiciFailure('ECONNRESET')).willFail(last)

    const error = await api.getUser('1').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyConnectionLost)
    expect((error as ErrFetchyConnectionLost).cause).toBe(last)
    expect(transport.sendCount).toBe(3)
  })

  // The caller has given up on the request, so nobody waits for another attempt.
  it('does not retry a request whose signal is aborted', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(NetworkRetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    const controller = new AbortController()
    const reason = new Error('stop')
    controller.abort(reason)
    transport.willFail(fetchFailure('ECONNRESET')).willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.getUserWithSignal('1', controller.signal)).rejects.toBe(reason)
    expect(transport.sendCount).toBe(1)
  })

  // fetch reports a refused connection, a bad port, a CORS refusal and too many redirects alike, with no code: nothing
  // says whether the request reached the server, so only a method that may go again is retried.
  it.each([
    ['retries', 'GET', 3],
    ['does not retry', 'POST', 1],
  ] as const)('%s a %s that fetch fails with a network error without a code', async (_verdict, method, sends) => {
    const failure = new TypeError('Failed to fetch')
    const stub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => Promise.reject(failure))
    const api = buildClient(NetworkRetryAPI, new FetchTransportFactory({ fetch: stub }))

    const error = await (method === 'GET' ? api.getUser('1') : api.createUser({ name: 'Ada' })).catch(
      (caught: unknown) => caught,
    )

    expect((error as ErrFetchyNetwork).constructor).toBe(ErrFetchyNetwork)
    expect((error as ErrFetchyNetwork).cause).toBe(failure)
    expect(stub).toHaveBeenCalledTimes(sends)
  })

  it('does not retry a call aborted while fetch fails', async () => {
    const controller = new AbortController()
    const reason = new Error('stop')
    const stub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => {
      controller.abort(reason)

      return Promise.reject(new TypeError('Failed to fetch'))
    })
    const api = buildClient(NetworkRetryAPI, new FetchTransportFactory({ fetch: stub }))

    await expect(api.getUserWithSignal('1', controller.signal)).rejects.toBe(reason)
    expect(stub).toHaveBeenCalledTimes(1)
  })

  // A transport of its own that fails without a code says nothing of the network: more likely a bug in it, which a
  // retry would hide.
  it('does not retry a failure without a code of a transport of its own', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(NetworkRetryAPI, transportFactory)
    const transport = transportFactory.transports[0]
    const failure = new TypeError('Failed to fetch')
    transport.willFail(failure).willRespond(fakeJSONResponse(200, { id: '1' }))

    const error = await api.getUser('1').catch((caught: unknown) => caught)

    expect((error as ErrFetchyTransport).constructor).toBe(ErrFetchyTransport)
    expect((error as ErrFetchyTransport).cause).toBe(failure)
    expect(transport.sendCount).toBe(1)
  })
})

@API('/files')
class UploadAPI {
  @PUT('/{id}')
  @Retry({ backoff: 1 * Millisecond })
  @UseRequestBodyConverter(RawRequestBodyConverter)
  @Params([Param('id'), Body()])
  upload(_id: string, _content: unknown): Promise<unknown> {
    return noop()
  }
}

const content = new TextEncoder().encode('content')

function webStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(content)
      controller.close()
    },
  })
}

describe('RetryInterceptor on a body that can be read only once', () => {
  // Every attempt shares the one body, and the first may have read it. undici then sends what is left, which is
  // nothing, and a server answers 200 to the empty PUT: the retry would empty the resource and report success.
  it.each([
    ['a web ReadableStream', webStream],
    ['a Node Readable', (): unknown => Readable.from([content])],
    [
      'an async generator',
      (): unknown =>
        (async function* () {
          yield content
        })(),
    ],
    // The form-data package's streams carry the FormData tag without being one: a FormData's methods tell them apart.
    [
      "a stream that calls itself FormData, as the form-data package's do",
      (): unknown =>
        Object.assign(Object.defineProperty(Readable.from([content]), Symbol.toStringTag, { value: 'FormData' }), {
          append(): void {},
        }),
    ],
  ])('does not retry a network failure when the body is %s', async (_kind, body) => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(UploadAPI, transportFactory)
    const transport = transportFactory.transports[0]
    const failure = undiciFailure('UND_ERR_SOCKET')
    transport.willFail(failure).willRespond(fakeJSONResponse(200, { id: '1' }))

    const error = await api.upload('1', body()).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyConnectionLost)
    expect((error as ErrFetchyConnectionLost).cause).toBe(failure)
    expect(transport.sendCount).toBe(1)
  })

  it('does not retry a failing response when the body is a stream', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(UploadAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(500, { error: true })).willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.upload('1', webStream())).rejects.toBeInstanceOf(ErrFetchyHTTP)
    expect(transport.sendCount).toBe(1)
  })

  // Bytes held in memory are sent whole on every attempt, so they stay as retryable as a string.
  it('still retries a body held in memory', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(UploadAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport.willFail(undiciFailure('UND_ERR_SOCKET')).willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.upload('1', content)).resolves.toEqual({ id: '1' })
    expect(transport.sendCount).toBe(2)
    expect(transport.lastRequest?.body).toBe(content)
  })
})

@API('/users')
class AttemptsAPI {
  @GET('/{id}')
  @Retry({ backoff: Second })
  @Params([Param('id')])
  getUser!: (id: string) => Promise<User>

  @GET('/{id}')
  @Retry({ maxAttempts: 2, backoff: 1 * Millisecond })
  @Params([Param('id')])
  getUserTwice!: (id: string) => Promise<User>
}

describe('RetryInterceptor on the attempts it makes', () => {
  // The delay spaces attempts out so that a struggling server can recover: the retry does not go out a moment sooner.
  it('sends the next attempt once the delay has elapsed, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const transportFactory = new TestTransportFactory()
      const api = buildClient(AttemptsAPI, transportFactory)
      const transport = transportFactory.transports[0]
      transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(200, { id: '1' }))

      const call = api.getUser('1')

      await vi.advanceTimersByTimeAsync(999)
      expect(transport.sendCount).toBe(1)

      await vi.advanceTimersByTimeAsync(1)
      await expect(call).resolves.toEqual({ id: '1' })
      expect(transport.sendCount).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  // Past the limit the call fails with the answer to its last attempt, so the caller sees what the server said.
  it('gives up after the attempt limit on a status, with the last response', async () => {
    const transportFactory = new TestTransportFactory()
    const api = buildClient(AttemptsAPI, transportFactory)
    const transport = transportFactory.transports[0]
    transport
      .willRespond(fakeJSONResponse(503, { attempt: 1 }))
      .willRespond(fakeJSONResponse(503, { attempt: 2 }))
      .willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.getUserTwice('1')).rejects.toMatchObject({
      name: 'ErrFetchyHTTP',
      status: 503,
      body: { attempt: 2 },
    })
    expect(transport.sendCount).toBe(2)
  })

  // @Retry() only declares the policy; RetryInterceptor carries it out. Without it the retry would silently not happen.
  it('refuses at create() a @Retry() operation on a client without RetryInterceptor', () => {
    const client = newClient().baseURL('http://example.test').transportFactory(new TestTransportFactory()).build()

    expect(() => client.create(AttemptsAPI)).toThrow(
      expect.objectContaining({
        name: 'ErrFetchyRetryNotInstalled',
        code: 'ERR_FETCHY_RETRY_NOT_INSTALLED',
        message: expect.stringMatching(
          /^Cannot create "AttemptsAPI\.getUser": it has @Retry\(\) but the client has no RetryInterceptor\n/,
        ),
      }),
    )
  })

  it('lets a @NoRetry() operation of a @Retry() class run on a client without RetryInterceptor', async () => {
    @API('/users')
    @Retry()
    class NoRetryUsersAPI {
      @GET('/{id}')
      @NoRetry()
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .build()
      .create(NoRetryUsersAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(503, {}))

    await expect(api.get('1')).rejects.toBeInstanceOf(ErrFetchyHTTP)
    expect(transport.sendCount).toBe(1)
  })

  // An attempt bounded by the whole call's timeout or more could never be retried.
  it('refuses at create() an attemptTimeout not shorter than the call timeout', () => {
    @API('/users')
    class SlowAttemptsAPI {
      @GET('/{id}')
      @Retry({ attemptTimeout: 10 * Second })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const client = newClient()
      .baseURL('http://example.test')
      .transportFactory(new TestTransportFactory())
      .addInterceptor(RetryInterceptor.INSTANCE)
      .build()

    expect(() => client.create(SlowAttemptsAPI)).toThrow(
      expect.objectContaining({
        code: 'ERR_FETCHY_INVALID_RETRY_OPTIONS',
        message: expect.stringContaining(
          'Cannot apply @Retry: attemptTimeout 10s of "SlowAttemptsAPI.get" is not shorter than its call timeout 10s',
        ),
      }),
    )
  })
})

// MAX_TIMER_DELAY and one more, as a message prints them.
const MAX = '24d20h31m23.647s'
const OVER = '24d20h31m23.648s'

describe('@Retry() options', () => {
  // An option no retry can work with fails where it is written, not as a hot loop or a silent no-op in production.
  it.each<[string, Partial<RetryOptions>]>([
    ['Cannot apply @Retry: maxAttempts must be a whole number of at least 1, got "0"', { maxAttempts: 0 }],
    ['Cannot apply @Retry: maxAttempts must be a whole number of at least 1, got "NaN"', { maxAttempts: Number.NaN }],
    [
      'Cannot apply @Retry: maxAttempts must be a whole number of at least 1, got "Infinity"',
      { maxAttempts: Number.POSITIVE_INFINITY },
    ],
    ['Cannot apply @Retry: maxAttempts must be a whole number of at least 1, got "2.5"', { maxAttempts: 2.5 }],
    [`Cannot apply @Retry: backoff must be between 0s and ${MAX}, got "NaN"`, { backoff: Number.NaN }],
    [`Cannot apply @Retry: backoff must be between 0s and ${MAX}, got "-1ms"`, { backoff: -1 }],
    [`Cannot apply @Retry: backoff must be between 0s and ${MAX}, got "${OVER}"`, { backoff: MAX_TIMER_DELAY + 1 }],
    [
      'Cannot apply @Retry: backoff must be a Duration or a function, got string',
      { backoff: 'fast' as unknown as number },
    ],
    [
      'Cannot apply @Retry: methods has "not a method", which is not an HTTP method',
      { methods: ['GET', 'not a method'] },
    ],
    ['Cannot apply @Retry: statusCodes has "99", which is not an error status', { statusCodes: [99] }],
    ['Cannot apply @Retry: statusCodes has "600", which is not an error status', { statusCodes: [600] }],
    ['Cannot apply @Retry: statusCodes has "503.5", which is not an error status', { statusCodes: [503.5] }],
    ['Cannot apply @Retry: statusCodes has "200", which is not an error status', { statusCodes: [200] }],
    ['Cannot apply @Retry: statusCodes has "304", which is not an error status', { statusCodes: [304] }],
    ['Cannot apply @Retry: statusCodes has "101", which is not an error status', { statusCodes: [101] }],
    [
      'Cannot apply @Retry: rateLimitResetHeader "bad header" is not a valid header name',
      { rateLimitResetHeader: 'bad header' },
    ],
    [
      'Cannot apply @Retry: idempotencyKeyHeader "bad header" is not a valid header name',
      { idempotencyKeyHeader: 'bad header' },
    ],
    [
      'Cannot apply @Retry: idempotencyKeyHeader must be a header name or false, got "true"',
      { idempotencyKeyHeader: true as unknown as string },
    ],
    ['Cannot apply @Retry: maxRetryAfter must be 0s or more, got "NaN"', { maxRetryAfter: Number.NaN }],
    ['Cannot apply @Retry: maxRetryAfter must be 0s or more, got "-1ms"', { maxRetryAfter: -1 }],
    [`Cannot apply @Retry: attemptTimeout must be greater than 0s and at most ${MAX}, got "0s"`, { attemptTimeout: 0 }],
    [
      `Cannot apply @Retry: attemptTimeout must be greater than 0s and at most ${MAX}, got "${OVER}"`,
      { attemptTimeout: MAX_TIMER_DELAY + 1 },
    ],
    [
      `Cannot apply @Retry: attemptTimeout must be greater than 0s and at most ${MAX}, got "5000"`,
      { attemptTimeout: '5000' as unknown as number },
    ],
    ['Cannot apply @Retry: maxRetryAfter must be 0s or more, got "2s"', { maxRetryAfter: '2s' as unknown as number }],
    [
      'Cannot apply @Retry: shouldRetry must be a function, got boolean',
      { shouldRetry: true as unknown as () => boolean },
    ],
    ['Cannot apply @Retry: onRetry must be a function, got string', { onRetry: 'log' as unknown as () => void }],
    ['Cannot apply @Retry: resumeBody must be true or false, got string', { resumeBody: 'yes' as unknown as boolean }],
    ['Cannot apply @Retry: methods must be a list, got string', { methods: 'GET' as unknown as string[] }],
    ['Cannot apply @Retry: statusCodes must be a list, got number', { statusCodes: 503 as unknown as number[] }],
  ])('refuses where it is declared: %s', (firstLine, options) => {
    let error: unknown

    try {
      Retry(options)
    } catch (thrown) {
      error = thrown
    }

    expect(error).toBeInstanceOf(ErrFetchyInvalidRetryOptions)
    expect((error as ErrFetchyInvalidRetryOptions).code).toBe('ERR_FETCHY_INVALID_RETRY_OPTIONS')
    expect((error as Error).message.split('\n')[0]).toBe(firstLine)
  })

  it('accepts idempotencyKeyHeader false, the explicit opt-out', () => {
    expect(() => Retry({ idempotencyKeyHeader: false })).not.toThrow()
  })

  // The defaults are shared by every @Retry(): changing them would change retries already declared elsewhere.
  it('keeps DEFAULT_RETRY_OPTIONS frozen', () => {
    expect(() => (DEFAULT_RETRY_OPTIONS.methods as string[]).push('POST')).toThrow(TypeError)
    expect(Object.isFrozen(DEFAULT_RETRY_OPTIONS)).toBe(true)
  })

  it('gives each @Retry() its own copy of the options', async () => {
    @API('/users')
    class CopyAPI {
      @GET('/{id}')
      @Retry()
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const seen: RetryOptions[] = []
    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addInterceptor(RetryInterceptor.INSTANCE)
      .addInterceptor(chain => {
        seen.push(chain.meta().retry as RetryOptions)
        return chain.proceed(chain.request())
      })
      .build()
      .create(CopyAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { id: '1' }))

    await api.get('1')

    expect(seen[0]).not.toBe(DEFAULT_RETRY_OPTIONS)
    expect(seen[0].methods).toEqual(DEFAULT_RETRY_OPTIONS.methods)
    expect(Object.isFrozen(seen[0])).toBe(true)
    expect(Object.isFrozen(seen[0].methods)).toBe(true)
  })

  it('keeps its options when the caller changes the list it passed', async () => {
    const statusCodes = [503]

    @API('/users')
    class CallerListAPI {
      @GET('/{id}')
      @Retry({ backoff: 1 * Millisecond, statusCodes })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    statusCodes.length = 0
    const transportFactory = new TestTransportFactory()
    const api = buildClient(CallerListAPI, transportFactory)
    transportFactory.transports[0]
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.get('1')).resolves.toEqual({ id: '1' })
  })

  // Requests carry upper-case methods; a lower-case list would otherwise never match.
  it('retries a GET listed as "get"', async () => {
    @API('/users')
    class LowerCaseAPI {
      @GET('/{id}')
      @Retry({ backoff: 1 * Millisecond, methods: ['get'] })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const transportFactory = new TestTransportFactory()
    const api = buildClient(LowerCaseAPI, transportFactory)
    transportFactory.transports[0]
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(200, { id: '1' }))

    await expect(api.get('1')).resolves.toEqual({ id: '1' })
    expect(transportFactory.transports[0].sendCount).toBe(2)
  })
})

// Builds a client of `TargetAPI` behind RetryInterceptor, recording each request an attempt sent.
function retryingClient<T extends object>(TargetAPI: new () => T) {
  const factory = new TestTransportFactory()
  const sent: FetchyRequest[] = []
  const api = newClient()
    .baseURL('http://example.test')
    .transportFactory(factory)
    .addInterceptor(RetryInterceptor.INSTANCE)
    .addInterceptor(chain => {
      sent.push(chain.request())
      return chain.proceed(chain.request())
    })
    .build()
    .create(TargetAPI)

  return { api, transport: factory.transports[0], sent }
}

function settled(call: Promise<unknown>) {
  const state = { done: false, value: undefined as unknown, error: undefined as unknown }
  call.then(
    value => {
      state.done = true
      state.value = value
    },
    error => {
      state.done = true
      state.error = error
    },
  )
  return state
}

describe('RetryInterceptor policy', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] })
  })

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // Waits that grow give a struggling server more room each time; their spread keeps clients apart.
  it('waits longer before each retry by default', async () => {
    @API('/users')
    class DefaultAPI {
      @GET('/{id}')
      @Retry()
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { api, transport } = retryingClient(DefaultAPI)
    transport
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(200, { id: '1' }))
    const call = settled(api.get('1'))

    await vi.advanceTimersByTimeAsync(499 * Millisecond)
    expect(transport.sendCount).toBe(1)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    expect(transport.sendCount).toBe(2)
    await vi.advanceTimersByTimeAsync(999 * Millisecond)
    expect(transport.sendCount).toBe(2)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    expect(transport.sendCount).toBe(3)
    expect(call.value).toEqual({ id: '1' })
  })

  it('asks a backoff function for the wait after each failed attempt', async () => {
    const attempts: number[] = []

    @API('/users')
    class BackoffAPI {
      @GET('/{id}')
      @Retry({
        backoff: attempt => {
          attempts.push(attempt)
          return attempt * Second
        },
      })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const { api, transport } = retryingClient(BackoffAPI)
    transport
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(200, { id: '1' }))
    const call = settled(api.get('1'))

    await vi.advanceTimersByTimeAsync(999 * Millisecond)
    expect(transport.sendCount).toBe(1)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    expect(transport.sendCount).toBe(2)
    await vi.advanceTimersByTimeAsync(1999 * Millisecond)
    expect(transport.sendCount).toBe(2)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    expect(transport.sendCount).toBe(3)
    expect(call.value).toEqual({ id: '1' })
    expect(attempts).toEqual([1, 2])
  })

  it('rejects a call whose backoff function returns no usable wait', async () => {
    @API('/users')
    class BadBackoffAPI {
      @GET('/{id}')
      @Retry({ backoff: () => Number.NaN })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const { api, transport } = retryingClient(BadBackoffAPI)
    transport.willRespond(fakeJSONResponse(503, {}))

    await expect(api.get('1')).rejects.toMatchObject({ code: 'ERR_FETCHY_INVALID_RETRY_OPTIONS' })
    expect(transport.sendCount).toBe(1)
  })

  describe('at the call deadline', () => {
    @API('/users')
    class DeadlineAPI {
      @GET('/{id}')
      @RawResponse()
      @Retry({ maxAttempts: 5, backoff: 1500 * Millisecond })
      @Timeout(2 * Second)
      @Params([Param('id')])
      raw!: (id: string) => Promise<Response>

      @GET('/{id}')
      @Retry({ maxAttempts: 5, backoff: 1500 * Millisecond })
      @Timeout(2 * Second)
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    // A wait the call has no time left for would end it with TimeoutError and hide what the server answered.
    it('returns the last response instead of starting a wait the call has no time for', async () => {
      const { api, transport } = retryingClient(DeadlineAPI)
      const last = new Response('busy', { status: 503 })
      transport.willRespond(new Response('busy', { status: 503 })).willRespond(last)
      const call = settled(api.raw('1'))

      await vi.advanceTimersByTimeAsync(1500 * Millisecond)
      expect(call.value).toBe(last)
      expect(transport.sendCount).toBe(2)
      await expect(last.text()).resolves.toBe('busy')
    })

    it('rejects with the last transport failure instead of a TimeoutError', async () => {
      const { api, transport } = retryingClient(DeadlineAPI)
      transport.willFail(fetchFailure('ECONNREFUSED')).willFail(fetchFailure('ECONNREFUSED'))
      const call = settled(api.get('1'))

      await vi.advanceTimersByTimeAsync(1500 * Millisecond)
      expect(call.error).toBeInstanceOf(ErrFetchyConnectionFailed)
      expect(transport.sendCount).toBe(2)
    })

    it('hands every attempt the deadline of the call', async () => {
      const { api, transport, sent } = retryingClient(DeadlineAPI)
      const start = performance.now()
      transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(200, { id: '1' }))
      const call = settled(api.get('1'))

      await vi.advanceTimersByTimeAsync(1500 * Millisecond)

      expect(call.value).toEqual({ id: '1' })
      expect(sent.map(request => request.deadline)).toEqual([start + 2 * Second, start + 2 * Second])
    })
  })

  describe('with attemptTimeout', () => {
    @API('/users')
    class SlowAPI {
      @GET('/{id}')
      @Retry({ attemptTimeout: 1 * Second, backoff: 0, maxAttempts: 2 })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    // Without a bound per attempt, one hung attempt would spend the whole call and never be retried.
    it('retries an attempt that does not answer in time', async () => {
      const { api, transport } = retryingClient(SlowAPI)
      transport.willHang().willRespond(fakeJSONResponse(200, { id: '1' }))
      const call = settled(api.get('1'))

      await vi.advanceTimersByTimeAsync(1 * Second - Millisecond)
      expect(transport.sendCount).toBe(1)
      await vi.advanceTimersByTimeAsync(1 * Millisecond)
      expect(transport.sendCount).toBe(2)
      expect(call.value).toEqual({ id: '1' })
    })

    it('rejects with a TimeoutError naming the request when the last attempt does not answer', async () => {
      const { api, transport } = retryingClient(SlowAPI)
      transport.willHang().willHang()
      const call = settled(api.get('1'))

      await vi.advanceTimersByTimeAsync(2 * Second)
      expect(call.error).toMatchObject({ name: 'TimeoutError' })
      expect((call.error as Error).message).toBe(
        'Cannot complete "GET http://example.test/users/1": it did not finish within 1s',
      )
      expect(transport.sendCount).toBe(2)
    })
  })

  describe('shouldRetry', () => {
    function shouldRetryAPI(shouldRetry: (outcome: RetryOutcome) => boolean | undefined) {
      @API('/users')
      class ShouldRetryAPI {
        @GET('/{id}')
        @Retry({ backoff: 0, shouldRetry })
        @Params([Param('id')])
        get!: (id: string) => Promise<User>

        @POST('/')
        @Retry({ backoff: 0, shouldRetry })
        @Params([Body()])
        create!: (user: unknown) => Promise<User>

        @PUT('/{id}')
        @Retry({ backoff: 0, shouldRetry })
        @UseRequestBodyConverter(RawRequestBodyConverter)
        @Params([Param('id'), Body()])
        upload!: (id: string, body: ReadableStream<Uint8Array>) => Promise<User>
      }

      return retryingClient(ShouldRetryAPI)
    }

    it('retries a POST when it returns true', async () => {
      const { api, transport } = shouldRetryAPI(() => true)
      transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(200, { id: '1' }))

      await expect(api.create({ name: 'Ada' })).resolves.toEqual({ id: '1' })
      expect(transport.sendCount).toBe(2)
    })

    it('stops a retryable GET when it returns false', async () => {
      const { api, transport } = shouldRetryAPI(() => false)
      transport.willRespond(fakeJSONResponse(503, {}))

      await expect(api.get('1')).rejects.toMatchObject({ status: 503 })
      expect(transport.sendCount).toBe(1)
    })

    it('leaves the decision to the other options when it returns undefined', async () => {
      const { api, transport } = shouldRetryAPI(() => undefined)
      transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(200, { id: '1' }))

      await expect(api.get('1')).resolves.toEqual({ id: '1' })
      expect(transport.sendCount).toBe(2)
    })

    it('rejects the call when it returns anything else', async () => {
      const { api, transport } = shouldRetryAPI(() => 'yes' as unknown as boolean)
      transport.willRespond(fakeJSONResponse(503, {}))

      await expect(api.get('1')).rejects.toMatchObject({ code: 'ERR_FETCHY_INVALID_RETRY_OPTIONS' })
    })

    it('cannot replay a body that can be read only once', async () => {
      const { api, transport } = shouldRetryAPI(() => true)
      transport.willRespond(fakeJSONResponse(503, {}))

      await expect(api.upload('1', new Blob(['x']).stream())).rejects.toMatchObject({ status: 503 })
      expect(transport.sendCount).toBe(1)
    })
  })

  describe('onRetry', () => {
    it('is told about each retry before its wait', async () => {
      const events: { attempt: number; delay: number; status: number | undefined }[] = []

      @API('/users')
      class HookAPI {
        @GET('/{id}')
        @Retry({
          backoff: 500 * Millisecond,
          onRetry: event =>
            events.push({ attempt: event.request.attempt, delay: event.delay, status: event.response?.status }),
        })
        @Params([Param('id')])
        get!: (id: string) => Promise<User>
      }

      const { api, transport } = retryingClient(HookAPI)
      transport
        .willRespond(fakeJSONResponse(503, {}))
        .willRespond(fakeJSONResponse(503, {}))
        .willRespond(fakeJSONResponse(200, { id: '1' }))
      const call = settled(api.get('1'))

      await vi.advanceTimersByTimeAsync(1 * Second)
      expect(call.value).toEqual({ id: '1' })
      expect(events).toEqual([
        { attempt: 1, delay: 500, status: 503 },
        { attempt: 2, delay: 500, status: 503 },
      ])
    })

    it('is told about a transport failure as its error', async () => {
      const errors: unknown[] = []

      @API('/users')
      class FailureHookAPI {
        @GET('/{id}')
        @Retry({ backoff: 0, onRetry: event => errors.push(event.error) })
        @Params([Param('id')])
        get!: (id: string) => Promise<User>
      }

      const { api, transport } = retryingClient(FailureHookAPI)
      transport.willFail(fetchFailure('ECONNRESET')).willRespond(fakeJSONResponse(200, { id: '1' }))

      await expect(api.get('1')).resolves.toEqual({ id: '1' })
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(ErrFetchyConnectionLost)
    })

    // An async hook is a natural fit for logging; its rejection must end the call, not escape as unhandled.
    it('ends the call with what an async hook rejects with, after awaiting it', async () => {
      const failure = new Error('stop')

      @API('/users')
      class AsyncHookAPI {
        @GET('/{id}')
        @Retry({ backoff: 0, onRetry: () => Promise.reject(failure) })
        @Params([Param('id')])
        get!: (id: string) => Promise<User>
      }

      const { api, transport } = retryingClient(AsyncHookAPI)
      transport.willRespond(fakeJSONResponse(503, {}))

      await expect(api.get('1')).rejects.toBe(failure)
      expect(transport.sendCount).toBe(1)
    })

    it('ends the call with what it throws', async () => {
      const failure = new Error('stop')

      @API('/users')
      class ThrowingHookAPI {
        @GET('/{id}')
        @Retry({
          backoff: 0,
          onRetry: () => {
            throw failure
          },
        })
        @Params([Param('id')])
        get!: (id: string) => Promise<User>
      }

      const { api, transport } = retryingClient(ThrowingHookAPI)
      transport.willRespond(fakeJSONResponse(503, {}))

      await expect(api.get('1')).rejects.toBe(failure)
      expect(transport.sendCount).toBe(1)
    })
  })

  it('numbers each attempt on the request a later interceptor sees', async () => {
    @API('/users')
    class NumberedAPI {
      @GET('/{id}')
      @Retry({ backoff: 0 })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>
    }

    const { api, transport, sent } = retryingClient(NumberedAPI)
    transport
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(503, {}))
      .willRespond(fakeJSONResponse(200, { id: '1' }))

    await api.get('1')

    expect(sent.map(request => request.attempt)).toEqual([1, 2, 3])
  })

  describe('on transport failures', () => {
    @API('/users')
    class FailuresAPI {
      @GET('/{id}')
      @Retry({ backoff: 0, maxAttempts: 2 })
      @Params([Param('id')])
      get!: (id: string) => Promise<User>

      @POST('/')
      @Retry({ backoff: 0, maxAttempts: 2 })
      @Params([Body()])
      create!: (user: unknown) => Promise<User>
    }

    // Nothing reached the server of a connection that never opened, so even a POST can go again.
    it.each(['ECONNREFUSED', 'CERT_HAS_EXPIRED'])(
      'retries a POST that failed with %s: no connection opened',
      async code => {
        const { api, transport } = retryingClient(FailuresAPI)
        transport.willFail(fetchFailure(code)).willRespond(fakeJSONResponse(200, { id: '1' }))

        await expect(api.create({ name: 'Ada' })).resolves.toEqual({ id: '1' })
        expect(transport.sendCount).toBe(2)
      },
    )

    // A POST may have reached the server before the connection dropped. Sending it again could apply it twice.
    it('does not retry a POST whose connection was reset: the server may have acted on it', async () => {
      const { api, transport } = retryingClient(FailuresAPI)
      const failure = fetchFailure('ECONNRESET')
      transport.willFail(failure).willRespond(fakeJSONResponse(200, { id: '1' }))

      const error = await api.create({ name: 'Ada' }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(ErrFetchyConnectionLost)
      expect((error as ErrFetchyConnectionLost).cause).toBe(failure)
      expect(transport.sendCount).toBe(1)
    })

    it.each([
      'ENOTFOUND',
      'EHOSTUNREACH',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
      'ENETUNREACH',
      'ECONNABORTED',
      'CERT_HAS_EXPIRED',
    ])('retries a GET that failed with %s by default', async code => {
      const { api, transport } = retryingClient(FailuresAPI)
      transport.willFail(fetchFailure(code)).willRespond(fakeJSONResponse(200, { id: '1' }))

      await expect(api.get('1')).resolves.toEqual({ id: '1' })
      expect(transport.sendCount).toBe(2)
    })

    // Bun names a redirect loop and a redirect under redirect: 'error': the next attempt would end the same way.
    it.each(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'TooManyRedirects', 'UnexpectedRedirect'])(
      'does not retry a GET that failed with %s by default',
      async code => {
        const { api, transport } = retryingClient(FailuresAPI)
        transport.willFail(fetchFailure(code))

        await expect(api.get('1')).rejects.toBeInstanceOf(ErrFetchyTransport)
        expect(transport.sendCount).toBe(1)
      },
    )
  })

  // QUERY is safe and idempotent, like GET, but carries a body.
  it('retries a QUERY by default, with the same body', async () => {
    @API('/users')
    class SearchAPI {
      @HTTP('QUERY', '/search')
      @Retry({ backoff: 0 })
      @Params([Body()])
      search!: (query: unknown) => Promise<User[]>
    }

    const { api, transport, sent } = retryingClient(SearchAPI)
    transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(200, [{ id: '1' }]))

    await expect(api.search({ name: 'Ada' })).resolves.toEqual([{ id: '1' }])
    expect(transport.sendCount).toBe(2)
    expect(sent.map(request => request.body)).toEqual(['{"name":"Ada"}', '{"name":"Ada"}'])
  })

  describe('idempotency key', () => {
    @API('/users')
    @Retry({ backoff: 0, idempotencyKeyHeader: 'Idempotency-Key' })
    class KeyedAPI {
      @POST('/')
      @Params([Body()])
      create!: (user: unknown) => Promise<User>

      @POST('/')
      @Params([Body(), Header('Idempotency-Key')])
      createWithKey!: (user: unknown, key: string) => Promise<User>

      @GET('/{id}')
      @Params([Param('id')])
      get!: (id: string) => Promise<User>

      @POST('/')
      @Retry({ backoff: 0, idempotencyKeyHeader: false })
      @Params([Body()])
      createUnkeyed!: (user: unknown) => Promise<User>
    }

    @API('/users')
    class UnkeyedAPI {
      @POST('/')
      @Retry({ backoff: 0 })
      @Params([Body()])
      create!: (user: unknown) => Promise<User>
    }

    // A server deduplicates by the key: one shared by two POSTs would answer the second with the first one's result.
    it('gives each logical POST its own key, shared by its attempts', async () => {
      const { api, transport, sent } = retryingClient(KeyedAPI)
      transport
        .willRespond(fakeJSONResponse(503, {}))
        .willRespond(fakeJSONResponse(200, { id: '1' }))
        .willRespond(fakeJSONResponse(503, {}))
        .willRespond(fakeJSONResponse(200, { id: '2' }))

      await expect(api.create({ name: 'Ada' })).resolves.toEqual({ id: '1' })
      await expect(api.create({ name: 'Grace' })).resolves.toEqual({ id: '2' })

      const [a1, a2, b1, b2] = sent.map(request => request.headers.get('idempotency-key'))
      expect(sent).toHaveLength(4)
      expect(a1).toMatch(/^[0-9a-f-]{36}$/)
      expect(a2).toBe(a1)
      expect(b1).not.toBeNull()
      expect(b2).toBe(b1)
      expect(b1).not.toBe(a1)
    })

    // A server that deduplicates by the key makes even a connection lost mid-request safe to send again.
    it('retries a keyed POST whose connection was reset', async () => {
      const { api, transport, sent } = retryingClient(KeyedAPI)
      transport.willFail(fetchFailure('ECONNRESET')).willRespond(fakeJSONResponse(200, { id: '1' }))

      await expect(api.create({ name: 'Ada' })).resolves.toEqual({ id: '1' })
      expect(sent).toHaveLength(2)
      expect(sent[1].headers.get('idempotency-key')).toBe(sent[0].headers.get('idempotency-key'))
    })

    it('keeps the key the caller set', async () => {
      const { api, transport, sent } = retryingClient(KeyedAPI)
      transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(200, { id: '1' }))

      await api.createWithKey({ name: 'Ada' }, 'k1')

      expect(sent.map(request => request.headers.get('idempotency-key'))).toEqual(['k1', 'k1'])
    })

    it('sends no key on a method that is idempotent by itself', async () => {
      const { api, transport, sent } = retryingClient(KeyedAPI)
      transport.willRespond(fakeJSONResponse(200, { id: '1' }))

      await api.get('1')

      expect(sent[0].headers.has('idempotency-key')).toBe(false)
    })

    // A POST may have been applied before its 503, and a server that ignores the key would act twice on a retry, so the
    // key is never sent unless asked for.
    it.each([
      ['unset', UnkeyedAPI],
      ['false under a keyed class', KeyedAPI],
    ] as const)('sends no key and does not retry a POST when the option is %s', async (_case, TargetAPI) => {
      const { api, transport, sent } = retryingClient<object>(TargetAPI)
      const create = 'createUnkeyed' in api ? (api as KeyedAPI).createUnkeyed : (api as UnkeyedAPI).create
      transport.willRespond(fakeJSONResponse(503, {})).willRespond(fakeJSONResponse(201, { id: '1' }))

      const error = await create({ name: 'Ada' }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(ErrFetchyHTTP)
      expect(error).toMatchObject({ status: 503 })
      expect(transport.sendCount).toBe(1)
      expect(sent[0].headers.has('idempotency-key')).toBe(false)
    })
  })

  describe('idempotency key safety', () => {
    // One key on every call makes a deduplicating server answer a new POST with the stored result of an old one.
    it('refuses at create() a key header with a fixed value', () => {
      @API('/users')
      @HeaderMap({ 'Idempotency-Key': 'fixed' })
      class FixedKeyAPI {
        @POST('/')
        @Retry({ idempotencyKeyHeader: 'Idempotency-Key' })
        @Params([Body()])
        create!: (user: unknown) => Promise<User>
      }

      expect(() => retryingClient(FixedKeyAPI)).toThrow(
        expect.objectContaining({
          code: 'ERR_FETCHY_INVALID_RETRY_OPTIONS',
          message: expect.stringContaining(
            'Cannot apply @Retry: idempotencyKeyHeader "Idempotency-Key" of "FixedKeyAPI.create" has a fixed value',
          ),
        }),
      )
    })

    // A standard header is on every request: naming it would make every POST retryable with no key at all.
    it.each(['content-type', 'Authorization', 'if-match', 'accept-language'])(
      'refuses the standard request header %s as the key header',
      name => {
        expect(() => Retry({ idempotencyKeyHeader: name })).toThrow(
          expect.objectContaining({
            code: 'ERR_FETCHY_INVALID_RETRY_OPTIONS',
            message: expect.stringContaining(`idempotencyKeyHeader "${name}" is a standard request header`),
          }),
        )
      },
    )
  })

  describe('a 413', () => {
    @API('/users')
    class UploadAPI {
      @PUT('/{id}')
      @RawResponse()
      @Retry({ backoff: 0 })
      @Params([Param('id'), Body()])
      put!: (id: string, body: unknown) => Promise<Response>
    }

    // The same body gets the same 413, unless the server says when it can take it.
    it('is not retried without a server wait', async () => {
      const { api, transport } = retryingClient(UploadAPI)
      const response = new Response('too large', { status: 413 })
      transport.willRespond(response)

      await expect(api.put('1', { big: true })).resolves.toBe(response)
      expect(transport.sendCount).toBe(1)
    })

    it('is retried when the server names a wait', async () => {
      const { api, transport } = retryingClient(UploadAPI)
      const ok = new Response('ok')
      transport.willRespond(new Response('later', { status: 413, headers: { 'retry-after': '1' } })).willRespond(ok)
      const call = settled(api.put('1', { big: true }))

      await vi.advanceTimersByTimeAsync(1 * Second)
      expect(call.value).toBe(ok)
      expect(transport.sendCount).toBe(2)
    })
  })
})
