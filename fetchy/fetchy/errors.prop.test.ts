import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import type { Authenticator } from './authenticator.js'
import { newClient } from './client_builder.js'
import { API } from './decorators/api.js'
import { Params } from './decorators/params.js'
import { Param } from './decorators/params/param.js'
import { Query } from './decorators/params/query.js'
import { RawResponse } from './decorators/raw_response.js'
import { GET } from './decorators/verbs.js'
import {
  ErrFetchyConnectionFailed,
  ErrFetchyConnectionLost,
  ErrFetchyConversion,
  ErrFetchyFollowUpNotSent,
  ErrFetchyHTTP,
  ErrFetchyInvalidResponse,
  ErrFetchyTimeout,
  ErrFetchyTooManyAuthenticationAttempts,
  ErrFetchyTransport,
} from './errors.js'
import { noop } from './noop.js'
import { fakeJSONResponse, fetchFailure, TestTransportFactory, undiciFailure } from './transport.testkit.js'

@API('/')
class ItemsAPI {
  @GET('/items/{id}')
  @Params([Param('id'), Query('token')])
  get(_id: string, _token: string): Promise<unknown> {
    return noop()
  }

  @GET('/items/{id}')
  @RawResponse()
  @Params([Param('id'), Query('token')])
  raw(_id: string, _token: string): Promise<Response> {
    return noop()
  }
}

const secret = fc.stringMatching(/^[A-Za-z0-9]{12}$/).map(s => `S3CR3T${s}`)
const code = fc.oneof(
  fc.constantFrom(
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNRESET',
    'EPIPE',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'HPE_INVALID_CHUNK',
    'CERT_HAS_EXPIRED',
    'ETIMEDOUT',
  ),
  fc.stringMatching(/^[A-Z_]{3,12}$/),
  fc.constant(undefined),
)

// How the same failure reaches fetchy: undici's own error, or fetch's TypeError that carries it as its cause.
function failureOf(code: string | undefined, wrapped: boolean): Error {
  if (code === undefined) {
    return wrapped ? new TypeError('fetch failed', { cause: new Error('x') }) : new TypeError('x')
  }

  return wrapped ? fetchFailure(code) : undiciFailure(code)
}

function build(factory: TestTransportFactory, authenticator?: Authenticator) {
  const builder = newClient().baseURL('http://api.test').transportFactory(factory)

  return (authenticator === undefined ? builder : builder.authenticator(authenticator)).build().create(ItemsAPI)
}

// One way a call fails: the error it ends in, the authenticator that makes it, and what the transport does.
interface Failure {
  expected: new (...args: never[]) => Error
  authenticator?: Authenticator
  arrange: (transport: TestTransportFactory['transports'][number]) => void
}

// A 200 whose body fails halfway, as a connection dropped while the body is read does.
function brokenBody(failure: Error): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(failure)
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

// The class a failed body read ends as, for each code the `code` arbitrary lists by name.
const EXPECTED: Record<string, new (...args: never[]) => Error> = {
  none: ErrFetchyConversion,
  ECONNREFUSED: ErrFetchyConversion,
  ENOTFOUND: ErrFetchyConversion,
  EAI_AGAIN: ErrFetchyConversion,
  CERT_HAS_EXPIRED: ErrFetchyConversion,
  ETIMEDOUT: ErrFetchyConversion,
  ECONNRESET: ErrFetchyConnectionLost,
  EPIPE: ErrFetchyConnectionLost,
  UND_ERR_SOCKET: ErrFetchyConnectionLost,
  UND_ERR_HEADERS_TIMEOUT: ErrFetchyTimeout,
  UND_ERR_BODY_TIMEOUT: ErrFetchyTimeout,
  HPE_INVALID_CHUNK: ErrFetchyInvalidResponse,
}

describe('errors (property)', () => {
  // The query string often carries credentials, and a message goes to logs, and an error serialized as JSON goes
  // wherever a logger sends it.
  it.prop([secret, code, fc.boolean(), fc.constantFrom('transport', 'status', 'attempts', 'follow-up', 'conversion')])(
    'never puts the query string in a message or in JSON',
    async (token, transportCode, wrapped, source) => {
      const factory = new TestTransportFactory()
      const failures: Record<typeof source, Failure> = {
        transport: {
          expected: ErrFetchyTransport,
          arrange: transport => transport.willFail(failureOf(transportCode, wrapped)),
        },
        status: {
          expected: ErrFetchyHTTP,
          arrange: transport => transport.willRespond(fakeJSONResponse(500, {})),
        },
        attempts: {
          expected: ErrFetchyTooManyAuthenticationAttempts,
          authenticator: { authenticate: request => Promise.resolve(request.clone()) },
          arrange: transport => {
            for (let i = 0; i < 4; i++) {
              transport.willRespond(fakeJSONResponse(401, {}))
            }
          },
        },
        'follow-up': {
          expected: ErrFetchyFollowUpNotSent,
          authenticator: {
            authenticate(request) {
              const followUp = request.clone()
              followUp.origin = 'https://other.test'
              return Promise.resolve(followUp)
            },
          },
          arrange: transport => transport.willRespond(fakeJSONResponse(401, {})),
        },
        conversion: {
          expected: ErrFetchyConversion,
          arrange: transport =>
            transport.willRespond(
              new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
            ),
        },
      }
      const failure = failures[source]

      const api = build(factory, failure.authenticator)
      failure.arrange(factory.transports[0])

      const error: unknown = await api.get('1', token).catch((thrown: unknown) => thrown)

      expect(error).toBeInstanceOf(failure.expected)
      expect((error as Error).message).not.toContain(token)
      expect(JSON.stringify(error)).not.toContain(token)
    },
  )

  // A body that fails while it is read ends the call as the transport failure its code names, or as ErrFetchyConversion
  // around the failure, never as the raw error.
  it.prop([code, fc.boolean()])(
    'ends a failed body read as a transport error, or as ErrFetchyConversion around the failure',
    async (transportCode, wrapped) => {
      const factory = new TestTransportFactory()
      const api = build(factory)
      const failure = failureOf(transportCode, wrapped)
      factory.transports[0].willRespond(brokenBody(failure))

      const error: unknown = await api.get('1', 'x').catch((thrown: unknown) => thrown)

      if (error instanceof ErrFetchyConversion) {
        expect(error.cause).toBe(failure)
      } else {
        expect(error).toBeInstanceOf(ErrFetchyTransport)
        expect((error as ErrFetchyTransport).transportCode).toBe(transportCode)
      }

      const key = transportCode ?? 'none'

      if (key in EXPECTED) {
        expect((error as Error).constructor).toBe(EXPECTED[key])
      }
    },
  )

  // The caller diagnoses a failed send from its cause and its code, so both must reach the error as the transport gave
  // them.
  it.prop([code, fc.boolean()])('keeps a send failure as the cause', async (transportCode, wrapped) => {
    const factory = new TestTransportFactory()
    const api = build(factory)
    const failure = failureOf(transportCode, wrapped)
    factory.transports[0].willFail(failure)

    const error: unknown = await api.get('1', 'x').catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(ErrFetchyTransport)
    expect((error as ErrFetchyTransport).cause).toBe(failure)
    expect((error as ErrFetchyTransport).transportCode).toBe(transportCode)
  })

  // A connection that answered 200 did open. Telling the caller it never did sends them to debug DNS and firewalls
  // instead of the stream that dropped.
  it.prop([code, fc.boolean(), fc.constantFrom('raw', 'json')])(
    'never reports a body read as a connection that never opened',
    async (transportCode, wrapped, converter) => {
      const factory = new TestTransportFactory()
      const api = build(factory)
      factory.transports[0].willRespond(brokenBody(failureOf(transportCode, wrapped)))

      const error: unknown =
        converter === 'raw'
          ? await api
              .raw('1', 'x')
              .then(response => response.arrayBuffer())
              .catch((thrown: unknown) => thrown)
          : await api.get('1', 'x').catch((thrown: unknown) => thrown)

      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(ErrFetchyConnectionFailed)
    },
  )
})
