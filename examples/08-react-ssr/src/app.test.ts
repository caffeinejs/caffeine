import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest'

import { buildApp } from './app.js'
import { builtFrontEnd } from './front_end/built.js'

const FORM = { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' }

describe('the shop', () => {
  let app: ReturnType<typeof buildApp>

  beforeEach(async () => {
    app = buildApp(await builtFrontEnd(inject('build')))
    await app.bootstrap()
  })

  afterEach(async () => {
    await app.close()
  })

  /** Submits the form the product page shows, as a browser does: to its action, under the names of its fields. */
  async function submit(author: string, text: string, headers: Record<string, string> = FORM): Promise<Response> {
    const page = await (await app.request('/products/filter')).text()
    const [, action, method] = /<form action="([^"]+)" method="([^"]+)">/.exec(page)!
    const [first, second] = [...page.matchAll(/<input[^>]* name="([^"]+)"/g)].map(([, name]) => name!)

    return app.request(action!, {
      method: method!.toUpperCase(),
      headers,
      body: new URLSearchParams({ [first!]: author, [second!]: text }),
    })
  }

  async function reviews(): Promise<unknown> {
    return pageData(await (await app.request('/products/filter')).text()).props.reviews
  }

  it('answers the list as a complete document', async () => {
    const res = await app.request('/')
    const body = await res.text()

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(body.startsWith('<!DOCTYPE html><html lang="en">')).toBe(true)
    expect([...body.matchAll(/<a href="([^"]+)">/g)].map(([, href]) => href)).toEqual([
      '/products/espresso',
      '/products/filter',
      '/products/kettle',
    ])
  })

  it('serves the script and the stylesheet a page names, for the browser to keep', async () => {
    const body = await (await app.request('/')).text()
    const script = await app.request(/<script type="module" src="([^"]+)"/.exec(body)![1]!)
    const stylesheet = await app.request(/<link rel="stylesheet" href="([^"]+)"/.exec(body)![1]!)

    expect(script.status).toBe(200)
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(script.headers.get('cache-control')).toContain('immutable')
    expect(stylesheet.status).toBe(200)
    expect(stylesheet.headers.get('content-type')).toBe('text/css; charset=utf-8')
    expect(stylesheet.headers.get('cache-control')).toContain('immutable')
  })

  it('gives the browser the props the server rendered with, so it can hydrate the page', async () => {
    const body = await (await app.request('/products/kettle')).text()

    expect(pageData(body)).toEqual({
      page: 'Product',
      props: {
        product: {
          id: 'kettle',
          name: 'Gooseneck kettle',
          description: 'A slow, steady pour for filter coffee.',
          price: 5900,
        },
        reviews: [],
      },
      stylesheets: [/<link rel="stylesheet" href="([^"]+)"/.exec(body)![1]],
    })
  })

  it('shows a review that holds markup as text, in the page and in its data', async () => {
    const text = '</script><script>alert(1)</script>'
    await submit('Ada', text)

    const body = await (await app.request('/products/filter')).text()

    expect(body).not.toContain('<script>alert(1)')
    expect(body).toContain('<p>&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>')
    expect(pageData(body).props.reviews).toEqual([{ author: 'Ada', text }])
  })

  it('adds a review and sends the browser back to the product', async () => {
    const res = await submit(' Ada ', 'Bright.')

    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/products/filter')
    expect(await reviews()).toEqual([{ author: 'Ada', text: 'Bright.' }])
  })

  it.each([
    { author: 'Ada', text: '   ' },
    { author: ' ', text: 'Bright.' },
  ])('shows a blank review again with what was typed, and adds nothing: %o', async ({ author, text }) => {
    const res = await submit(author, text)
    const body = await res.text()

    expect(res.status).toBe(422)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect([...body.matchAll(/<input[^>]* value="([^"]*)"/g)].map(([, value]) => value)).toEqual([author, text])
    expect(body).toContain('role="alert"')
    expect(await reviews()).toEqual([])
  })

  it.each([
    { field: 'name', author: 'a'.repeat(81), text: 'Bright.' },
    { field: 'text', author: 'Ada', text: 'a'.repeat(501) },
  ])('refuses a review whose $field is over its limit', async ({ author, text }) => {
    const res = await submit(author, text)

    expect(res.status).toBe(422)
    expect(await reviews()).toEqual([])
  })

  it('refuses a review posted from another site', async () => {
    const res = await submit('Eve', 'Spam.', { ...FORM, 'sec-fetch-site': 'cross-site' })

    expect(res.status).toBe(403)
    expect(await reviews()).toEqual([])
  })

  it.each(['/products/tea', '/nowhere'])('answers %s with the 404 page', async path => {
    const res = await app.request(path)

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(pageData(await res.text()).page).toBe('NotFound')
  })
})

/** What the page hands the browser, read as the browser does: up to the first `</script>`. */
function pageData(body: string): { page: string; props: Record<string, unknown>; stylesheets: string[] } {
  return JSON.parse(/<script id="page-data" type="application\/json">(.*?)<\/script>/s.exec(body)![1]!)
}
