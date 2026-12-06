import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createWebApplication, Router, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { OpenAPI, openapi, type OpenAPIDocument, type OperationObject, type ResponseObject } from '@caffeinejs/openapi'
import { staticFiles, type MountOptions, type StaticConfigurer } from '@caffeinejs/static'
import { buildStatic } from '@caffeinejs/static/build'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

let app: WebApplication<never, never, unknown, NodeAdapter> | undefined

/** The document an application with one `staticFiles(...)` per configurer generates. */
async function documentOf(...configures: StaticConfigurer[]): Promise<OpenAPIDocument> {
  let builder = createWebApplication({ adapter: node() })
    .install(OpenAPI())
    .use(openapi(o => o.docs(false).public()))

  for (const configure of configures) {
    builder = builder.use(staticFiles(configure))
  }

  app = builder as WebApplication<never, never, unknown, NodeAdapter>
  await app.bootstrap()

  return (await (await app.request('/openapi.json')).json()) as OpenAPIDocument
}

/** The operation of `method` at `path`, or `undefined` when the document has none. */
function operationAt(document: OpenAPIDocument, path: string, method = 'get'): OperationObject | undefined {
  return (document.paths?.[path] as Record<string, OperationObject> | undefined)?.[method]
}

/**
 * `staticFiles()` over a generated OpenAPI document. Plugin-mounted groups stay out of `app.routeGroups`, so the
 * document is the only observer of which routes the plugin lists.
 */
describe('static files in the OpenAPI document', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-static-openapi-'))
    await writeFile(join(root, 'hello.txt'), 'hello.txt')
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await rm(root, { recursive: true, force: true })
  })

  /** The paths of the document an application with one `staticFiles(...)` per configurer generates. */
  async function pathsOf(...configures: StaticConfigurer[]): Promise<string[]> {
    return Object.keys((await documentOf(...configures)).paths ?? {})
  }

  it("leaves a mount's routes out of the document by default", async () => {
    const paths = await pathsOf(s => s.serve(root, { mode: 'scan' }))

    expect(paths).not.toContain('/hello.txt')
  })

  // The whole URL decides, the router's path included: OpenAPI reads a brace anywhere as a parameter.
  it('keeps a route under a router whose path holds a brace out of the document', async () => {
    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.docs(false).public()))
      .mount(
        new Router('/v{one}').use(staticFiles(s => s.serve(root, { mode: 'scan', openapi: true }))),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument

    expect(Object.keys(document.paths ?? {}).filter(path => path.includes('{one}'))).toEqual([])
  })

  it("lists a mount's routes with openapi: true, but not its fingerprinted URLs", async () => {
    const paths = await pathsOf(s => s.serve(root, { mode: 'scan', openapi: true }))

    expect(paths).toContain('/hello.txt')
    expect(paths.filter(path => /^\/hello\.[\w-]{10}\.txt$/.test(path))).toEqual([])
  })

  it('builds one document from two registrations that both list their routes', async () => {
    const document = await documentOf(
      s => s.serve(root, { mode: 'scan', openapi: true, prefix: '/a' }),
      s => s.serve(root, { mode: 'scan', openapi: true, prefix: '/b' }),
    )

    expect(Object.keys(document.paths ?? {})).toEqual(expect.arrayContaining(['/a/hello.txt', '/b/hello.txt']))
    expect(
      ['/a/hello.txt', '/b/hello.txt'].flatMap(path => [
        operationAt(document, path)?.operationId,
        operationAt(document, path, 'head')?.operationId,
      ]),
    ).toEqual(['Static_a_hello_txt', 'Static_a_hello_txt_head', 'Static_b_hello_txt', 'Static_b_hello_txt_head'])
  })

  it('keeps a file whose URL holds a brace out of the document', async () => {
    await writeFile(join(root, 'a{b}.txt'), 'a{b}.txt')

    const paths = await pathsOf(s => s.serve(root, { mode: 'scan', openapi: true }))

    expect(paths).toContain('/hello.txt')
    expect(paths.filter(path => path.includes('{b}'))).toEqual([])
  })
})

describe('static responses in the OpenAPI document', () => {
  const PROBLEM_CONTENT = {
    'application/json': { schema: { $ref: '#/components/schemas/Problem' } },
    'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
    'text/markdown': { schema: { type: 'string' } },
  }
  // What a scan-mode identity file sends, `Vary: Accept-Encoding` included.
  const FILE_HEADERS = [
    'accept-ranges',
    'cache-control',
    'content-length',
    'etag',
    'last-modified',
    'vary',
    'x-content-type-options',
  ]
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-static-responses-'))
    await write(root, ['index.html', 'app.js', 'docs/index.html', 'docs/a.txt', '{id}.txt', 'nested/deep/x.txt'])
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await rm(root, { recursive: true, force: true })
  })

  /** Files holding their own names as content, under `directory`. */
  async function write(directory: string, names: readonly string[]): Promise<void> {
    for (const name of names) {
      await mkdir(dirname(join(directory, name)), { recursive: true })
      await writeFile(join(directory, name), name)
    }
  }

  /** The document of one mount over `root`, scanned and listed, with `options` over that. */
  function documented(options: MountOptions = {}): Promise<OpenAPIDocument> {
    return documentOf(s => s.serve(root, { mode: 'scan', openapi: true, ...options }))
  }

  const statusesOf = (operation: OperationObject | undefined) => Object.keys(operation?.responses ?? {})
  const headersOf = (response: ResponseObject | undefined) => Object.keys(response?.headers ?? {}).toSorted()
  const typesOf = (response: ResponseObject | undefined) => Object.keys(response?.content ?? {}).toSorted()
  /** The content type a real request for `url` is answered with. */
  const served = async (url: string) => (await app!.request(url)).headers.get('content-type')!

  it('documents a file in its own media type, with the headers it sends', async () => {
    const document = await documented()
    const ok = operationAt(document, '/app.js')?.responses?.['200']

    expect(ok?.content).toEqual({ [await served('/app.js')]: {} })
    expect(headersOf(ok)).toEqual(FILE_HEADERS)
  })

  it('documents every status a file route answers', async () => {
    const document = await documented()
    const responses = operationAt(document, '/app.js')?.responses ?? {}

    expect(Object.keys(responses)).toEqual(['200', '206', '304', '412', '416'])
    expect(headersOf(responses['206'])).toEqual([...FILE_HEADERS, 'content-range'].toSorted())
    expect(headersOf(responses['304'])).toEqual(['cache-control', 'etag', 'last-modified', 'vary'])
    expect(headersOf(responses['416'])).toEqual(['content-range'])
    expect(responses['304']?.content).toBe(undefined)
    expect(responses['416']?.content).toBe(undefined)
    expect(responses['412']?.content).toEqual(PROBLEM_CONTENT)
  })

  it("documents a compressed variant's encoding on 200, not on 206", async () => {
    const built = join(root, 'built')
    await mkdir(built)
    await writeFile(join(built, 'big.txt'), 'a compressible line of text\n'.repeat(2000))
    await buildStatic({ root: built })

    const document = await documentOf(s => s.serve(built, { openapi: true }))
    const responses = operationAt(document, '/big.txt')?.responses ?? {}

    expect(headersOf(responses['200'])).toContain('content-encoding')
    expect(headersOf(responses['206'])).not.toContain('content-encoding')
  })

  it("documents no 404 at a directory's index for trailingSlash.file", async () => {
    const document = await documented({ trailingSlash: { file: 'not-found' } })

    expect(statusesOf(operationAt(document, '/app.js'))).toContain('404')
    expect(statusesOf(operationAt(document, '/docs'))).not.toContain('404')
    expect((await app!.request('/docs/')).status).toBe(200)
  })

  it('leaves range answers out for an empty file', async () => {
    await writeFile(join(root, 'empty.txt'), '')

    const document = await documented()

    expect(statusesOf(operationAt(document, '/empty.txt'))).toEqual(['200', '304', '412'])
  })

  it("documents the redirect of a directory's URL without its slash", async () => {
    const document = await documented()
    const responses = operationAt(document, '/docs')?.responses ?? {}

    expect(responses['301']).toEqual({
      description: 'Redirects to the URL with a trailing slash',
      headers: {
        location: { description: 'The URL with a trailing slash', schema: { type: 'string' } },
        'cache-control': { description: 'How the answer may be cached', schema: { type: 'string' } },
      },
    })
    expect(typesOf(responses['200'])).toEqual([await served('/docs/')])

    await app?.close()

    const serving = await documented({ trailingSlash: { directory: 'serve' } })

    expect(statusesOf(operationAt(serving, '/docs'))).not.toContain('301')
  })

  it("documents no redirect at the server's root", async () => {
    const document = await documented()

    expect(statusesOf(operationAt(document, '/'))).not.toContain('301')
  })

  it("documents a directory route's miss and the types it serves", async () => {
    const document = await documented()
    const responses = operationAt(document, '/docs/{wildcard}')?.responses ?? {}

    expect(responses['404']?.content).toEqual(PROBLEM_CONTENT)
    expect(typesOf(responses['200'])).toEqual([await served('/docs/'), await served('/docs/a.txt')].toSorted())
  })

  it("documents a listing in its renderer's type", async () => {
    const document = await documented({ listing: true })
    const responses = operationAt(document, '/nested')?.responses ?? {}

    expect(Object.keys(responses)).toEqual(['200', '301'])
    expect(typesOf(responses['200'])).toEqual(['application/json; charset=utf-8'])
    expect(headersOf(responses['200'])).toEqual(['cache-control', 'x-content-type-options'])
  })

  it('documents one type per essence where a directory serves JSON and a listing', async () => {
    await write(root, ['data/a.json', 'data/sub/b.txt'])

    const document = await documented({ listing: true })
    const ok = operationAt(document, '/data/{wildcard}')?.responses?.['200']

    expect(typesOf(ok)).toEqual([await served('/data/a.json'), await served('/data/sub/b.txt')].toSorted())
  })

  it('documents 406 where negotiation refuses', async () => {
    await write(root, ['guide.html', 'guide.md'])

    const document = await documented({
      negotiate: { extensions: ['.html', '.md'], unmatched: 'not-acceptable' },
    })
    const responses = operationAt(document, '/guide')?.responses ?? {}

    expect(Object.keys(responses)).toContain('406')
    expect(typesOf(responses['200'])).toEqual([await served('/guide.html'), await served('/guide.md')].toSorted())
    expect(headersOf(responses['416'])).toEqual(['content-range', 'vary'])
  })

  it("documents a fallback's miss", async () => {
    const document = await documented({ fallback: 'index.html', prefix: '/app', index: false })
    const responses = operationAt(document, '/app/{wildcard}')?.responses ?? {}

    expect(Object.keys(responses)).toEqual(expect.arrayContaining(['200', '404']))
    expect(headersOf(responses['416'])).toEqual(['content-range', 'vary'])
  })

  it('documents no vary on a 416 that only a file without negotiation can answer', async () => {
    await write(root, ['neg/plain.txt'])
    await writeFile(join(root, 'neg', 'x.html'), '')
    await writeFile(join(root, 'neg', 'x.md'), '')

    const document = await documented({ negotiate: { extensions: ['.html', '.md'] } })
    const responses = operationAt(document, '/neg/{wildcard}')?.responses ?? {}

    expect(headersOf(responses['416'])).toEqual(['content-range'])
  })

  it("documents the Vary negotiation writes on a negotiated file's refusals", async () => {
    await write(root, ['guide.html', 'guide.md'])

    const document = await documented({
      negotiate: { extensions: ['.html', '.md'], unmatched: 'not-acceptable' },
    })
    const responses = operationAt(document, '/guide')?.responses ?? {}
    const refused = await app!.request('/guide', { headers: { accept: 'image/png' } })

    const head = operationAt(document, '/guide', 'head')?.responses ?? {}

    expect([refused.status, refused.headers.get('vary')]).toEqual([406, 'Accept'])
    expect(headersOf(responses['406'])).toEqual(['vary'])
    expect(headersOf(responses['412'])).toEqual(['vary'])
    expect(headersOf(head['406'])).toEqual(['vary'])
    expect(headersOf(head['412'])).toEqual(['vary'])
  })

  it("documents the Vary of a directory's negotiated answers, not of its miss", async () => {
    await write(root, ['neg/x.html', 'neg/x.md'])

    const document = await documented({
      negotiate: { extensions: ['.html', '.md'], unmatched: 'not-acceptable' },
    })
    const responses = operationAt(document, '/neg/{wildcard}')?.responses ?? {}

    // A miss is answered before negotiation: static writes no Vary on it.
    expect(responses['404']).toEqual({ description: 'Not Found', content: PROBLEM_CONTENT })
    expect(headersOf(responses['406'])).toEqual(['vary'])
    expect(headersOf(responses['412'])).toEqual(['vary'])
  })

  it('documents the Vary a fallback writes on its miss', async () => {
    const document = await documented({ fallback: 'index.html', prefix: '/app', index: false })
    const responses = operationAt(document, '/app/{wildcard}')?.responses ?? {}
    const missing = await app!.request('/app/missing.js')

    const head = operationAt(document, '/app/{wildcard}', 'head')?.responses ?? {}

    expect([missing.status, missing.headers.get('vary')]).toEqual([404, 'Sec-Fetch-Mode, Sec-Fetch-Dest, Accept'])
    expect(headersOf(responses['404'])).toEqual(['vary'])
    expect(headersOf(responses['412'])).toEqual(['vary'])
    expect(headersOf(head['404'])).toEqual(['vary'])
    expect(headersOf(head['412'])).toEqual(['vary'])
  })

  it("documents a live mount's 403 and any media type", async () => {
    const document = await documented({ mode: 'live', prefix: '/assets', listing: true })
    const wildcard = operationAt(document, '/assets/{wildcard}')?.responses ?? {}
    const prefix = operationAt(document, '/assets')?.responses ?? {}

    expect(Object.keys(wildcard)).toEqual(expect.arrayContaining(['403', '404', '301', '200']))
    expect(typesOf(wildcard['200'])).toEqual(['*/*', 'application/json; charset=utf-8'])
    expect(Object.keys(prefix)).toEqual(expect.arrayContaining(['301', '200']))
    expect(typesOf(prefix['200'])).toEqual(
      [await served('/assets/index.html'), 'application/json; charset=utf-8'].toSorted(),
    )
  })

  it("documents no file's headers at a live prefix that serves only a listing", async () => {
    const document = await documented({ mode: 'live', prefix: '/assets', index: false, listing: true })

    expect(headersOf(operationAt(document, '/assets')?.responses?.['200'])).toEqual([
      'cache-control',
      'x-content-type-options',
    ])
  })

  it('documents no file answer at a live prefix whose index is excluded', async () => {
    const document = await documented({ mode: 'live', prefix: '/assets', exclude: ['index.html'] })

    expect(statusesOf(operationAt(document, '/assets')).toSorted()).toEqual(['403', '404'])
  })

  it("documents no redirect where a live mount's index is a dotfile it hides", async () => {
    const document = await documented({ mode: 'live', prefix: '/assets', index: '.index.html', dotfiles: 'ignore' })
    const statuses = statusesOf(operationAt(document, '/assets/{wildcard}'))

    expect(statuses).toEqual(expect.arrayContaining(['403', '404']))
    expect(statuses).not.toContain('301')
  })

  it('documents the redirect of a live directory whose index the root reserves', async () => {
    await writeFile(join(root, 'docs', 'static.manifest.json'), '{}')

    const document = await documented({ mode: 'live', prefix: '/assets', index: 'static.manifest.json' })

    expect((await app!.request('/assets/docs', { redirect: 'manual' })).status).toBe(301)
    expect(statusesOf(operationAt(document, '/assets/{wildcard}'))).toContain('301')
  })

  it('names operations for client generators', async () => {
    const document = await documented()
    const names = Object.values(document.paths ?? {}).flatMap(item =>
      item.get === undefined ? [] : [item.get.operationId],
    )

    expect(names.toSorted()).toEqual([
      'Static_app_js',
      'Static_docs',
      'Static_docs_all',
      'Static_index',
      'Static_index_html',
      'Static_nested_all',
    ])
    expect(Object.keys(document.paths ?? {}).filter(path => path.includes('{id}'))).toEqual([])
  })

  it('keeps operationIds apart when two URLs name alike', async () => {
    await write(root, ['a.b.txt', 'a_b.txt'])

    const document = await documented()
    const names = [operationAt(document, '/a.b.txt')?.operationId, operationAt(document, '/a_b.txt')?.operationId]

    expect(names[0]).toMatch(/^Static_a_b_txt_[0-9a-f]{8}$/)
    expect(names[1]).toMatch(/^Static_a_b_txt_[0-9a-f]{8}$/)
    expect(names[0]).not.toBe(names[1])
  })

  it('keeps a HEAD operationId apart from a GET that names alike', async () => {
    await write(root, ['x.txt', 'x.txt-head/index.html'])

    const document = await documented()
    const head = operationAt(document, '/x.txt', 'head')?.operationId
    const get = operationAt(document, '/x.txt-head')?.operationId

    expect(head).toBeDefined()
    expect(get).toBeDefined()
    expect(head).not.toBe(get)
  })

  it("keeps operationIds apart when a URL reads like another's hash", async () => {
    const hash = createHash('sha256').update('/a-b').digest('hex').slice(0, 8)
    await write(root, ['a-b/index.html', 'a_b/index.html', `a_b_${hash}/index.html`])

    const document = await documented()
    const ids = ['/a-b', '/a_b', `/a_b_${hash}`].flatMap(path => [
      operationAt(document, path)?.operationId,
      operationAt(document, path, 'head')?.operationId,
    ])

    expect(ids).not.toContain(undefined)
    expect(new Set(ids).size).toBe(6)
  })

  it('documents HEAD beside every GET', async () => {
    const document = await documented()
    const head = operationAt(document, '/app.js', 'head')

    expect(head?.operationId).toBe('Static_app_js_head')
    expect(Object.keys(head?.responses ?? {})).toEqual(['200', '304', '412'])
    expect(headersOf(head?.responses?.['200'])).toEqual(FILE_HEADERS)
    expect(head?.responses?.['200']?.content).toBe(undefined)

    const gets = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
      item.get === undefined ? [] : [{ path, get: item.get, head: item.head }],
    )

    expect(gets.map(({ path }) => path).toSorted()).toEqual([
      '/',
      '/app.js',
      '/docs',
      '/docs/{wildcard}',
      '/index.html',
      '/nested/{wildcard}',
    ])
    expect(gets.map(({ get }) => get.operationId)).not.toContain(undefined)
    expect(gets.map(({ head }) => head?.operationId)).toEqual(gets.map(({ get }) => `${get.operationId}_head`))
  })
})
