import { Readable } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { newClient } from '../client_builder.js'
import { API } from '../decorators/api.js'
import { Params } from '../decorators/params.js'
import { Param } from '../decorators/params/param.js'
import { Query } from '../decorators/params/query.js'
import { Signal } from '../decorators/params/signal.js'
import { GET } from '../decorators/verbs.js'
import {
  ErrFetchy,
  ErrFetchyClientNotBuilt,
  ErrFetchyConnectionFailed,
  ErrFetchyConnectionLost,
  ErrFetchyConversion,
  ErrFetchyEmptyClient,
  ErrFetchyFollowUpNotSent,
  ErrFetchyHTTP,
  ErrFetchyInvalidArgument,
  ErrFetchyInvalidDecoratorTarget,
  ErrFetchyInvalidFormBody,
  ErrFetchyInvalidMultipartBody,
  ErrFetchyInvalidPathArgument,
  ErrFetchyInvalidRequest,
  ErrFetchyInvalidResponse,
  ErrFetchyInvalidRoute,
  ErrFetchyMissingAPIDecorator,
  ErrFetchyMissingCallbackArgument,
  ErrFetchyMissingPathArgument,
  ErrFetchyNetwork,
  ErrFetchyResponseTooLarge,
  ErrFetchyTimeout,
  ErrFetchyTooManyAuthenticationAttempts,
  ErrFetchyTransport,
} from '../errors.js'
import { FetchTransportFactory } from '../fetch/index.js'
import type { InterceptorFunction } from '../interceptor.js'
import { FetchyRequest } from '../request.js'
import type { TransportFactory } from '../transport.js'
import { fetchFailure, TestTransportFactory, undiciFailure } from '../transport.testkit.js'

describe('errors', () => {
  it.each([
    [
      'ErrFetchyInvalidDecoratorTarget',
      () => new ErrFetchyInvalidDecoratorTarget('API', 'a class'),
      'ERR_FETCHY_INVALID_DECORATOR_TARGET',
    ],
    [
      'ErrFetchyInvalidRoute',
      () => new ErrFetchyInvalidRoute('getUser', 'missing HTTP method'),
      'ERR_FETCHY_INVALID_ROUTE',
    ],
    ['ErrFetchyEmptyClient', () => new ErrFetchyEmptyClient('UsersAPI'), 'ERR_FETCHY_EMPTY_CLIENT'],
    [
      'ErrFetchyMissingAPIDecorator',
      () => new ErrFetchyMissingAPIDecorator('UsersAPI'),
      'ERR_FETCHY_MISSING_API_DECORATOR',
    ],
    [
      'ErrFetchyMissingCallbackArgument',
      () => new ErrFetchyMissingCallbackArgument(),
      'ERR_FETCHY_MISSING_CALLBACK_ARGUMENT',
    ],
    ['ErrFetchyClientNotBuilt', () => new ErrFetchyClientNotBuilt('getUser'), 'ERR_FETCHY_CLIENT_NOT_BUILT'],
    [
      'ErrFetchyMissingPathArgument',
      () => new ErrFetchyMissingPathArgument('GET', '/users/{id}', 'id', undefined),
      'ERR_FETCHY_MISSING_PATH_ARGUMENT',
    ],
    [
      'ErrFetchyInvalidPathArgument',
      () => new ErrFetchyInvalidPathArgument('DELETE', '/users/{id}/sessions', 'id', '..'),
      'ERR_FETCHY_INVALID_PATH_ARGUMENT',
    ],
    [
      'ErrFetchyInvalidArgument',
      () =>
        new ErrFetchyInvalidArgument(
          'Cannot build request "GET /search": the Query() argument at index 0 is not a Map',
        ),
      'ERR_FETCHY_INVALID_ARGUMENT',
    ],
    [
      'ErrFetchyTooManyAuthenticationAttempts',
      () => new ErrFetchyTooManyAuthenticationAttempts(new FetchyRequest('GET', 'http://x.test', '/users/1'), 3),
      'ERR_FETCHY_TOO_MANY_AUTHENTICATION_ATTEMPTS',
    ],
    [
      'ErrFetchyFollowUpNotSent',
      () =>
        new ErrFetchyFollowUpNotSent(
          new FetchyRequest('PUT', 'http://x.test', '/files/1'),
          'body',
          new ReadableStream(),
        ),
      'ERR_FETCHY_FOLLOW_UP_NOT_SENT',
    ],
    [
      'ErrFetchyInvalidMultipartBody',
      () => new ErrFetchyInvalidMultipartBody({ pages: 12 }, 'meta'),
      'ERR_FETCHY_INVALID_MULTIPART_BODY',
    ],
    ['ErrFetchyInvalidFormBody', () => new ErrFetchyInvalidFormBody('value', 42), 'ERR_FETCHY_INVALID_FORM_BODY'],
    [
      'ErrFetchyTransport',
      () => new ErrFetchyTransport(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_TRANSPORT',
    ],
    [
      'ErrFetchyNetwork',
      () => new ErrFetchyNetwork(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_NETWORK',
    ],
    [
      'ErrFetchyConnectionFailed',
      () => new ErrFetchyConnectionFailed(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_CONNECTION_FAILED',
    ],
    [
      'ErrFetchyConnectionLost',
      () => new ErrFetchyConnectionLost(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_CONNECTION_LOST',
    ],
    [
      'ErrFetchyTimeout',
      () => new ErrFetchyTimeout(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_TIMEOUT',
    ],
    [
      'ErrFetchyInvalidResponse',
      () => new ErrFetchyInvalidResponse(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_INVALID_RESPONSE',
    ],
    [
      'ErrFetchyResponseTooLarge',
      () => new ErrFetchyResponseTooLarge(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_RESPONSE_TOO_LARGE',
    ],
    [
      'ErrFetchyInvalidRequest',
      () => new ErrFetchyInvalidRequest(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x')),
      'ERR_FETCHY_INVALID_REQUEST',
    ],
    [
      'ErrFetchyConversion',
      () =>
        new ErrFetchyConversion(
          new FetchyRequest('GET', 'http://x.test', '/users/1'),
          new Response('x', { status: 200 }),
          new Error('x'),
        ),
      'ERR_FETCHY_CONVERSION',
    ],
  ] as const)('%s has name and code aligned', (name, factory, code) => {
    const error = factory()

    expect(error.name).toBe(name)
    expect(error.code).toBe(code)
    // One base class lets a caller tell any fetchy failure from the rest with a single instanceof.
    expect(error).toBeInstanceOf(ErrFetchy)
  })

  it.each([
    ['ErrFetchyConnectionFailed', ErrFetchyConnectionFailed],
    ['ErrFetchyConnectionLost', ErrFetchyConnectionLost],
  ] as const)('counts %s as a network failure', (_name, Class) => {
    expect(new Class(new FetchyRequest('GET', 'http://x.test', '/users/1'), new Error('x'))).toBeInstanceOf(
      ErrFetchyNetwork,
    )
  })

  it('ErrFetchyHTTP carries request/response details', () => {
    const request = new FetchyRequest('GET', 'http://x.test', '/users/1')
    const response = new Response(null, { status: 404, statusText: 'Not Found' })

    const error = new ErrFetchyHTTP(request, response, { message: 'not found' })

    expect(error.name).toBe('ErrFetchyHTTP')
    expect(error.code).toBe('ERR_FETCHY_HTTP')
    expect(error.status).toBe(404)
    expect(error.statusText).toBe('Not Found')
    expect(error.body).toEqual({ message: 'not found' })
    expect(error.request).toBe(request)
    expect(error.toJSON()).toMatchObject({ code: 'ERR_FETCHY_HTTP', status: 404 })
  })

  // An error message ends up in log lines, and so does every enumerable property of an error a logger serializes. A
  // query string often carries an API key, and a request body credentials, so neither may get there by default.
  it('ErrFetchyHTTP keeps the query string out of its message, and the request out of serialized properties', () => {
    const request = new FetchyRequest(
      'POST',
      'https://api.test',
      '/token?api_key=s3cr3t',
      undefined,
      'password=hunter2',
    )
    const response = new Response(null, { status: 401, statusText: 'Unauthorized' })

    const error = new ErrFetchyHTTP(request, response, undefined)

    expect(error.message).toBe('Request "POST https://api.test/token" failed with status 401 Unauthorized')
    expect(Object.keys(error)).not.toContain('request')
    expect(JSON.stringify(error)).not.toContain('s3cr3t')
    expect(JSON.stringify(Object.fromEntries(Object.entries(error)))).not.toContain('hunter2')
    expect(error.request.path).toBe('/token?api_key=s3cr3t')
  })

  // The message ends up in log lines, and a query string often carries an API key.
  it('ErrFetchyTooManyAuthenticationAttempts keeps the query string out of its message', () => {
    const request = new FetchyRequest('GET', 'https://api.test', '/users?api_key=s3cr3t')

    const error = new ErrFetchyTooManyAuthenticationAttempts(request, 3)

    expect(error.message.split('\n')[0]).toBe(
      'Cannot authenticate "GET https://api.test/users": the server answered all 3 follow-ups with 401, and fetchy sends no more',
    )
    expect(error.message).not.toContain('s3cr3t')
  })

  // The same holds for a follow-up fetchy refuses to send, whatever the reason.
  it.each([
    [
      'origin',
      (request: FetchyRequest) => new ErrFetchyFollowUpNotSent(request, 'origin'),
      'it does not target "https://api.test"',
    ],
    [
      'body',
      (request: FetchyRequest) => new ErrFetchyFollowUpNotSent(request, 'body', new ReadableStream()),
      'its body is a stream or an iterator (ReadableStream), which the first send may have read',
    ],
  ] as const)(
    'ErrFetchyFollowUpNotSent keeps the query string out of its message about the %s',
    (_problem, refuse, reason) => {
      const request = new FetchyRequest('PUT', 'https://api.test', '/files/1?api_key=s3cr3t')

      const error = refuse(request)

      expect(error.message.split('\n')[0]).toBe(
        `Cannot send the authentication follow-up of "PUT https://api.test/files/1": ${reason}`,
      )
      expect(error.message).not.toContain('s3cr3t')
    },
  )

  // A body fetchy cannot send again is named for what it is, so the caller knows which value to send another way.
  it.each([
    ['a web stream', new ReadableStream(), 'ReadableStream'],
    ['a Node stream', Readable.from(['part']), 'Readable'],
    ['an async generator', (async function* () {})(), 'AsyncGenerator'],
  ])('ErrFetchyFollowUpNotSent names the type of %s it cannot send again', (_kind, body, type) => {
    const error = new ErrFetchyFollowUpNotSent(new FetchyRequest('PUT', 'https://api.test', '/files/1'), 'body', body)

    expect(error.message.split('\n')[0]).toBe(
      `Cannot send the authentication follow-up of "PUT https://api.test/files/1": its body is a stream or an iterator (${type}), which the first send may have read`,
    )
  })

  // A part may carry a token or a password, and the message ends up in log lines.
  it('ErrFetchyInvalidMultipartBody names the part and the type of its value, never the value', () => {
    const error = new ErrFetchyInvalidMultipartBody({ token: 's3cr3t' }, 'credentials')

    expect(error.message.split('\n')[0]).toBe(
      'Cannot add part "credentials" to the multipart body: expected a string, number, boolean, bigint, Blob or File, got Object',
    )
    expect(error.message).not.toContain('s3cr3t')
  })

  // The caller reads the transport's own error off `cause`, so it must be the very object the transport failed with.
  it("keeps the transport's error as its cause, the same object", () => {
    const request = new FetchyRequest('GET', 'http://x.test', '/users/1')
    const raw = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    const fetchError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    })

    const lost = new ErrFetchyConnectionLost(request, raw)
    const failed = new ErrFetchyConnectionFailed(request, fetchError)

    expect(lost.cause).toBe(raw)
    expect(lost.transportCode).toBe('UND_ERR_SOCKET')
    expect(lost.message).toContain("Read the error's cause")
    expect(failed.cause).toBe(fetchError)
    expect(failed.transportCode).toBe('ECONNREFUSED')
  })

  // The message ends up in log lines, and a query string often carries an API key. The cause's message may too.
  it("names the request without its query string and never repeats the cause's message", () => {
    const error = new ErrFetchyConnectionFailed(
      new FetchyRequest('GET', 'http://x.test', '/users/1?token=s3cret'),
      Object.assign(new Error('connect ECONNREFUSED s3cret'), { code: 'ECONNREFUSED' }),
    )

    expect(error.message).toContain('"GET http://x.test/users/1"')
    expect(error.message).not.toContain('s3cret')
  })

  // A logger serializes the enumerable properties and JSON, and the request and the cause may carry what the message
  // leaves out.
  it('leaves the request and the cause out of JSON', () => {
    const error = new ErrFetchyConnectionFailed(
      new FetchyRequest('GET', 'http://x.test', '/users/1?token=s3cret'),
      Object.assign(new Error('connect ECONNREFUSED s3cret'), { code: 'ECONNREFUSED' }),
    )

    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: 'ErrFetchyConnectionFailed',
      code: 'ERR_FETCHY_CONNECTION_FAILED',
      message: error.message,
      transportCode: 'ECONNREFUSED',
    })
    expect(Object.keys(error)).not.toContain('request')
    expect(Object.keys(error)).not.toContain('cause')
  })

  it("carries the response's status and headers, and leaves the request, the cause and the headers out of its JSON", () => {
    const response = new Response('x', { status: 200, statusText: 'OK', headers: { 'set-cookie': 'session=1' } })
    const error = new ErrFetchyConversion(
      new FetchyRequest('GET', 'http://x.test', '/users/1?token=s3cret'),
      response,
      new Error('x'),
    )

    expect(error.status).toBe(200)
    expect(error.statusText).toBe('OK')
    expect(error.headers).toBe(response.headers)
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: 'ErrFetchyConversion',
      code: 'ERR_FETCHY_CONVERSION',
      message: error.message,
      status: 200,
      statusText: 'OK',
    })
    expect(Object.keys(error)).not.toContain('request')
  })

  // A failure may carry no code, so there is none to name.
  it('has no transport code when the failure carries none', () => {
    const error = new ErrFetchyTransport(
      new FetchyRequest('GET', 'http://x.test', '/users/1'),
      new TypeError('Failed to fetch'),
    )

    expect(error.transportCode).toBe(undefined)
    expect(error.message.split('\n')[0]).toBe('Cannot send "GET http://x.test/users/1": the transport failed')
  })

  // A DOMException's numeric code is no transport code, and must not hide the one its cause carries.
  it('reads the code off the cause when the error carries a code that is not a string', () => {
    const failure = Object.assign(new Error('network error'), {
      code: 19,
      cause: Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }),
    })

    const error = new ErrFetchyTransport(new FetchyRequest('GET', 'http://x.test', '/users/1'), failure)

    expect(error.transportCode).toBe('ECONNRESET')
  })

  it("a subclass of a subclass keeps its parent's code", () => {
    class MyLost extends ErrFetchyConnectionLost {}
    const raw = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })

    const error = new MyLost(new FetchyRequest('GET', 'http://x.test', '/users/1'), raw)

    expect(error.code).toBe('ERR_FETCHY_CONNECTION_LOST')
  })
})

@API('/users')
class FailingAPI {
  @GET('/{id}')
  @Params([Param('id'), Signal()])
  get!: (id: string, signal?: AbortSignal) => Promise<unknown>

  @GET('/{id}')
  @Params([Param('id'), Query('token')])
  find!: (id: string, token: string) => Promise<unknown>
}

async function failureOf<E extends Error = ErrFetchyTransport>(call: Promise<unknown>): Promise<E> {
  return (await call.catch((caught: unknown) => caught)) as E
}

describe('a transport failure', () => {
  function failingClient(factory: TransportFactory, ...interceptors: InterceptorFunction[]): FailingAPI {
    const builder = newClient().baseURL('http://x.test').transportFactory(factory)

    for (const interceptor of interceptors) {
      builder.addInterceptor(interceptor)
    }

    return builder.build().create(FailingAPI)
  }

  const classes = [
    ['ECONNREFUSED', ErrFetchyConnectionFailed],
    ['ENOTFOUND', ErrFetchyConnectionFailed],
    ['CERT_HAS_EXPIRED', ErrFetchyConnectionFailed],
    ['UND_ERR_SOCKS5_AUTH_FAILED', ErrFetchyConnectionFailed],
    ['ENETDOWN', ErrFetchyNetwork],
    ['ENETUNREACH', ErrFetchyNetwork],
    ['EHOSTDOWN', ErrFetchyNetwork],
    ['EHOSTUNREACH', ErrFetchyNetwork],
    ['ECONNRESET', ErrFetchyConnectionLost],
    ['UND_ERR_SOCKET', ErrFetchyConnectionLost],
    ['UND_ERR_HEADERS_TIMEOUT', ErrFetchyTimeout],
    ['HPE_INVALID_CONSTANT', ErrFetchyInvalidResponse],
    ['UND_ERR_RES_EXCEEDED_MAX_SIZE', ErrFetchyResponseTooLarge],
    ['ETIMEDOUT', ErrFetchyTransport],
    ['UND_ERR_CLOSED', ErrFetchyTransport],
  ] as const
  const shapes = [
    ['undici', undiciFailure],
    ['fetch', fetchFailure],
  ] as const

  // Bun puts Node's code on the error itself rather than on its cause.
  const bunFailure = (code: string): Error =>
    Object.assign(new TypeError(`${code}: Unable to connect. Is the computer able to access the url?`), { code })

  // The caller matches the class, and reads the transport's own error off `cause`, whichever shape the transport used.
  it.each([
    ...classes.flatMap(([code, Class]) => shapes.map(([shape, failure]) => [code, shape, Class, failure] as const)),
    ['ECONNREFUSED', 'bun', ErrFetchyConnectionFailed, bunFailure] as const,
  ])('rejects with the class %s names when the %s transport fails with it', async (code, _shape, Class, failure) => {
    const transportFactory = new TestTransportFactory()
    const api = failingClient(transportFactory)
    const raw = failure(code)
    transportFactory.transports[0].willFail(raw)

    const error = await failureOf(api.get('1'))

    expect(error.constructor).toBe(Class)
    expect(error.transportCode).toBe(code)
    expect(error.cause).toBe(raw)
  })

  // A transport of its own may fail without a code, and nothing then names a class for the failure.
  it('wraps a failure of a transport of its own that carries no code as ErrFetchyTransport', async () => {
    const transportFactory = new TestTransportFactory()
    const api = failingClient(transportFactory)
    const raw = new TypeError('Failed to fetch')
    transportFactory.transports[0].willFail(raw)

    const error = await failureOf(api.get('1'))

    expect(error.constructor).toBe(ErrFetchyTransport)
    expect(error.transportCode).toBe(undefined)
    expect(error.cause).toBe(raw)
    expect(error.message.split('\n')[0]).toBe('Cannot send "GET http://x.test/users/1": the transport failed')
    expect(error.message).not.toContain('browser')
  })

  it('names the network panel for a network failure without a code', async () => {
    const uncoded = await failureOf(
      failingClient(new FetchTransportFactory({ fetch: () => Promise.reject(new TypeError('Failed to fetch')) })).get(
        '1',
      ),
    )

    expect(uncoded.message.split('\n')[0]).toBe(
      'Cannot complete "GET http://x.test/users/1": the request failed on the network',
    )
    // The cause first: where there is no network panel, it is what says why the request failed.
    expect(uncoded.message.split('\n').slice(1, 4)).toEqual([
      'Possible Solutions:',
      "  - Read the error's cause: it is the error the transport failed with, unchanged",
      '  - Read the request in the network panel of the developer tools, which shows why it failed',
    ])
  })

  it('leaves the network panel out of a network failure with a code', async () => {
    const transportFactory = new TestTransportFactory()
    const coded = failingClient(transportFactory)
    transportFactory.transports[0].willFail(undiciFailure('ENETUNREACH'))
    const error = await failureOf(coded.get('1'))

    expect(error.message.split('\n')[0]).toBe(
      'Cannot complete "GET http://x.test/users/1": the request failed on the network (ENETUNREACH)',
    )
    expect(error.message).not.toContain('network panel')
  })

  // Deno's cause names the whole URL, query string included, and a message ends up in log lines.
  it("never repeats a Deno failure's message, which holds the whole URL", async () => {
    const transportFactory = new TestTransportFactory()
    const api = failingClient(transportFactory)
    transportFactory.transports[0].willFail(
      new TypeError('fetch failed', {
        cause: new Error('error sending request for url (http://x.test/users/1?token=s3cret): client error'),
      }),
    )

    const error = await failureOf(api.find('1', 's3cret'))

    expect(error.constructor).toBe(ErrFetchyTransport)
    expect(error.message).not.toContain('s3cret')
  })

  it('wraps an error a transport throws instead of rejecting', async () => {
    const thrown = undiciFailure('ECONNRESET')
    const api = failingClient({
      provide: () => ({
        send(): never {
          throw thrown
        },
      }),
    })

    const error = await failureOf(api.get('1'))

    expect(error).toBeInstanceOf(ErrFetchyConnectionLost)
    expect(error.cause).toBe(thrown)
  })

  it('passes an ErrFetchy the transport fails with through unchanged', async () => {
    const transportFactory = new TestTransportFactory()
    const api = failingClient(transportFactory)
    const failure = new ErrFetchyInvalidMultipartBody(1, 'file')
    transportFactory.transports[0].willFail(failure)

    await expect(api.get('1')).rejects.toBe(failure)
  })

  // The caller gave up on the call, and a timeout or a Signal() argument is told apart only by its reason. Not every
  // fetch rejects with the reason: WebKit's rejects with its own AbortError.
  it('rejects with the signal reason once the signal is aborted, whatever the transport failed with', async () => {
    const transportFactory = new TestTransportFactory()
    const api = failingClient(transportFactory)
    const controller = new AbortController()
    const reason = new Error('stop')
    controller.abort(reason)
    transportFactory.transports[0].willFail(new DOMException('Fetch is aborted', 'AbortError'))

    await expect(api.get('1', controller.signal)).rejects.toBe(reason)
  })

  it('rejects with the signal reason when the body read fails after the signal aborted', async () => {
    const transportFactory = new TestTransportFactory()
    const api = failingClient(transportFactory)
    const controller = new AbortController()
    const reason = new Error('stop')
    transportFactory.transports[0].willRespond(
      new Response(
        new ReadableStream({
          pull(stream) {
            controller.abort(reason)
            stream.error(new DOMException('Fetch is aborted', 'AbortError'))
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    await expect(api.get('1', controller.signal)).rejects.toBe(reason)
  })

  // A logging interceptor reads the body before the converter does: the same dropped connection must reach the caller
  // as the same error, whichever of them read it.
  it('wraps a transport failure while an interceptor reads the body', async () => {
    const transportFactory = new TestTransportFactory()
    const raw = undiciFailure('UND_ERR_SOCKET')
    const api = failingClient(transportFactory, async chain => {
      const response = await chain.proceed(chain.request())
      await response.text()
      return response
    })
    transportFactory.transports[0].willRespond(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(raw)
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const error = await failureOf(api.get('1'))

    expect(error).toBeInstanceOf(ErrFetchyConnectionLost)
    expect(error.transportCode).toBe('UND_ERR_SOCKET')
    expect(error.cause).toBe(raw)
  })

  // A coded failure an interceptor throws, such as a token fetch whose connection dropped, is reported as this call's.
  it.each([
    ['ECONNRESET', ErrFetchyConnectionLost],
    ['ENETUNREACH', ErrFetchyNetwork],
    ['UND_ERR_HEADERS_TIMEOUT', ErrFetchyTimeout],
    ['HPE_INVALID_CONSTANT', ErrFetchyInvalidResponse],
  ] as const)('wraps a %s error an interceptor throws in the class its code names', async (code, Class) => {
    const thrown = undiciFailure(code)
    const api = failingClient(new TestTransportFactory(), (): never => {
      throw thrown
    })

    const error = await failureOf(api.get('1'))

    expect(error.constructor).toBe(Class)
    expect(error.cause).toBe(thrown)
  })

  // A connection an interceptor could not open is its own: this call's response had already been asked for or not.
  it('leaves a connection-failed error an interceptor throws as it is', async () => {
    const thrown = undiciFailure('ECONNREFUSED')
    const api = failingClient(new TestTransportFactory(), (): never => {
      throw thrown
    })

    await expect(api.get('1')).rejects.toBe(thrown)
  })
})

describe('an HTTP failure after an interceptor replaced the request', () => {
  it('identifies the request the operation built and carries the final response', async () => {
    const transportFactory = new TestTransportFactory()
    const api = newClient()
      .baseURL('http://x.test')
      .transportFactory(transportFactory)
      .addInterceptor(chain => {
        const replaced = chain.request().clone()
        replaced.path = '/replaced/1'

        return chain.proceed(replaced)
      })
      .build()
      .create(FailingAPI)
    const transport = transportFactory.transports[0]
    transport.willRespond(
      new Response(JSON.stringify({ message: 'slow down' }), {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'content-type': 'application/json', 'x-quota-reset': 'in 42 seconds' },
      }),
    )

    const error = await failureOf<ErrFetchyHTTP>(api.get('1'))

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect(transport.lastRequest!.path).toBe('/replaced/1')
    expect(error.request.path).toBe('/users/1')
    expect(error.status).toBe(429)
    expect(error.headers.get('x-quota-reset')).toBe('in 42 seconds')
    expect(error.body).toEqual({ message: 'slow down' })
  })
})
