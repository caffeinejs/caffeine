import { describe, expect, it } from 'vitest'

import type { CallAdapterFactory } from '../call_adapter.js'
import { newClient } from '../client_builder.js'
import { API } from '../decorators/api.js'
import { Params } from '../decorators/params.js'
import { Param } from '../decorators/params/param.js'
import { UseResponseHandler } from '../decorators/response_handler.js'
import { GET } from '../decorators/verbs.js'
import { ErrFetchyConnectionLost, ErrFetchyInvalidRoute } from '../errors.js'
import { noop } from '../noop.js'
import { RawResponseConverter } from '../response_converter.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

describe('the invoker a client builds for an operation', () => {
  it('runs the request through the interceptor chain and converts the JSON response', async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const seen: string[] = []
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addInterceptor({
        intercept(chain) {
          seen.push(chain.request().url)
          return chain.proceed(chain.request())
        },
      })
      .build()
      .create(UsersAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(200, { id: '1', name: 'Ada' }))

    const result = await api.getUser('1')

    expect(result).toEqual({ id: '1', name: 'Ada' })
    expect(seen).toEqual(['http://example.test/users/1'])
    expect(transport.lastRequest?.method).toBe('GET')
  })

  it('throws ErrFetchyHTTP on a non-ok response, with the parsed error body', async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}')
      @Params([Param('id')])
      getUser(_id: string): Promise<unknown> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(404, { message: 'not found' }, 'Not Found'))

    await expect(api.getUser('404')).rejects.toMatchObject({
      name: 'ErrFetchyHTTP',
      status: 404,
      body: { message: 'not found' },
    })
  })

  it('supports a raw response converter that skips JSON parsing', async () => {
    @API()
    class RawAPI {
      @GET('/raw')
      raw(): Promise<unknown> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .responseConverter(RawResponseConverter)
      .build()
      .create(RawAPI)
    const response = fakeJSONResponse(200, { ignored: true })
    transportFactory.transports[0].willRespond(response)

    const result = await api.raw()

    expect(result).toBe(response)
  })

  // The invoker skips the default handler for an ok response, which it would hand back untouched. A handler the
  // operation names may replace an ok response, so it always runs.
  it('runs a custom response handler for an ok response too', async () => {
    const statuses: number[] = []

    @API()
    class UsersAPI {
      @GET('/x')
      @UseResponseHandler({
        handle(_request, response) {
          statuses.push(response.status)
          return Promise.resolve(fakeJSONResponse(200, { replaced: true }))
        },
      })
      get(): Promise<unknown> {
        return noop()
      }
    }

    const transportFactory = new TestTransportFactory()
    const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(UsersAPI)
    transportFactory.transports[0].willRespond(fakeJSONResponse(200, { original: true }))

    await expect(api.get()).resolves.toEqual({ replaced: true })
    expect(statuses).toEqual([200])
  })

  // A client stores one array-taking invoker per operation, while an adapter is written against a function that takes
  // the call's arguments one by one. The bridge has to hand both sides the arguments as the caller passed them.
  it('bridges a call adapter: it receives the arguments one by one and its function is what the call runs', async () => {
    @API()
    class UsersAPI {
      @GET('/users/{id}')
      @Params([Param('id')])
      getUser(_id: string, _extra: string): Promise<unknown> {
        return noop()
      }
    }

    const received: unknown[][] = []
    const adapterFactory: CallAdapterFactory = {
      provide: () => ({
        adapt:
          invoker =>
          (...args: unknown[]) => {
            received.push(args)
            return invoker(...args).then(user => ({ adapted: user }))
          },
      }),
    }
    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory(transportFactory)
      .addCallAdapterFactory(adapterFactory)
      .build()
      .create(UsersAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(fakeJSONResponse(200, { id: '7' }))

    await expect(api.getUser('7', 'extra')).resolves.toEqual({ adapted: { id: '7' } })
    expect(received).toEqual([['7', 'extra']])
    expect(transport.lastRequest?.url).toBe('http://example.test/users/7')
  })

  // An adapter that returns anything but a function would otherwise fail on the first call, far from the cause.
  it('rejects a call adapter that does not return a function when the client is created', () => {
    @API()
    class UsersAPI {
      @GET('/x')
      op(): Promise<unknown> {
        return noop()
      }
    }

    const client = newClient()
      .baseURL('http://example.test')
      .transportFactory(new TestTransportFactory())
      .addCallAdapterFactory({ provide: () => ({ adapt: () => 42 as never }) })
      .build()

    expect(() => client.create(UsersAPI)).toThrow(
      new ErrFetchyInvalidRoute('UsersAPI.op', 'its call adapter did not return a function'),
    )
  })

  // A body the transport cannot finish reading fails after the interceptor chain returned, with the transport's own
  // error. The caller sees it as the transport failure it is.
  describe('when the response body cannot be read', () => {
    function callAnswering(response: Response): () => Promise<unknown> {
      @API()
      class UsersAPI {
        @GET('/users')
        list(): Promise<unknown> {
          return noop()
        }
      }

      const transportFactory = new TestTransportFactory()
      const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(UsersAPI)
      transportFactory.transports[0].willRespond(response)

      return () => api.list()
    }

    function jsonStreamFailingWith(failure: Error): Response {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(failure)
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    it('wraps a transport failure while the body is read', async () => {
      const raw = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
      const call = callAnswering(jsonStreamFailingWith(raw))

      const error = await call().catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(ErrFetchyConnectionLost)
      expect((error as ErrFetchyConnectionLost).transportCode).toBe('UND_ERR_SOCKET')
    })

    // The body arrived whole and is wrong: no transport failed, so the caller keeps the parser's own error.
    it('leaves a body that is not JSON as a SyntaxError', async () => {
      const call = callAnswering(
        new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
      )

      await expect(call()).rejects.toBeInstanceOf(SyntaxError)
    })

    // Deno and browsers report no code, so nothing says the body failed for the transport's reason.
    it("leaves a body-read failure that carries no code as the runtime reported it, as Deno's", async () => {
      const raw = new TypeError('error reading a body from connection')
      const call = callAnswering(jsonStreamFailingWith(raw))

      await expect(call()).rejects.toBe(raw)
    })
  })
})
