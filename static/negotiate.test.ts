import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { newConfiguration } from '@caffeinejs/application'
import { ErrConfigValidation } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import {
  Catch,
  createWebApplication,
  ErrConfiguration,
  ErrHTTPNotAcceptable,
  type ActionResult,
  type ErrorHandler,
  type IContext,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { StaticConfigSchema } from './_spectypes/index.js'
import { buildStatic } from './build/build.js'
import type { MountOptions } from './config.js'
import { ErrStaticRouteConflict } from './errors.js'
import { negotiatedGroups } from './negotiate.js'
import type { PreparedFile } from './serve.js'
import { staticFiles, type StaticConfigurer } from './static.js'

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

@Catch(ErrHTTPNotAcceptable)
class NotAcceptable implements ErrorHandler<ErrHTTPNotAcceptable> {
  handle(ctx: IContext): ActionResult {
    return ctx.status(406).body({ caught: true })
  }
}

const MARKDOWN = { accept: 'text/markdown' }

describe('content negotiation', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let origin: string
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-static-negotiate-'))
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await rm(dir, { recursive: true, force: true })
  })

  /** Writes each of `paths` under `base`, its own path as content. */
  async function write(paths: readonly string[], base: string): Promise<void> {
    await Promise.all(
      paths.map(async path => {
        await mkdir(dirname(join(base, path)), { recursive: true })
        await writeFile(join(base, path), path)
      }),
    )
  }

  /** A root holding `paths`, each file its own path as content, built unless `built` is false. */
  async function tree(paths: readonly string[] = ['docs/guide.html', 'docs/guide.md'], built = true): Promise<string> {
    const root = join(dir, 'site')

    await write(paths, root)

    if (built) {
      await buildStatic({ root })
    }

    return root
  }

  /** An application that routes nothing but the mount, not yet started. */
  function build(configure: StaticConfigurer): WebApplication<never, never, unknown, NodeAdapter> {
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(staticFiles(configure)) as WebApplication<never, never, unknown, NodeAdapter>

    return app
  }

  /** Serves `options` over `root`, negotiating `.html` and `.md` unless `options` says otherwise, and listens. */
  async function serve(root: string, options: MountOptions = {}): Promise<void> {
    const mount = { negotiate: { extensions: ['.html', '.md'] }, ...options }
    origin = (await build(s => s.serve(root, mount)).run()).address.origin
  }

  async function refusal(configure: StaticConfigurer): Promise<Error> {
    const err = await build(configure)
      .bootstrap()
      .catch((err: unknown) => err)

    expect(err).toBeInstanceOf(Error)

    return err as Error
  }

  const firstLine = (err: Error) => err.message.split('\n')[0]

  /** A request with `path` sent as written: nothing normalizes it on the way out. */
  function get(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
    const { hostname, port } = new URL(origin)

    return new Promise((resolve, reject) => {
      httpRequest({ host: hostname, port, path, method, headers }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
      })
        .on('error', reject)
        .end()
    })
  }

  it('answers the extensionless URL with the representation Accept prefers', async () => {
    await serve(await tree())

    const markdown = await get('/docs/guide', MARKDOWN)
    expect(markdown.status).toBe(200)
    expect(markdown.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(markdown.body).toBe('docs/guide.md')

    expect((await get('/docs/guide', { accept: 'text/html' })).body).toBe('docs/guide.html')
  })

  it("negotiates a stem at the mount's root", async () => {
    await serve(await tree(['guide.html', 'guide.md']))

    expect((await get('/guide', MARKDOWN)).body).toBe('guide.md')
  })

  it('answers a stem with a trailing slash as without', async () => {
    await serve(await tree())

    const res = await get('/docs/guide/', MARKDOWN)
    expect(res.status).toBe(200)
    expect(res.body).toBe('docs/guide.md')
  })

  it("answers a stem with a trailing slash 404 when trailingSlash.file is 'not-found'", async () => {
    await serve(await tree(), { trailingSlash: { file: 'not-found' } })

    expect((await get('/docs/guide/', MARKDOWN)).status).toBe(404)

    const bare = await get('/docs/guide', MARKDOWN)
    expect([bare.status, bare.body]).toEqual([200, 'docs/guide.md'])
  })

  it("answers HEAD with the chosen representation's headers", async () => {
    await serve(await tree())

    const res = await get('/docs/guide', MARKDOWN, 'HEAD')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(res.headers['content-length']).toBe('13')
    expect(res.headers.vary).toBe('Accept, Accept-Encoding')
    expect(res.body).toBe('')
  })

  it('sends the first extension when Accept is absent or a wildcard', async () => {
    await serve(await tree())

    expect((await get('/docs/guide')).body).toBe('docs/guide.html')
    expect((await get('/docs/guide', { accept: '*/*' })).body).toBe('docs/guide.html')
  })

  it('names Accept in Vary, so a shared cache keeps the representations apart', async () => {
    await serve(await tree())

    expect((await get('/docs/guide', MARKDOWN)).headers.vary).toBe('Accept, Accept-Encoding')
  })

  it('adds no URL when the mount does not negotiate', async () => {
    await serve(await tree(), { negotiate: undefined })

    expect((await get('/docs/guide', MARKDOWN)).status).toBe(404)
  })

  it('revalidates against the representation chosen', async () => {
    await serve(await tree())
    const html = (await get('/docs/guide.html')).headers.etag!
    const markdown = (await get('/docs/guide.md')).headers.etag!

    const stale = await get('/docs/guide', { ...MARKDOWN, 'if-none-match': html })
    expect(stale.status).toBe(200)
    expect(stale.body).toBe('docs/guide.md')

    const fresh = await get('/docs/guide', { ...MARKDOWN, 'if-none-match': markdown })
    expect(fresh.status).toBe(304)
    expect(fresh.headers.vary).toBe('Accept, Accept-Encoding')
  })

  it('sends the preferred representation when Accept names none', async () => {
    await serve(await tree())

    const res = await get('/docs/guide', { accept: 'image/png' })
    expect(res.status).toBe(200)
    expect(res.body).toBe('docs/guide.html')
    expect(res.headers.vary).toBe('Accept, Accept-Encoding')
  })

  describe('by the weight Accept gives each type', () => {
    it.each([
      ['an agent that prefers Markdown', 'text/markdown, text/html;q=0.9', 'docs/guide.md'],
      ['a browser', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'docs/guide.html'],
      ['the higher of two weights', 'text/html;q=0.5, text/markdown;q=0.8', 'docs/guide.md'],
      ['a type rated zero beside a wildcard', 'text/html;q=0, */*', 'docs/guide.md'],
      ['the most specific range over a broader one', 'text/*;q=0.2, text/markdown;q=0.1', 'docs/guide.html'],
      ['a weight above 1, read as written', 'text/html, text/markdown;q=2', 'docs/guide.md'],
      ['a weight after a tab', 'text/html;\tq=0, text/markdown;q=0.5', 'docs/guide.md'],
    ])('serves %s what it rates highest', async (_client, accept, body) => {
      await serve(await tree())

      const res = await get('/docs/guide', { accept })
      expect(res.status).toBe(200)
      expect(res.body).toBe(body)
      expect(res.headers.vary).toBe('Accept, Accept-Encoding')
    })

    it('sends the preferred representation when every type is rated zero', async () => {
      await serve(await tree())

      const res = await get('/docs/guide', { accept: 'text/html;q=0, text/markdown;q=0' })
      expect(res.status).toBe(200)
      expect(res.body).toBe('docs/guide.html')
    })

    it("answers 406 when every type is rated zero and unmatched is 'not-acceptable'", async () => {
      await serve(await tree(), { negotiate: { extensions: ['.html', '.md'], unmatched: 'not-acceptable' } })

      const res = await get('/docs/guide', { accept: 'text/html;q=0, text/markdown;q=0' })
      expect(res.status).toBe(406)
      expect(res.headers.vary).toBe('Accept')
    })
  })

  it('keeps a Vary: * that headers(file) sets', async () => {
    await serve(await tree(), { headers: () => ({ vary: '*' }) })

    expect((await get('/docs/guide', MARKDOWN)).headers.vary).toBe('*')
  })

  it('negotiates among the extensions present when not every one is', async () => {
    await serve(await tree(['guide.md', 'guide.html']), { negotiate: { extensions: ['.txt', '.md', '.html'] } })

    expect((await get('/guide')).body).toBe('guide.md')
    expect((await get('/guide', { accept: 'text/html' })).body).toBe('guide.html')
  })

  it("answers 406 through the error handler when unmatched is 'not-acceptable'", async () => {
    const root = await tree()
    // Decorators on, so `@Catch` registers the handler.
    app = createWebApplication({ adapter: node() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .errorHandling(e => e.globalHandlers(NotAcceptable))
      .use(
        staticFiles(s => s.serve(root, { negotiate: { extensions: ['.html', '.md'], unmatched: 'not-acceptable' } })),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    origin = (await app.run()).address.origin

    const res = await get('/docs/guide', { accept: 'image/png' })
    expect(res.status).toBe(406)
    expect(JSON.parse(res.body)).toEqual({ caught: true })
    expect(res.headers.vary).toBe('Accept')
  })

  it("keeps each file's own URL exact", async () => {
    await serve(await tree())

    const res = await get('/docs/guide.html', MARKDOWN)
    expect(res.body).toBe('docs/guide.html')
    expect(res.headers.vary).toBe('Accept-Encoding')
  })

  it('negotiates a directory whose index has a sibling', async () => {
    await serve(
      await tree([
        'index.html',
        'index.md',
        'docs/index.html',
        'docs/index.md',
        'docs/sub/index.html',
        'docs/sub/index.md',
      ]),
    )

    expect((await get('/', MARKDOWN)).body).toBe('index.md')
    expect((await get('/docs/', MARKDOWN)).body).toBe('docs/index.md')
    expect((await get('/docs/sub/', MARKDOWN)).body).toBe('docs/sub/index.md')
    expect((await get('/docs/index', MARKDOWN)).body).toBe('docs/index.md')

    const redirect = await get('/docs/sub', MARKDOWN)
    expect(redirect.status).toBe(301)
    expect(redirect.headers.location).toBe('/docs/sub/')
  })

  it("negotiates a directory in place without its slash when trailingSlash.directory is 'serve'", async () => {
    await serve(await tree(['docs/sub/index.html', 'docs/sub/index.md']), { trailingSlash: { directory: 'serve' } })

    const res = await get('/docs/sub', MARKDOWN)

    expect([res.status, res.body, res.headers.vary]).toEqual([200, 'docs/sub/index.md', 'Accept, Accept-Encoding'])
  })

  it('gives a lone representation no extensionless URL', async () => {
    await serve(await tree(['about.html']))

    expect((await get('/about', MARKDOWN)).status).toBe(404)
  })

  it('leaves an unrouted file out of its group', async () => {
    await serve(await tree(), { unrouted: ['docs/guide.md'] })

    expect((await get('/docs/guide', MARKDOWN)).status).toBe(404)
  })

  it('gives a stem the mount reserves no URL', async () => {
    await serve(await tree(['static.manifest.json.html', 'static.manifest.json.md']))

    expect((await get('/static.manifest.json', MARKDOWN)).status).toBe(404)
  })

  it('keeps an index negotiating when its stem is excluded', async () => {
    await serve(await tree(['docs/index.html', 'docs/index.md']), { exclude: ['docs/index'] })

    expect((await get('/docs/', MARKDOWN)).body).toBe('docs/index.md')
    expect((await get('/docs/index', MARKDOWN)).status).toBe(404)
  })

  it('negotiates in scan mode', async () => {
    await serve(await tree(undefined, false), { mode: 'scan' })

    expect((await get('/docs/guide', MARKDOWN)).body).toBe('docs/guide.md')
  })

  describe('through the configuration schema', () => {
    async function start(mount: object): Promise<void> {
      const appConfigSchema = $t.Object(
        { app: $t.Object({ static: $t.Object(StaticConfigSchema.properties, { default: {} }) }, { default: {} }) },
        { default: {} },
      )
      const config = newConfiguration(appConfigSchema)
        .source(new InlineConfigSource({ app: { static: { mounts: [mount] } } }))
        .build().config

      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }), config })
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
        .use(staticFiles((s, { config }) => s.config(config.app.static))) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >
      origin = (await app.run()).address.origin
    }

    it('reads negotiate from a mount', async () => {
      await start({ root: await tree(), negotiate: { extensions: ['.html', '.md'] } })

      expect((await get('/docs/guide', MARKDOWN)).body).toBe('docs/guide.md')
    })

    it('refuses an unmatched it does not know', async () => {
      const root = await tree()

      await expect(start({ root, negotiate: { extensions: ['.html', '.md'], unmatched: 'nope' } })).rejects.toThrow(
        ErrConfigValidation,
      )
    })
  })

  describe('refuses at start-up', () => {
    it.each([
      [['.html'], 'negotiate.extensions lists fewer than two extensions'],
      [['html', '.md'], 'negotiate.extensions holds "html", which is not a file extension'],
      [['.md', '.MD'], 'negotiate.extensions lists ".MD" twice'],
    ])('the extensions %j', async (extensions, problem) => {
      const root = await tree()

      const err = await refusal(s => s.serve(root, { negotiate: { extensions } }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(firstLine(err)).toBe(`Cannot serve "${root}": ${problem}`)
    })

    it('two representations served as one media type, which Accept cannot tell apart', async () => {
      const root = await tree(['docs/a.htm', 'docs/a.html'])

      const err = await refusal(s => s.serve(root, { negotiate: { extensions: ['.htm', '.html'] } }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(firstLine(err)).toBe(
        `Cannot serve "${root}": "docs/a.htm" and "docs/a.html" are both served as "text/html", which Accept cannot tell apart`,
      )
    })

    it('a live mount', async () => {
      const root = await tree(undefined, false)

      const err = await refusal(s => s.serve(root, { mode: 'live', negotiate: { extensions: ['.html', '.md'] } }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(firstLine(err)).toBe(`Cannot serve "${root}": negotiate is not supported in live mode`)
    })

    it('a group whose URL a directory index also answers', async () => {
      const root = await tree(['docs/guide.html', 'docs/guide.md', 'docs/guide/index.html'])

      const err = await refusal(s => s.serve(root, { negotiate: { extensions: ['.html', '.md'] } }))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
    })
  })

  /** A prepared file as `negotiatedGroups` reads it: its path and its `Content-Type`. */
  const stub = (path: string, type: string) =>
    ({
      path,
      hash: '',
      live: undefined,
      identity: { headers: { 'content-type': type } },
      variants: [],
      encodings: [],
      cacheControl: { route: '', sendFile: '' },
    }) as unknown as PreparedFile

  it.each([
    ['docs/..html', 'docs/..md'],
    ['docs/...html', 'docs/...md'],
  ])('gives a group whose path ends in a dot segment, %s and %s, no URL', (html, markdown) => {
    const groups = negotiatedGroups(
      '/site',
      [stub(html, 'text/html; charset=utf-8'), stub(markdown, 'text/markdown; charset=utf-8')],
      { extensions: ['.html', '.md'], unmatched: 'preferred' },
      { dotfiles: 'allow', exclude: [] },
    )

    expect([...groups.values()].map(({ path, routed }) => ({ path, routed }))).toEqual([
      { path: html.slice(0, -'.html'.length), routed: false },
    ])
  })

  it('refuses two files in one extension slot', () => {
    // Called directly: a case-insensitive disk cannot hold both files.
    const files = [
      stub('docs/guide.HTML', 'text/html; charset=utf-8'),
      stub('docs/guide.html', 'text/html; charset=utf-8'),
      stub('docs/guide.md', 'text/markdown; charset=utf-8'),
    ]

    const call = () =>
      negotiatedGroups(
        '/site',
        files,
        { extensions: ['.html', '.md'], unmatched: 'preferred' },
        { dotfiles: 'well-known', exclude: [] },
      )

    expect(call).toThrow(ErrConfiguration)
    expect(call).toThrow(
      /^Cannot serve "\/site": "docs\/guide\.HTML" and "docs\/guide\.html" both stand for "\.html" in negotiate\.extensions/,
    )
  })

  it('lets the extension order, not index, pick the preferred index', async () => {
    await serve(await tree(['docs/index.html', 'docs/index.md']), {
      index: 'index.html',
      negotiate: { extensions: ['.md', '.html'] },
    })

    expect((await get('/docs/')).body).toBe('docs/index.md')
    expect((await get('/docs/index')).body).toBe('docs/index.md')
  })
})
