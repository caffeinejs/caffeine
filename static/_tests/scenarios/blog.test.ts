import { readFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib'

import { Router, type WebApplication } from '@caffeinejs/http'
import type { NodeAdapter } from '@caffeinejs/http-node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { staticFiles, type MountOptions, type Negotiation } from '../../index.js'
import { blog, CURL, isolated, NAVIGATION, PROBE, XHR } from './_headers.js'

/** A Markdown-reading agent: Markdown first, HTML next, anything last. */
const AGENT = { accept: 'text/markdown, text/html;q=0.9, */*;q=0.8' }

const HTML_TYPE = 'text/html; charset=utf-8'
const MARKDOWN_TYPE = 'text/markdown; charset=utf-8'
const NEGOTIATED_VARY = 'Accept, Accept-Encoding'

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

const DECODERS = {
  br: brotliDecompressSync,
  gzip: gunzipSync,
  zstd: zstdDecompressSync,
} as const

/** The bytes of `path` in the built blog: what a response for it must carry. */
const source = (path: string) => readFile(join(blog, path))

/** A request over a real socket, `path` sent as written, the body kept as the bytes on the wire. */
function send(origin: string, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
  const { hostname, port } = new URL(origin)

  return new Promise((resolve, reject) => {
    httpRequest({ host: hostname, port, path, method, headers }, res => {
      // A connection cut mid-body errors the response, not the request.
      res.once('error', reject)
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }))
    })
      .on('error', reject)
      .end()
  })
}

/** The blog mounted at `prefix`: its stylesheet fingerprinted, its drafts excluded, each HTML post pointing at its Markdown. */
function mount(prefix: string, negotiate: Negotiation): MountOptions {
  const base = prefix.replace(/\/$/, '')

  return {
    prefix,
    anonymous: true,
    immutable: ['assets/**'],
    exclude: ['drafts'],
    negotiate,
    headers: (_file, path) =>
      path.startsWith('posts/') && path.endsWith('.html')
        ? { link: `<${base}/${path.slice(0, -'.html'.length)}.md>; rel="alternate"; type="text/markdown"` }
        : undefined,
  }
}

type BlogApp = WebApplication<never, never, unknown, NodeAdapter>

/** Listens on a free local port and returns its origin. */
async function start(app: BlogApp): Promise<string> {
  return (await app.run()).address.origin
}

/** An application that routes only the blog mounted with `options`. */
function blogApp(options: MountOptions): BlogApp {
  return isolated()
    .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
    .use(staticFiles(s => s.serve(blog, options))) as BlogApp
}

/** The JSON problem a reply carries. */
function problemOf(reply: Reply): { status?: number; code?: string } {
  return JSON.parse(reply.body.toString('utf8')) as { status?: number; code?: string }
}

describe('a blog serving each post as HTML or Markdown by Accept', () => {
  let app: BlogApp
  let origin: string

  beforeAll(async () => {
    app = blogApp(mount('/', { extensions: ['.html', '.md'] }))
    origin = await start(app)
  })

  afterAll(async () => {
    await app.close()
  })

  it('gives a browser navigation the HTML page', async () => {
    const res = await send(origin, '/posts/hello-world', NAVIGATION)

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe(HTML_TYPE)
    expect(res.body.equals(await source('posts/hello-world.html'))).toBe(true)
    expect(res.headers.vary).toBe(NEGOTIATED_VARY)
    expect(res.headers['cache-control']).toBe('public, no-cache')
    expect(res.headers.link).toBe('</posts/hello-world.md>; rel="alternate"; type="text/markdown"')
  })

  it('gives an agent asking for Markdown the Markdown source', async () => {
    const res = await send(origin, '/posts/hello-world', AGENT)

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe(MARKDOWN_TYPE)
    expect(res.body.equals(await source('posts/hello-world.md'))).toBe(true)
    expect(res.headers.vary).toBe(NEGOTIATED_VARY)
    expect(res.headers.link).toBe(undefined)
  })

  it.each<[string | undefined, 'html' | 'md']>([
    [undefined, 'html'],
    ['', 'html'],
    ['*/*', 'html'],
    ['text/*', 'html'],
    ['text/markdown', 'md'],
    ['TEXT/MARKDOWN', 'md'],
    ['text/markdown; charset=utf-8', 'md'],
    ['text/html;q=0.5, text/markdown', 'md'],
    ['text/markdown;q=0.4, text/html;q=0.8', 'html'],
    ['text/html;q=0, */*', 'md'],
    ['text/markdown;q=0, */*', 'html'],
    ['text/*, text/markdown', 'md'],
    ['application/json', 'html'],
    ['image/png', 'html'],
  ])('answers Accept %j with the %s representation', async (accept, expected) => {
    const res = await send(origin, '/posts/hello-world', accept === undefined ? {} : { accept })

    expect(res.status).toBe(200)
    expect(res.body.equals(await source(`posts/hello-world.${expected}`))).toBe(true)
    expect(res.headers.vary).toBe(NEGOTIATED_VARY)
  })

  it('negotiates the home page and the archive at their directory URLs', async () => {
    const cases: [string, Record<string, string>, string][] = [
      ['/', AGENT, 'index.md'],
      ['/', NAVIGATION, 'index.html'],
      ['/index', AGENT, 'index.md'],
      ['/index', NAVIGATION, 'index.html'],
      ['/posts/', AGENT, 'posts/index.md'],
      ['/posts/', NAVIGATION, 'posts/index.html'],
    ]

    for (const [path, headers, file] of cases) {
      const res = await send(origin, path, headers)

      expect(res.status, `${path} -> ${file}`).toBe(200)
      expect(res.body.equals(await source(file)), `${path} -> ${file}`).toBe(true)
    }

    const redirect = await send(origin, '/posts', AGENT)
    expect(redirect.status).toBe(301)
    expect(redirect.headers.location).toBe('/posts/')
  })

  it('answers a trailing slash on a post as the post', async () => {
    const res = await send(origin, '/posts/hello-world/', AGENT)

    expect(res.status).toBe(200)
    expect(res.body.equals(await source('posts/hello-world.md'))).toBe(true)
  })

  it('keeps each representation at its own URL whatever Accept says', async () => {
    const markdown = await send(origin, '/posts/hello-world.md', NAVIGATION)
    expect(markdown.status).toBe(200)
    expect(markdown.body.equals(await source('posts/hello-world.md'))).toBe(true)
    expect(markdown.headers.vary).toBe('Accept-Encoding')

    const html = await send(origin, '/posts/hello-world.html', AGENT)
    expect(html.status).toBe(200)
    expect(html.body.equals(await source('posts/hello-world.html'))).toBe(true)
    expect(html.headers.vary).toBe('Accept-Encoding')
  })

  it('gives a page with one representation no extensionless URL', async () => {
    for (const path of ['/about', '/posts/changelog']) {
      for (const headers of [AGENT, NAVIGATION]) {
        expect((await send(origin, path, headers)).status, path).toBe(404)
      }
    }

    const html = await send(origin, '/about.html', AGENT)
    expect(html.status).toBe(200)
    expect(html.headers['content-type']).toBe(HTML_TYPE)
    expect(html.body.equals(await source('about.html'))).toBe(true)

    const markdown = await send(origin, '/posts/changelog.md', NAVIGATION)
    expect(markdown.status).toBe(200)
    expect(markdown.headers['content-type']).toBe(MARKDOWN_TYPE)
    expect(markdown.body.equals(await source('posts/changelog.md'))).toBe(true)
  })

  it('never serves a draft', async () => {
    for (const path of ['/drafts/wip', '/drafts/wip.md', '/drafts/wip.html']) {
      expect((await send(origin, path, AGENT)).status, path).toBe(404)
    }
  })

  it('renders a missing post as a Markdown problem to an agent and JSON to a browser', async () => {
    const agent = await send(origin, '/posts/nope', AGENT)
    expect(agent.status).toBe(404)
    expect(agent.headers['content-type']).toBe(MARKDOWN_TYPE)
    const lines = agent.body.toString('utf8').split('\n')
    expect(lines).toContain('status: 404')
    expect(lines).toContain('code: "ERR_HTTP_NOT_FOUND"')

    const browser = await send(origin, '/posts/nope', NAVIGATION)
    expect(browser.status).toBe(404)
    expect(browser.headers['content-type']).toMatch(/^application\/json(;|$)/)
    expect(problemOf(browser)).toMatchObject({ status: 404, code: 'ERR_HTTP_NOT_FOUND' })
  })

  it('answers HEAD with the chosen representation’s headers and no body', async () => {
    const markdown = await source('posts/hello-world.md')
    const res = await send(origin, '/posts/hello-world', AGENT, 'HEAD')

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe(MARKDOWN_TYPE)
    expect(res.headers['content-length']).toBe(String(markdown.length))
    expect(res.body.length).toBe(0)
  })

  it.each([
    ['br', 'agent', AGENT, 'posts/hello-world.md'],
    ['br', 'browser', NAVIGATION, 'posts/hello-world.html'],
    ['gzip', 'agent', AGENT, 'posts/hello-world.md'],
    ['gzip', 'browser', NAVIGATION, 'posts/hello-world.html'],
    ['zstd', 'agent', AGENT, 'posts/hello-world.md'],
    ['zstd', 'browser', NAVIGATION, 'posts/hello-world.html'],
  ] as const)('sends the chosen representation in %s to a %s', async (coding, _client, headers, file) => {
    const res = await send(origin, '/posts/hello-world', { ...headers, 'accept-encoding': coding })

    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBe(coding)
    expect(DECODERS[coding](res.body).equals(await source(file))).toBe(true)
    expect(res.headers.vary).toBe(NEGOTIATED_VARY)
  })

  it('sends a post too small to compress as identity', async () => {
    const res = await send(origin, '/posts/negotiation-basics', { ...AGENT, 'accept-encoding': 'br, gzip, zstd' })

    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBe(undefined)
    expect(res.body.equals(await source('posts/negotiation-basics.md'))).toBe(true)
  })

  it('revalidates against the representation the client gets', async () => {
    const markdownTag = (await send(origin, '/posts/hello-world', AGENT)).headers.etag
    const htmlTag = (await send(origin, '/posts/hello-world', NAVIGATION)).headers.etag

    expect(markdownTag).toBeTypeOf('string')
    expect(htmlTag).toBeTypeOf('string')
    expect(markdownTag).not.toBe(htmlTag)

    const same = await send(origin, '/posts/hello-world', { ...AGENT, 'if-none-match': markdownTag! })
    expect(same.status).toBe(304)
    expect(same.body.length).toBe(0)
    expect(same.headers.vary).toBe(NEGOTIATED_VARY)

    const other = await send(origin, '/posts/hello-world', { ...NAVIGATION, 'if-none-match': markdownTag! })
    expect(other.status).toBe(200)
    expect(other.body.equals(await source('posts/hello-world.html'))).toBe(true)

    // A client that now accepts brotli holds the identity's tag, which the brotli copy must not match.
    const brotli = await send(origin, '/posts/hello-world', {
      ...AGENT,
      'accept-encoding': 'br',
      'if-none-match': markdownTag!,
    })
    expect(brotli.status).toBe(200)
    expect(brotli.headers['content-encoding']).toBe('br')
    expect(brotli.headers.etag).toBeTypeOf('string')
    expect(brotli.headers.etag).not.toBe(markdownTag)
    const brotliHit = await send(origin, '/posts/hello-world', {
      ...AGENT,
      'accept-encoding': 'br',
      'if-none-match': brotli.headers.etag!,
    })
    expect(brotliHit.status).toBe(304)
  })

  it('resumes a Markdown download against its own validator', async () => {
    const markdown = await source('posts/hello-world.md')

    const markdownTag = (await send(origin, '/posts/hello-world', AGENT)).headers.etag
    const partial = await send(origin, '/posts/hello-world', { ...AGENT, range: 'bytes=0-6', 'if-range': markdownTag! })
    expect(partial.status).toBe(206)
    expect(partial.headers['content-range']).toBe(`bytes 0-6/${markdown.length}`)
    expect(partial.body.equals(markdown.subarray(0, 7))).toBe(true)

    const htmlTag = (await send(origin, '/posts/hello-world', NAVIGATION)).headers.etag
    const stale = await send(origin, '/posts/hello-world', { ...AGENT, range: 'bytes=0-6', 'if-range': htmlTag! })
    expect(stale.status).toBe(200)
    expect(stale.body.equals(markdown)).toBe(true)
  })

  it('serves the blog’s other files as themselves, outside negotiation', async () => {
    const style = await send(origin, '/assets/style-B7c9D1e2.css', AGENT)
    expect(style.status).toBe(200)
    expect(style.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(style.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(style.headers.vary).toBe('Accept-Encoding')
    expect(style.body.equals(await source('assets/style-B7c9D1e2.css'))).toBe(true)

    const feed = await send(origin, '/feed.xml', AGENT)
    expect(feed.status).toBe(200)
    expect(feed.headers['content-type']).toBe('application/xml')
    expect(feed.headers.vary).toBe('Accept-Encoding')
    expect(feed.body.equals(await source('feed.xml'))).toBe(true)

    for (const path of ['/llms.txt', '/robots.txt']) {
      const res = await send(origin, path, AGENT)
      expect(res.status, path).toBe(200)
      expect(res.headers['content-type'], path).toBe('text/plain; charset=utf-8')
      expect(res.headers.vary, path).toBe('Accept-Encoding')
      expect(res.body.equals(await source(path.slice(1))), path).toBe(true)
    }
  })

  it('gives concurrent browsers and agents each their own representation', async () => {
    const requests = Array.from({ length: 20 }, (_, i) => {
      const post = i % 4 < 2 ? 'hello-world' : 'negotiation-basics'
      const agent = i % 2 === 0

      return {
        path: `/posts/${post}`,
        headers: agent ? AGENT : NAVIGATION,
        file: `posts/${post}.${agent ? 'md' : 'html'}`,
      }
    })

    const replies = await Promise.all(requests.map(r => send(origin, r.path, r.headers)))

    for (const [i, reply] of replies.entries()) {
      expect(reply.status, requests[i]!.file).toBe(200)
      expect(reply.body.equals(await source(requests[i]!.file)), requests[i]!.file).toBe(true)
    }
  })
})

describe('a Markdown-first blog', () => {
  let app: BlogApp
  let origin: string

  beforeAll(async () => {
    app = blogApp(mount('/', { extensions: ['.md', '.html'] }))
    origin = await start(app)
  })

  afterAll(async () => {
    await app.close()
  })

  it.each([
    ['no Accept', {}],
    ['curl', CURL],
    ['a probe', PROBE],
    ['fetch', XHR],
  ])('gives %s the Markdown source', async (_client, headers) => {
    const res = await send(origin, '/posts/hello-world', headers)

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe(MARKDOWN_TYPE)
    expect(res.body.equals(await source('posts/hello-world.md'))).toBe(true)
    expect(res.headers.vary).toBe(NEGOTIATED_VARY)
  })

  it('gives a browser navigation the HTML page, as its text/html outranks the wildcard', async () => {
    const res = await send(origin, '/posts/hello-world', NAVIGATION)

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe(HTML_TYPE)
    expect(res.body.equals(await source('posts/hello-world.html'))).toBe(true)
    expect(res.headers.vary).toBe(NEGOTIATED_VARY)
  })

  it('negotiates the home page the same way', async () => {
    const bare = await send(origin, '/')
    expect(bare.status).toBe(200)
    expect(bare.body.equals(await source('index.md'))).toBe(true)
    expect(bare.headers.vary).toBe(NEGOTIATED_VARY)

    const browser = await send(origin, '/', NAVIGATION)
    expect(browser.status).toBe(200)
    expect(browser.body.equals(await source('index.html'))).toBe(true)
    expect(browser.headers.vary).toBe(NEGOTIATED_VARY)
  })
})

describe('a blog answering 406 to an Accept it cannot meet', () => {
  let app: BlogApp
  let origin: string

  beforeAll(async () => {
    app = blogApp(mount('/', { extensions: ['.html', '.md'], unmatched: 'not-acceptable' }))
    origin = await start(app)
  })

  afterAll(async () => {
    await app.close()
  })

  it.each([
    ['fetch asking for JSON', XHR],
    ['an image Accept', { accept: 'image/png' }],
  ])('refuses %s with a 406 problem', async (_client, headers) => {
    const res = await send(origin, '/posts/hello-world', headers)

    expect(res.status).toBe(406)
    expect(problemOf(res)).toMatchObject({ status: 406, code: 'ERR_HTTP_NOT_ACCEPTABLE' })
    expect(res.headers.vary).toBe('Accept')
  })

  it.each([
    ['a browser navigation', NAVIGATION, 'posts/hello-world.html'],
    ['an agent', AGENT, 'posts/hello-world.md'],
    ['curl', CURL, 'posts/hello-world.html'],
    ['no Accept', {}, 'posts/hello-world.html'],
  ])('still serves %s', async (_client, headers, file) => {
    const res = await send(origin, '/posts/hello-world', headers)

    expect(res.status).toBe(200)
    expect(res.body.equals(await source(file))).toBe(true)
  })

  it('never negotiates a file’s own URL', async () => {
    const res = await send(origin, '/posts/hello-world.md', { accept: 'image/png' })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe(MARKDOWN_TYPE)
    expect(res.body.equals(await source('posts/hello-world.md'))).toBe(true)
  })
})

describe('a blog under /blog next to the application', () => {
  let app: BlogApp
  let origin: string

  beforeAll(async () => {
    app = isolated()
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(staticFiles(s => s.serve(blog, mount('/blog', { extensions: ['.html', '.md'] }))))
      .mount(
        new Router().get('/', ctx => ctx.header('content-type', 'text/html').body('<h1>home</h1>')),
        new Router('/api').get('/posts', () => ({ posts: ['hello-world'] })),
      ) as BlogApp
    origin = await start(app)
  })

  afterAll(async () => {
    await app.close()
  })

  it('negotiates a post under the prefix and points its HTML at the Markdown there', async () => {
    const markdown = await send(origin, '/blog/posts/hello-world', AGENT)
    expect(markdown.status).toBe(200)
    expect(markdown.body.equals(await source('posts/hello-world.md'))).toBe(true)

    const html = await send(origin, '/blog/posts/hello-world', NAVIGATION)
    expect(html.status).toBe(200)
    expect(html.body.equals(await source('posts/hello-world.html'))).toBe(true)
    expect(html.headers.link).toBe('</blog/posts/hello-world.md>; rel="alternate"; type="text/markdown"')
  })

  it('negotiates the blog’s home and redirects its bare prefix', async () => {
    const home = await send(origin, '/blog/', AGENT)
    expect(home.status).toBe(200)
    expect(home.body.equals(await source('index.md'))).toBe(true)

    const redirect = await send(origin, '/blog', AGENT)
    expect(redirect.status).toBe(301)
    expect(redirect.headers.location).toBe('/blog/')
  })

  it('keeps the home page’s links inside the prefix, so a reader of either form reaches the post', async () => {
    const page = new URL('/blog/', origin)
    const html = (await send(origin, page.pathname, NAVIGATION)).body.toString('utf8')
    const markdown = (await send(origin, page.pathname, AGENT)).body.toString('utf8')

    const stylesheet = /<link rel="stylesheet" href="([^"]+)"/.exec(html)![1]!
    const fromHTML = /<a href="([^"]+)">Hello, world<\/a>/.exec(html)![1]!
    const fromMarkdown = /\[Hello, world\]\(([^)]+)\)/.exec(markdown)![1]!

    /** The path `link` leads to from the home page, which must stay on the blog's own origin. */
    const follow = (link: string): string => {
      const url = new URL(link, page)
      expect(url.origin, link).toBe(page.origin)

      return url.pathname
    }

    const style = await send(origin, follow(stylesheet), NAVIGATION)
    expect(style.status).toBe(200)
    expect(style.body.equals(await source('assets/style-B7c9D1e2.css'))).toBe(true)

    const post = await send(origin, follow(fromHTML), NAVIGATION)
    expect(post.status).toBe(200)
    expect(post.body.equals(await source('posts/hello-world.html'))).toBe(true)

    const fromAgent = await send(origin, follow(fromMarkdown), AGENT)
    expect(fromAgent.status).toBe(200)
    expect(fromAgent.body.equals(await source('posts/hello-world.md'))).toBe(true)
  })

  it('leaves the application’s own routes alone', async () => {
    const home = await send(origin, '/', AGENT)
    expect(home.status).toBe(200)
    expect(home.body.toString('utf8')).toBe('<h1>home</h1>')
    expect(home.headers.vary).toBe(undefined)

    const api = await send(origin, '/api/posts', AGENT)
    expect(api.status).toBe(200)
    expect(JSON.parse(api.body.toString('utf8'))).toEqual({ posts: ['hello-world'] })
  })

  it('keeps negotiation inside its prefix', async () => {
    const res = await send(origin, '/posts/hello-world', AGENT)
    const lines = res.body.toString('utf8').split('\n')

    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toBe(MARKDOWN_TYPE)
    expect(lines).toContain('code: "ERR_HTTP_NOT_FOUND"')
  })
})
