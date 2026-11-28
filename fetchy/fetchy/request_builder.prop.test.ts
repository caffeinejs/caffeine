import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { newClient } from './client_builder.js'
import { API } from './decorators/api.js'
import { Params } from './decorators/params.js'
import { Param } from './decorators/params/param.js'
import { Query } from './decorators/params/query.js'
import { QueryName } from './decorators/params/query_name.js'
import { GET } from './decorators/verbs.js'
import { ErrFetchyInvalidArgument, ErrFetchyInvalidPathArgument } from './errors.js'
import { noop } from './noop.js'
import type { FetchyRequest } from './request.js'
import type { Transport } from './transport.js'
import { fakeJSONResponse } from './transport.testkit.js'

@API('/')
class RequestAPI {
  @GET('/a/{x}/b')
  @Params([Param('x'), Query('q')])
  path(_x: unknown, _q?: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/q')
  @Params([Query('q')])
  query(_q: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/m')
  @Params([Query()])
  map(_entries: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/n')
  @Params([QueryName()])
  name(_name: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/s?t=u')
  @Params([Query('q')])
  written(_q: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/s?')
  @Params([Query('q')])
  open(_q: unknown): Promise<unknown> {
    return noop()
  }

  @GET('/s?t=u&')
  @Params([Query('q')])
  writtenOpen(_q: unknown): Promise<unknown> {
    return noop()
  }
}

let last: FetchyRequest | undefined

const transport: Transport = {
  send(request) {
    last = request
    return Promise.resolve(fakeJSONResponse(200, {}))
  },
}

const api = newClient()
  .baseURL('http://api.test')
  .transportFactory({ provide: () => transport })
  .build()
  .create(RequestAPI)

// The request the call sent.
async function sent(call: Promise<unknown>): Promise<FetchyRequest> {
  await call
  return last!
}

const MOVING = ['', '.', '..']

// Characters that a URL gives a meaning to, mixed with any grapheme.
const text = fc.string({
  unit: fc.oneof(
    fc.constantFrom(...Array.from("!'()*%/?#&=+ ~.-_")),
    fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }),
  ),
  maxLength: 10,
})
const queryValue = fc.oneof(
  text,
  fc.array(fc.oneof(text, fc.constant(null), fc.constant(undefined))),
  fc.constant(null),
  fc.constant(undefined),
)

function present(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value]
  return values.filter(v => v !== null && v !== undefined).map(String)
}

describe('RequestBuilder (property)', () => {
  // An argument that can leave its segment sends the call to another route, which a DELETE makes destructive.
  it.prop([text])('keeps a path argument whole in its own segment', async x => {
    if (MOVING.includes(x)) {
      await expect(api.path(x)).rejects.toBeInstanceOf(ErrFetchyInvalidPathArgument)
      return
    }

    const segments = (await sent(api.path(x))).path.split('/')

    expect(segments).toHaveLength(4)
    expect(decodeURIComponent(segments[2])).toBe(x)
  })

  // A URL the parser rewrites is not the URL the caller asked for: the server would receive a different route.
  it.prop([text, text])('builds a URL that a URL parser leaves as it is', async (x, q) => {
    fc.pre(!MOVING.includes(x))

    const request = await sent(api.path(x, q))

    expect(new URL(request.url).href).toBe(request.url)
    expect(request.path).toMatch(/^[A-Za-z0-9\-._~%=&?/!'()*]*$/)
  })

  // A value the server reads back different from the one sent is data corruption that no error reports.
  it.prop([queryValue])('round-trips every query value', async value => {
    const request = await sent(api.query(value))

    expect(new URL(request.url).searchParams.getAll('q')).toEqual(present(value))
  })

  it.prop([text, queryValue])('round-trips every value of a keyless Query() Map', async (key, value) => {
    const request = await sent(api.map(new Map([[key, value]])))

    expect(new URL(request.url).searchParams.getAll(key)).toEqual(present(value))
  })

  // A path that writes its own query must keep it, and the arguments continue it rather than start a second one.
  it.prop([fc.constantFrom('query', 'written', 'open', 'writtenOpen'), text])(
    'continues the query the path writes',
    async (operation, value) => {
      const request = await sent(api[operation](value))
      const written = operation === 'written' || operation === 'writtenOpen' ? [['t', 'u']] : []

      expect(request.path.split('?')).toHaveLength(2)
      expect([...new URL(request.url).searchParams]).toEqual([...written, ['q', value]])
    },
  )

  // A lone surrogate cannot be encoded into a URL. The caller needs an error that names the fix, and a bare URIError
  // names nothing.
  it.prop([fc.string({ unit: fc.integer({ min: 0, max: 0xffff }).map(code => String.fromCharCode(code)) })])(
    'refuses an argument holding a lone surrogate, and builds every other one',
    async s => {
      fc.pre(!MOVING.includes(s))

      // Each call, with the first line its error carries: the declared route and the `@Params` index of the argument.
      const calls: [() => Promise<unknown>, string][] = [
        [() => api.path(s), 'Cannot build request "GET /a/{x}/b": the argument for "{x}"'],
        [() => api.query(s), 'Cannot build request "GET /q": the argument for Query("q")'],
        [() => api.map(new Map([[s, 'v']])), 'Cannot build request "GET /m": the Query() argument at index 0'],
        [() => api.map(new Map([['k', s]])), 'Cannot build request "GET /m": the Query() argument at index 0'],
        [() => api.name(s), 'Cannot build request "GET /n": the QueryName() argument at index 0'],
      ]

      for (const [call, position] of calls) {
        if (s.isWellFormed()) {
          await expect(call()).resolves.toEqual({})
        } else {
          const error: unknown = await call().catch((thrown: unknown) => thrown)

          expect(error).toBeInstanceOf(ErrFetchyInvalidArgument)
          expect((error as ErrFetchyInvalidArgument).code).toBe('ERR_FETCHY_INVALID_ARGUMENT')
          expect((error as ErrFetchyInvalidArgument).message).not.toContain(s)
          expect((error as ErrFetchyInvalidArgument).message.split('\n')[0]).toBe(
            `${position} holds a lone surrogate, which a URL cannot carry`,
          )
        }
      }
    },
  )
})
