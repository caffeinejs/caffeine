import { describe, expect, inject, it } from 'vitest'

import {
  API,
  Body,
  Field,
  FormURLEncoded,
  GET,
  Multipart,
  newClient,
  Param,
  Params,
  Part,
  POST,
  Query,
} from '../index.js'

const { primary, secondary } = inject('fetchyOrigins')

// What the fixture's /echo route reports about the request it received.
interface Echo {
  method: string
  target: string
  origin: string
  headers: Record<string, string>
  body: string | null
  parts: unknown[]
}

@API()
class EchoAPI {
  @POST('/echo')
  @Params([Body()])
  json!: (body: unknown) => Promise<Echo>

  @GET('/echo/{id}?fixed=1')
  @Params([Param('id'), Query('q')])
  get!: (id: string, q: string[]) => Promise<Echo>

  @POST('/echo')
  @Multipart()
  @Params([Part('title'), Part('tag'), Part('file')])
  upload!: (title: string, tag: string[], file: File) => Promise<Echo>

  @POST('/echo')
  @FormURLEncoded()
  @Params([Field('q'), Field('note')])
  form!: (q: string, note: string) => Promise<Echo>

  @POST('/redirect/{code}/{where}')
  @Params([Param('code'), Param('where'), Body()])
  redirect!: (code: number, where: string, body: string) => Promise<Echo>
}

const api = newClient().baseURL(primary).build().create(EchoAPI)

describe('requests', () => {
  it('round-trips a JSON body through a decorated client', async () => {
    const input = { id: 7, name: 'café' }

    const echo = await api.json(input)

    expect(echo.method).toBe('POST')
    expect(echo.headers['content-type']).toBe('application/json')
    expect(echo.body).toBe('{"id":7,"name":"café"}')
  })

  it('preserves encoded path bytes and ordered query values on the wire', async () => {
    const echo = await api.get('a/b %é', ['x y', "+&!'"])

    expect(echo.target).toBe('/echo/a%2Fb%20%25%C3%A9?fixed=1&q=x%20y&q=%2B%26%21%27')
  })

  it("sends text, repeated parts and file bytes under the browser's multipart boundary", async () => {
    const file = new File([Uint8Array.of(0, 255, 13, 10)], 'sample.bin', { type: 'application/octet-stream' })

    const echo = await api.upload('café', ['one', 'two'], file)

    expect(echo.method).toBe('POST')
    expect(echo.headers['content-type']).toMatch(/^multipart\/form-data;\s*boundary=.+$/i)
    expect(echo.parts).toEqual([
      { name: 'title', value: 'café' },
      { name: 'tag', value: 'one' },
      { name: 'tag', value: 'two' },
      { name: 'file', filename: 'sample.bin', type: 'application/octet-stream', bytes: [0, 255, 13, 10] },
    ])
  })

  it('encodes form fields with plus for spaces and escapes a literal plus', async () => {
    const echo = await api.form('a b+c', 'é&=')

    expect(echo.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(echo.body).toBe('q=a+b%2Bc&note=%C3%A9%26%3D')
  })

  it.each([
    [301, 'same'],
    [301, 'cross'],
    [302, 'same'],
    [302, 'cross'],
    [307, 'same'],
    [307, 'cross'],
    [308, 'same'],
    [308, 'cross'],
  ])('follows a %i redirect to the %s origin with the expected method and body', async (code, where) => {
    const echo = await api.redirect(code, where, 'keep me')

    expect(echo.target).toBe('/echo/redirect')
    expect(echo.origin).toBe(where === 'same' ? primary : secondary)
    expect([echo.method, echo.body]).toEqual(code === 301 || code === 302 ? ['GET', ''] : ['POST', 'keep me'])
  })
})
