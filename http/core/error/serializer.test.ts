import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { ErrHTTPConflict } from './http.js'
import { mediaTypeEssence, selectMediaType } from './serializer.js'

function orders() {
  return new Router('/orders').post('/:id/pay', () => {
    throw new ErrHTTPConflict('Order 42 is already paid')
  })
}

describe('problem negotiation', () => {
  const app = createWebApplication({ adapter: adapter() })
    .errorHandling(e => e.serializer('text/html', (_ctx, problem) => `<h1>${problem.title}</h1>`))
    .mount(orders())

  beforeAll(() => app.bootstrap())
  afterAll(() => app.close())

  // Cloudflare's rules for agent error pages: the highest q wins, then an exact type over a wildcard, then the
  // first listed, and a wildcard alone shows no preference, so a client that names nothing gets plain JSON.
  it.each([
    ['', 'application/json'],
    ['*/*', 'application/json'],
    ['application/json', 'application/json'],
    ['application/json; charset=utf-8', 'application/json'],
    ['application/problem+json', 'application/problem+json'],
    ['text/markdown', 'text/markdown'],
    ['text/markdown; charset=utf-8', 'text/markdown'],
    ['TEXT/MARKDOWN', 'text/markdown'],
    ['text/*', 'text/markdown'],
    ['application/*', 'application/json'],
    ['application/json, text/markdown;q=0.9', 'application/json'],
    ['application/json;q=0.5, text/markdown', 'text/markdown'],
    ['text/markdown, application/json', 'text/markdown'],
    ['application/json, text/markdown', 'application/json'],
    ['text/markdown, */*', 'text/markdown'],
    ['text/*, application/json', 'application/json'],
    // A quoted parameter value is one value: its comma or semicolon starts neither a range nor a parameter, so
    // the weight after it still counts.
    ['application/json;profile="a,b";q=0.1, text/markdown;q=0.9', 'text/markdown'],
    ['application/json;profile="a,b";q=0, text/markdown;q=0.5', 'text/markdown'],
    ['application/json;profile="a;q=1";q=0.1, text/markdown;q=0.9', 'text/markdown'],
    ['application/json;profile="a\\",b";q=0.1, text/markdown;q=0.9', 'text/markdown'],
    // A header cut off inside a quoted escape still names the range it was in.
    ['application/json;q=0.1, text/markdown;profile="a\\', 'text/markdown'],
    ['application/problem+json;q=0.5, application/json;q=0.4', 'application/problem+json'],
    ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'text/html'],
    // An error never answers 406: a client that accepts nothing offered still learns what failed.
    ['image/png', 'application/json'],
    ['application/json;q=0', 'application/json'],
  ])('answers Accept "%s" with %s', async (accept, mediaType) => {
    const res = await app.request('/orders/42/pay', {
      method: 'POST',
      headers: accept === '' ? {} : { accept },
    })

    expect(res.status).toBe(409)
    expect(res.headers.get('content-type')).toBe(`${mediaType}; charset=utf-8`)
    // One URL, several bodies: a cache keys on Accept or hands Markdown to a JSON client.
    expect(res.headers.get('vary')).toBe('Accept')
  })

  it('sends the same problem in every format', async () => {
    const accept = (value: string) => ({ method: 'POST', headers: { accept: value } })

    const json = (await (await app.request('/orders/42/pay', accept('application/json'))).json()) as object
    const problem = (await (await app.request('/orders/42/pay', accept('application/problem+json'))).json()) as object
    const markdown = await (await app.request('/orders/42/pay', accept('text/markdown'))).text()

    const stable = { type: 'about:blank', title: 'Conflict', status: 409, code: 'ERR_HTTP_CONFLICT' }
    expect(json).toMatchObject({ ...stable, detail: 'Order 42 is already paid' })
    expect(problem).toMatchObject({ ...stable, detail: 'Order 42 is already paid' })
    expect(markdown).toContain('status: 409\ncode: "ERR_HTTP_CONFLICT"\n')
    expect(markdown).toContain('## What happened\n\nOrder 42 is already paid\n')
  })
})

describe('selectMediaType', () => {
  const offered = ['text/html', 'text/markdown']

  it.each([
    ['text/html;q=0.5, text/markdown', 'text/markdown'],
    ['text/markdown, text/html', 'text/markdown'],
    ['text/markdown, text/html, text/markdown', 'text/html'],
    ['text/html, text/markdown', 'text/html'],
    ['*/*', 'text/html'],
    ['text/*, text/markdown', 'text/markdown'],
    ['text/markdown; charset=utf-8', 'text/markdown'],
    ['Text/Markdown', 'text/markdown'],
    [undefined, 'text/html'],
    ['  ', 'text/html'],
    ['image/png', undefined],
    ['text/markdown;q=0', undefined],
    // A q=0 range excludes its type, even where a wildcard accepts everything else.
    ['text/html;q=0, */*', 'text/markdown'],
    ['text/html;q=0, text/markdown;q=0', undefined],
    ['*/*;q=0', undefined],
    // The most specific range rates a type, whatever a broader one says.
    ['text/*;q=0.2, text/markdown;q=0.1', 'text/html'],
    ['text/markdown;q=0.1, text/*;q=0.2', 'text/html'],
    ['*/*;q=0.9, text/html;q=0.1', 'text/markdown'],
    // What an agent and a browser send.
    ['text/markdown, text/html;q=0.9', 'text/markdown'],
    ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'text/html'],
    ['text/html;q=0.5, text/markdown;q=0.8', 'text/markdown'],
    ['text/html;q=0.001, text/markdown;q=0', 'text/html'],
    // The weight's name and the space around it are read as RFC 9110 allows.
    ['text/html;Q=0.1, text/markdown;q=0.5', 'text/markdown'],
    ['text/html ; q=0.1 , text/markdown ; q=0.5', 'text/markdown'],
    ['text/html;level=1;q=0.1, text/markdown;q=0.5', 'text/markdown'],
    // A weight above 1 lies outside RFC 9110's grammar, which says nothing of how to read one: it is read as written,
    // so it outranks a weight of 1 listed before it.
    ['text/html, text/markdown;q=2', 'text/markdown'],
    // A tab is whitespace around a parameter, as a space is.
    ['text/html;\tq=0, text/markdown;q=0.5', 'text/markdown'],
  ])('answers Accept %s with %s', (accept, expected) => {
    expect(selectMediaType(accept, offered)).toBe(expected)
  })
})

describe('mediaTypeEssence', () => {
  it.each([
    ['application/json', 'application/json'],
    ['Application/JSON', 'application/json'],
    ['application/json; charset=utf-8', 'application/json'],
    ['  Multipart/Form-Data ;boundary=X', 'multipart/form-data'],
    ['text/plain;', 'text/plain'],
    [';charset=utf-8', ''],
    ['', ''],
  ])('reads %j as %j', (value, essence) => {
    expect(mediaTypeEssence(value)).toBe(essence)
  })
})
