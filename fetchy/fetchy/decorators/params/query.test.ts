import { describe, expect, it } from 'vitest'

import { newClient } from '../../client_builder.js'
import { ErrFetchyInvalidArgument } from '../../errors.js'
import { fakeJSONResponse, TestTransportFactory } from '../../transport.testkit.js'
import { API } from '../api.js'
import { Params } from '../params.js'
import { GET } from '../verbs.js'
import { kQueryString, Query, type QueryString } from './query.js'

@API()
class SearchAPI {
  @GET('/search')
  @Params([Query()])
  search!: (query: unknown) => Promise<unknown>

  @GET('/search?type=user')
  @Params([Query('q'), Query()])
  users!: (q: string, query: unknown) => Promise<unknown>
}

async function callSearch(call: (api: SearchAPI) => Promise<unknown>) {
  const transportFactory = new TestTransportFactory()
  const api = newClient().baseURL('http://example.test').transportFactory(transportFactory).build().create(SearchAPI)
  const transport = transportFactory.transports[0]
  transport.willRespond(fakeJSONResponse(200, {}))

  const error = await call(api).then(
    () => undefined,
    (err: unknown) => err,
  )

  return { error, transport }
}

class Filter implements QueryString {
  constructor(private readonly written: unknown) {}

  [kQueryString](): string {
    return this.written as string
  }
}

const AT = 'Cannot build request "GET /search": the Query() argument at index 0'

async function expectRefusal(value: unknown, firstLine: string) {
  const { error, transport } = await callSearch(api => api.search(value))

  expect(error).toBeInstanceOf(ErrFetchyInvalidArgument)
  expect((error as ErrFetchyInvalidArgument).code).toBe('ERR_FETCHY_INVALID_ARGUMENT')
  expect((error as Error).message.split('\n')[0]).toBe(firstLine)
  expect(transport.sendCount).toBe(0)

  return error as Error
}

describe('Query()', () => {
  it("sends a Map's entries in insertion order, repeating a key for each array element", async () => {
    const { error, transport } = await callSearch(api =>
      api.search(
        new Map<string, unknown>([
          ['page', 1],
          ['tag', ['a', 'b']],
          ['q', 'a b'],
          ['a b&c', 1],
        ]),
      ),
    )

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search?page=1&tag=a&tag=b&q=a%20b&a%20b%26c=1')
  })

  it.each([
    [
      'null and undefined values',
      new Map<string, unknown>([
        ['a', null],
        ['b', undefined],
      ]),
    ],
    ['an empty Map', new Map()],
  ])('adds nothing for Map entries whose value is null or undefined, nor for an empty Map: %s', async (_label, map) => {
    const { error, transport } = await callSearch(api => api.search(map))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search')
  })

  it.each([
    [
      'entries',
      new URLSearchParams([
        ['q', 'a b'],
        ['q', 'c+d'],
        ['p', '(x)'],
        ['empty', ''],
        ['s', "!'~"],
        ['a b&c', '1'],
      ]),
      'http://example.test/search?q=a%20b&q=c%2Bd&p=%28x%29&empty=&s=%21%27~&a%20b%26c=1',
    ],
    ['no entries', new URLSearchParams(), 'http://example.test/search'],
  ])("encodes a URLSearchParams's entries as Query(key) does, a space as %20: %s", async (_label, params, url) => {
    const { error, transport } = await callSearch(api => api.search(params))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe(url)
  })

  it('appends what [kQueryString]() returns as written', async () => {
    const { error, transport } = await callSearch(api => api.search(new Filter('filter[name]=ada&ids=1,2')))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search?filter[name]=ada&ids=1,2')
  })

  it("prefers [kQueryString]() over a Map's entries", async () => {
    class FilterMap extends Map<string, string> implements QueryString {
      [kQueryString](): string {
        return 'y=2'
      }
    }

    const { error, transport } = await callSearch(api => api.search(new FilterMap([['x', '1']])))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search?y=2')
  })

  it.each([
    ['an empty [kQueryString]() result', new Filter('')],
    ['null', null],
    ['undefined', undefined],
  ])('adds nothing for %s', async (_label, value) => {
    const { error, transport } = await callSearch(api => api.search(value))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search')
  })

  it("continues the path's query after keyed entries, in declaration order", async () => {
    const { error, transport } = await callSearch(api => api.users('ada', new Map([['page', 1]])))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search?type=user&q=ada&page=1')
  })

  it('joins a [kQueryString]() result to the keyed entries before it with "&"', async () => {
    const { error, transport } = await callSearch(api => api.users('ada', new Filter('page=1')))

    expect(error).toBeUndefined()
    expect(transport.lastRequest!.url).toBe('http://example.test/search?type=user&q=ada&page=1')
  })

  const NOT_A_QUERY = `${AT} is not a Map, a URLSearchParams or an object with [kQueryString](), got`

  it.each([
    ['a plain object', { page: 1 }, `${NOT_A_QUERY} Object`],
    ['a string', 'page=1', `${NOT_A_QUERY} string`],
    ['an array of pairs', [['page', '1']], `${NOT_A_QUERY} Array`],
  ])(
    'refuses %s, which is not a Map, a URLSearchParams or a QueryString, and sends nothing',
    async (_label, value, firstLine) => {
      await expectRefusal(value, firstLine)
    },
  )

  it.each([
    ['a number', new Filter(42), `${AT} has a [kQueryString]() that returned number, not a string`],
    ['null', new Filter(null), `${AT} has a [kQueryString]() that returned null, not a string`],
  ])('refuses a [kQueryString]() result that is %s, and sends nothing', async (_label, filter, firstLine) => {
    await expectRefusal(filter, firstLine)
  })

  const UNENCODED = `${AT} has a [kQueryString]() that returned a character that must be percent-encoded, such as a space, a quote, "<", ">" or a non-ASCII character`

  it.each([
    [
      '"#"',
      new Filter('token=s3cret#x'),
      `${AT} has a [kQueryString]() that returned a query holding "#", which would end the query and drop every parameter after it`,
    ],
    ['a space', new Filter('token=s3cret a'), UNENCODED],
    ['a newline', new Filter('token=s3cret\nb'), UNENCODED],
    ['a non-ASCII character', new Filter('token=s3cretéb'), UNENCODED],
    // fetch's URL parser encodes these in a query and undici sends them raw.
    ['"\'"', new Filter("token=s3cret'b"), UNENCODED],
    ["'\"'", new Filter('token=s3cret"b'), UNENCODED],
    ['"<"', new Filter('token=s3cret<b'), UNENCODED],
    ['">"', new Filter('token=s3cret>b'), UNENCODED],
  ])('refuses a [kQueryString]() result holding %s, without printing it', async (_label, filter, firstLine) => {
    const error = await expectRefusal(filter, firstLine)

    expect(error.message).not.toContain('s3cret')
  })

  it('tells the caller to encode "\'" too, which encodeURIComponent() leaves alone', async () => {
    const error = await expectRefusal(new Filter("name=O'Brien"), UNENCODED)

    expect(error.message).toContain(`Percent-encode each key and value with encodeURIComponent(), then "'" as "%27"`)
  })
})
