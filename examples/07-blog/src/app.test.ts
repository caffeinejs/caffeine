import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib'

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

import { buildApp } from './app.js'

const POST = '/posts/hello-caffeine'
const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

const DECODE: Record<string, (bytes: Buffer) => Buffer> = {
  br: brotliDecompressSync,
  gzip: gunzipSync,
  zstd: zstdDecompressSync,
}

describe('the blog', () => {
  const app = buildApp(inject('site'))

  beforeAll(async () => {
    await app.bootstrap()
  })

  afterAll(async () => {
    await app.close()
  })

  it('serves a post as Markdown to a client that asks for it, so agents read the source rather than the page', async () => {
    const res = await app.request(POST, { headers: { accept: 'text/markdown' } })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(res.headers.get('vary')).toBe('Accept, Accept-Encoding')
    const body = await res.text()
    expect(body).toContain('# Hello, Caffeine')
    expect(body).toContain('![A cup of espresso](/images/espresso.svg)')
  })

  it('serves the same URL as HTML to a browser', async () => {
    const res = await app.request(POST, { headers: { accept: BROWSER } })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('vary')).toBe('Accept, Accept-Encoding')
    expect(await res.text()).toContain('<img src="/images/espresso.svg" alt="A cup of espresso">')
  })

  it("serves a post's image at the URL both formats point to", async () => {
    const res = await app.request('/images/espresso.svg')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/svg+xml')
  })

  it('serves HTML to a client that accepts anything, because HTML is the first format the mount lists', async () => {
    const res = await app.request(POST, { headers: { accept: '*/*' } })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
  })

  it('serves the home page as HTML even to a client that asks for Markdown, since it has no Markdown version', async () => {
    const res = await app.request('/', { headers: { accept: 'text/markdown' } })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
  })

  it.each(['br', 'gzip', 'zstd'])('answers %s with a variant that decodes to the page', async encoding => {
    const identity = await app.request(POST, { headers: { accept: BROWSER } })
    const res = await app.request(POST, { headers: { accept: BROWSER, 'accept-encoding': encoding } })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe(encoding)
    const decoded = DECODE[encoding]!(Buffer.from(await res.arrayBuffer())).toString('utf8')
    expect(decoded).toBe(await identity.text())
  })
})
