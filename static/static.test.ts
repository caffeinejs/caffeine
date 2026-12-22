import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

import { newConfiguration } from '@caffeinejs/application'
import { ErrConfigValidation } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import {
  AuthenticateResult,
  Authentication,
  authentication,
  Authorization,
  BaseAuthenticationHandler,
  Catch,
  ErrConfiguration,
  ErrHTTPNotFound,
  findMyWayMatcher,
  Guards,
  Router,
  RouteRegistry,
  type ActionResult,
  type ErrorHandler,
  type IContext,
  type HTTPPlugin,
  type RouteMatcher,
  type RouteMatcherFactory,
  type Guard,
  type HTTPSetupContext,
  createWebApplication,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { Day, Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'

import { StaticConfigSchema } from './_spectypes/index.js'
import { descriptorsOn, holdThreadpool, within } from './_tests/threadpool.js'
import { assetURL } from './asset.js'
import { buildStatic } from './build/build.js'
import { verifyStatic } from './build/verify.js'
import type { MountOptions } from './config.js'
import { ErrStaticRouteConflict, ErrStaticScanInProduction } from './errors.js'
import { ErrStaticManifest, type StaticManifest } from './manifest/manifest.js'
import { readManifest } from './manifest/read.js'
import { sendFile } from './send.js'
import { staticFiles, type StaticConfigurer } from './static.js'

const { spa, fixtures } = inject('fixtures')

/** A fingerprint: the first 10 characters of a manifest hash, as base64url. */
const fp = (hash: string) => hash.slice(0, 10).replaceAll('+', '-').replaceAll('/', '_')

describe('staticFiles', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-static-'))
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await app?.close()
    app = undefined
    await rm(dir, { recursive: true, force: true })
  })

  /** A root holding `paths`, each file its own path as content, built unless `built` is false. */
  async function tree(name: string, paths: readonly string[], built = true): Promise<string> {
    const root = join(dir, name)

    for (const path of paths) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), path)
    }

    if (built) {
      await buildStatic({ root })
    }

    return root
  }

  /** A plugin that runs `setup` on the application's own registrar. */
  function plugin(setup: (server: HTTPSetupContext['server']) => void): HTTPPlugin {
    return ({ server }) => {
      setup(server)
    }
  }

  /** An application that routes nothing but what it is given, so a `@Controller` elsewhere stays out. */
  function start(configure: StaticConfigurer, before: Array<HTTPPlugin> = []) {
    let builder = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })

    for (const plugin of before) {
      builder = builder.use(plugin)
    }

    app = builder.use(staticFiles(configure)) as WebApplication<never, never, unknown, NodeAdapter>

    return app
  }

  async function refusal(configure: StaticConfigurer, before: Array<HTTPPlugin> = []): Promise<Error> {
    const err = await start(configure, before)
      .bootstrap()
      .catch((err: unknown) => err)

    expect(err).toBeInstanceOf(Error)

    return err as Error
  }

  const firstLine = (err: Error) => err.message.split('\n')[0]
  const NAVIGATE = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }

  // Thousands of files must not mean thousands of routes: start-up and router memory grow with directories instead. A
  // fingerprinted URL adds a route only at the root, nested ones sharing their directory's.
  it('registers a route per file at the root, per directory under it, and per index URL', async () => {
    const urls: string[] = []
    const collecting = plugin(app => {
      app.onRoute(route => {
        urls.push(route.url)
      })
    })
    await start(s => s.serve(spa, { prefix: '/app' }), [collecting]).bootstrap()
    const index = await readFile(join(spa, 'index.html'), 'utf8')
    const { files } = await readManifest(spa)

    expect(urls.toSorted()).toEqual(
      [
        '/app',
        '/app/assets/*',
        '/app/favicon.svg',
        `/app/favicon.${fp(files['favicon.svg']!.hash)}.svg`,
        '/app/index.html',
        `/app/index.${fp(files['index.html']!.hash)}.html`,
      ].toSorted(),
    )
    const slashed = await app!.request('/app/')
    const bare = await app!.request('/app')
    expect(slashed.status).toBe(200)
    expect(await slashed.text()).toBe(index)
    expect([bare.status, bare.headers.get('location')]).toEqual([301, '/app/'])
  })

  it('keeps off the router what unrouted names, index URLs included', async () => {
    await start(s => s.serve(spa, { unrouted: ['index.html'] })).bootstrap()

    expect((await app!.request('/index.html')).status).toBe(404)
    expect((await app!.request('/')).status).toBe(404)
    expect((await app!.request('/favicon.svg')).status).toBe(200)
  })

  // A file a directory route does not list is a 404 there, not a page of the application's catch-all.
  it('answers 404 for a miss under a directory, and leaves a miss at the root to the application', async () => {
    app = start(s => s.serve(spa)).mount(new Router().get('/*', () => 'client route')) as WebApplication<
      never,
      never,
      unknown,
      NodeAdapter
    >
    await app.bootstrap()

    expect((await app.request('/assets/missing.js')).status).toBe(404)
    expect(await (await app.request('/missing')).text()).toBe('client route')
  })

  // A 416 is not the file: a shared cache must not keep it for the file's lifetime.
  it('answers a range past the end with 416 and no Cache-Control', async () => {
    await start(s => s.serve(spa, { anonymous: true, immutable: ['assets/**'] })).bootstrap()

    const res = await app!.request('/assets/app-eZr2sdaR.js', { headers: { range: 'bytes=999999-' } })

    expect(res.status).toBe(416)
    expect(res.headers.get('cache-control')).toBe(null)
  })

  // A request may name its target in absolute form, authority included: the router matches its path, so the lookup
  // must take the scope's segments off that path, not off the whole target.
  it('finds a file under a directory under a router from an absolute-form request target', async () => {
    const root = await tree('absolute', ['assets/App.js'])
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .mount(new Router('/tenants').use(staticFiles(s => s.serve(root)))) as WebApplication<
      never,
      never,
      unknown,
      NodeAdapter
    >
    const { address } = await app.run()

    const res = await absoluteFormGet(address.origin, '/tenants/assets/App.js?v=1')

    expect(res).toEqual({ status: 200, body: 'assets/App.js' })
  })

  // A prefix is read with one leading and one trailing slash, however many it is written with.
  it.each(['web', '/web', 'web/', '//web//'])('serves the mount under /web/ for the prefix "%s"', async prefix => {
    const root = await tree('trimmed', ['a.txt'])
    await start(s => s.serve(root, { prefix, anonymous: true })).bootstrap()

    expect(await (await app!.request('/web/a.txt')).text()).toBe('a.txt')
  })

  // The router keeps "%2F" as one segment's character while matching, then decodes it in the wildcard: read as "/", it
  // would reach a file by a URL that another route, gated differently, answers.
  it('answers 404 for an encoded slash under a directory', async () => {
    const root = await tree('nested', ['assets/private/report.txt'])
    await start(s => s.serve(root, { anonymous: true })).bootstrap()

    expect((await app!.request('/assets/private/report.txt')).status).toBe(200)
    expect((await app!.request('/assets/private%2Freport.txt')).status).toBe(404)
    expect((await app!.request('/assets/private%2freport.txt')).status).toBe(404)
  })

  // A "%" in a name is sent as "%25" and stays so in the request path: the file is found by that spelling alone.
  it('serves a file whose name holds %, requested as %25', async () => {
    const root = await tree('nested', ['assets/100%.txt'])
    await start(s => s.serve(root, { anonymous: true })).bootstrap()

    expect([
      (await app!.request('/assets/100%25.txt')).status,
      (await app!.request('/assets/100%2525.txt')).status,
    ]).toEqual([200, 404])
  })

  // The router matches these escapes as written and decodes them in the wildcard, as with "%2F": an exact route at
  // the file's URL, gated its own way, answers only the literal spelling, so the wildcard answers none but that.
  it.each(['%24', '%26', '%2B', '%2b', '%2C', '%3B', '%3D', '%40'])(
    'answers 404 for %s under a directory, which an exact route would not match',
    async escape => {
      const name = `a${decodeURIComponent(escape)}b.txt`
      const root = await tree('nested', [`assets/${name}`])
      await start(s => s.serve(root, { anonymous: true })).bootstrap()

      expect((await app!.request(`/assets/${name}`)).status).toBe(200)
      expect((await app!.request(`/assets/a${escape}b.txt`)).status).toBe(404)
    },
  )

  // The 503 goes out while the open still waits, so nothing reads the descriptor it then gets: left open, every timed
  // out request would hold one until the process exits. The held threadpool keeps the open waiting.
  it.skipIf(process.platform !== 'linux')('closes a file it opened after the handler timed out', async () => {
    const root = await tree('slow', ['slow.txt'])
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ handlerTimeout: 30 * Millisecond }))
      .use(staticFiles(s => s.serve(root, { anonymous: true }))) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()
    const file = join(await realpath(root), 'slow.txt')
    const hold = await holdThreadpool()

    try {
      expect((await within(app.request('/slow.txt'), 'the 503')).status).toBe(503)

      // The server's open runs, and what it does next waits: the file stays open until the threadpool is let go.
      hold.passOne()
      await vi.waitFor(() => expect(descriptorsOn(file)).toBe(1))
    } finally {
      await hold.release()
    }

    await vi.waitFor(() => expect(descriptorsOn(file)).toBe(0))
  })

  // The engine aborts the timeout signal before it answers 503, and a hook may hold the answer: a file opened then
  // must not rewrite that response, nor go out over it.
  it.skipIf(process.platform !== 'linux')("leaves a timeout's 503 alone while a hook still holds it", async () => {
    const root = await tree('slow', ['slow.txt'])
    let holding!: () => void
    const started = new Promise<void>(resolve => (holding = resolve))
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const holder = plugin(app => {
      app.onSend(async ctx => {
        if (ctx.statusCode === 503) {
          holding()
          await held
        }
      })
    })
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ handlerTimeout: 30 * Millisecond }))
      .use(holder)
      .use(staticFiles(s => s.serve(root, { anonymous: true }))) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()
    const file = join(await realpath(root), 'slow.txt')
    const hold = await holdThreadpool()

    const response = app.request('/slow.txt')
    // An answer that is not the held 503 settles the response instead, and the threadpool is let go below. Once the hook
    // holds, the 503 settles it later: caught here, that rejection is no longer the race's.
    const answeredFirst = response.then(res => Promise.reject(new Error(`Answered ${res.status} before the hook held`)))
    answeredFirst.catch(() => undefined)
    try {
      await within(Promise.race([started, answeredFirst]), 'the hook to hold the 503')
      // The server's open runs while the hook holds the 503, and the file stays open until the threadpool is let go.
      hold.passOne()
      await vi.waitFor(() => expect(descriptorsOn(file)).toBe(1))
      // Closed while the hook still holds the 503: the open file has been dealt with before the answer goes out.
      await hold.release()
      await vi.waitFor(() => expect(descriptorsOn(file)).toBe(0))
    } finally {
      try {
        await hold.release()
      } finally {
        release()
      }
    }

    const res = await response
    expect(res.status).toBe(503)
    expect(res.headers.get('etag')).toBe(null)
  })

  // A timed route's signal exists before its handler runs: only a timeout that fired keeps the file from going out.
  it('serves the file on a timed route', async () => {
    const root = await tree('timed', ['report.txt'])
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ handlerTimeout: 30 * Second }))
      .use(staticFiles(s => s.serve(root, { anonymous: true }))) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    const res = await app.request('/report.txt')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('report.txt')
  })

  // The router reads ":" and "*" in a prefix as a parameter and a wildcard: the files would answer URLs they do not have.
  it.each([
    ['/:lang', '":", which the router reads as a parameter'],
    ['/docs*', '"*", which the router reads as a wildcard'],
  ])('fails start-up on the prefix %s, which the router reads as syntax', async (prefix, why) => {
    const root = await tree('nested', ['report.txt'])

    const err = await refusal(s => s.serve(root, { prefix }))

    expect(err).toBeInstanceOf(ErrConfiguration)
    expect(firstLine(err)).toBe(`Cannot serve "${root}": the prefix "${prefix}/" holds ${why}`)
  })

  // The router takes the longest prefix, so neither mount hides the other, whichever is declared first.
  it.each([
    ['outer first', true],
    ['inner first', false],
  ])('serves a mount nested under another one, %s', async (_case, outerFirst) => {
    const outer = await tree('outer', ['assets/app.js'])
    const inner = await tree('inner', ['logo/a.png'])
    await start(s =>
      outerFirst
        ? s.serve(outer).serve(inner, { prefix: '/assets/img' })
        : s.serve(inner, { prefix: '/assets/img' }).serve(outer),
    ).bootstrap()

    expect(await (await app!.request('/assets/app.js')).text()).toBe('assets/app.js')
    expect(await (await app!.request('/assets/img/logo/a.png')).text()).toBe('logo/a.png')
  })

  describe('a file URL with a trailing slash', () => {
    const manual = { redirect: 'manual' } as const

    async function answer(url: string): Promise<[number, string]> {
      const res = await app!.request(url, manual)
      return [res.status, await res.text()]
    }

    it('serves the file as without the slash by default', async () => {
      const root = await tree('slash', ['top.html', 'docs/guide.html', 'docs/index.html', 'docs/a/index.html'])
      await start(s => s.serve(root)).bootstrap()

      expect(await answer('/top.html/')).toEqual([200, 'top.html'])
      expect(await answer('/docs/guide.html/')).toEqual([200, 'docs/guide.html'])
    })

    it("answers 404 when trailingSlash.file is 'not-found'", async () => {
      const root = await tree('slash', ['top.html', 'docs/guide.html', 'docs/index.html', 'docs/a/index.html'])
      await start(s => s.serve(root, { trailingSlash: { file: 'not-found' } })).bootstrap()

      expect((await answer('/top.html/'))[0]).toBe(404)
      expect((await answer('/docs/guide.html/'))[0]).toBe(404)
      expect(await answer('/top.html')).toEqual([200, 'top.html'])
      expect(await answer('/docs/guide.html')).toEqual([200, 'docs/guide.html'])
      expect(await answer('/docs/')).toEqual([200, 'docs/index.html'])
      expect(await answer('/docs/a/')).toEqual([200, 'docs/a/index.html'])
    })

    it('answers 404 in scan mode the same way', async () => {
      const root = await tree('slash-scan', ['docs/guide.html'], false)
      await start(s => s.serve(root, { mode: 'scan', trailingSlash: { file: 'not-found' } })).bootstrap()

      expect((await answer('/docs/guide.html/'))[0]).toBe(404)
      expect(await answer('/docs/guide.html')).toEqual([200, 'docs/guide.html'])
    })

    // Untyped code can pass any string: one the option does not know answers as the default, here and when two mounts
    // that share a directory are compared.
    it('answers a value it does not know as the default', async () => {
      const root = await tree('slash', ['top.html', 'docs/guide.html', 'docs/index.html', 'docs/a/index.html'])
      const other = await tree('other', ['docs/other.html'])
      const unknown = { file: 'nope', directory: 'nope' } as unknown as MountOptions['trailingSlash']
      await start(s => s.serve(root, { trailingSlash: unknown }).serve(other)).bootstrap()

      expect(await answer('/docs/guide.html/')).toEqual([200, 'docs/guide.html'])
      expect(await answer('/docs/other.html/')).toEqual([200, 'docs/other.html'])

      const res = await app!.request('/docs/a', manual)
      expect([res.status, res.headers.get('location')]).toEqual([301, '/docs/a/'])
    })

    it("keeps a file URL with a slash served when only directory is 'serve'", async () => {
      const root = await tree('slash', ['top.html', 'docs/guide.html', 'docs/index.html', 'docs/a/index.html'])
      await start(s => s.serve(root, { trailingSlash: { directory: 'serve' } })).bootstrap()

      expect(await answer('/docs/guide.html/')).toEqual([200, 'docs/guide.html'])
    })
  })

  describe('under requireAuthenticatedByDefault()', () => {
    function gated(options: MountOptions) {
      app = start(s => s.serve(spa, options))
        .install(Authentication(a => a.addCookie(o => o.sessionSecret('s'.repeat(32)).secure(false))))
        .use(authentication())
        .install(Authorization(z => z.requireAuthenticatedByDefault())) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >

      return app
    }

    it('serves an anonymous mount to everyone, as public', async () => {
      await gated({ anonymous: true }).bootstrap()

      const res = await app!.request('/favicon.svg')

      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('public, no-cache')
    })

    // A cookie scheme that renews a session writes the new cookie and `no-store`: a shared cache keeping that answer
    // would hand the cookie to whoever asks for the file next.
    it('keeps a public file uncacheable when authenticating its request renewed a session cookie', async () => {
      class Renewing extends BaseAuthenticationHandler<object> {
        constructor() {
          super({})
        }

        async authenticate(ctx: IContext): Promise<AuthenticateResult> {
          ctx.cookie('session', 'renewed').header('cache-control', 'no-store')
          return AuthenticateResult.none()
        }
      }

      app = start(s => s.serve(spa, { anonymous: true }))
        .install(Authentication(a => a.addStrategy('Renewing', new Renewing())))
        .use(authentication()) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()

      const res = await app.request('/favicon.svg')

      expect(res.status).toBe(200)
      expect(res.headers.get('set-cookie')).toContain('session=renewed')
      expect(res.headers.get('cache-control')).toBe('no-store')
    })

    it('runs the global guards on an anonymous mount, as on any route', async () => {
      class DenyAll implements Guard {
        guard() {
          return false
        }
      }
      app = start(s => s.serve(spa, { anonymous: true }).serve(fixtures, { prefix: '/private' }))
        .install(Authentication(a => a.addCookie(o => o.sessionSecret('s'.repeat(32)).secure(false))))
        .use(authentication())
        .install(Authorization(z => z.requireAuthenticatedByDefault()))
        .install(Guards(g => g.global(DenyAll))) as WebApplication<never, never, unknown, NodeAdapter>
      app.container.bind(DenyAll, t => t.toSelf())
      await app.bootstrap()

      expect((await app.request('/favicon.svg')).status).toBe(403)
      expect((await app.request('/private/hello.txt')).status).toBe(401)
    })

    // A mount that does not say so sits under the application's policy, which may be a cookie.
    it('refuses a mount that is not anonymous to a caller with no identity', async () => {
      await gated({}).bootstrap()

      expect((await app!.request('/favicon.svg')).status).toBe(401)
    })

    it("serves an anonymous mount's fallback to a navigation with no identity", async () => {
      await gated({ anonymous: true, fallback: 'index.html' }).bootstrap()

      expect((await app!.request('/deep/link', { headers: NAVIGATE })).status).toBe(200)
    })

    it('puts the fallback of a mount that is not anonymous under the policy', async () => {
      await gated({ fallback: 'index.html' }).bootstrap()

      expect((await app!.request('/deep/link', { headers: { 'sec-fetch-mode': 'cors' } })).status).toBe(401)
    })
  })

  // Without anonymous the response may depend on a cookie, and only private keeps it out of a shared cache.
  it('writes private Cache-Control on a mount that is not anonymous', async () => {
    await start(s => s.serve(spa)).bootstrap()

    expect((await app!.request('/favicon.svg')).headers.get('cache-control')).toBe('private, no-cache')
  })

  it('caches the files immutable names for immutableMaxAge, and the rest with cacheControl', async () => {
    await start(s =>
      s.serve(spa, { immutable: ['assets/**'], immutableMaxAge: 7 * Day, cacheControl: 'max-age=60', anonymous: true }),
    ).bootstrap()

    expect((await app!.request('/assets/app-eZr2sdaR.js')).headers.get('cache-control')).toBe(
      'public, max-age=604800, immutable',
    )
    expect((await app!.request('/favicon.svg')).headers.get('cache-control')).toBe('public, max-age=60')
  })

  it('preserves quoted cache-control values that contain directive names', async () => {
    const cacheControl = 'no-cache="X-First, Public, X-Last"'
    await start(s => s.serve(spa, { cacheControl })).bootstrap()

    const res = await app!.request('/index.html')

    expect(res.headers.get('cache-control')).toBe(`private, ${cacheControl}`)
  })

  it('adds what headers(file) returns, merging Vary', async () => {
    await start(s =>
      s.serve(spa, {
        headers: (file, path) => (path === 'index.html' ? { 'x-frame-options': 'DENY', vary: 'Cookie' } : undefined),
      }),
    ).bootstrap()

    const res = await app!.request('/index.html')

    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('vary')).toBe('Cookie, Accept-Encoding')
  })

  it('fails start-up on a header named __proto__ from headers(file)', async () => {
    const err = await refusal(s => s.serve(spa, { headers: () => ({ ['__proto__']: 'kept' }) }))

    expect(err).toBeInstanceOf(ErrConfiguration)
    expect(firstLine(err)).toBe(
      `Cannot serve "${spa}": headers(file) returned "__proto__" for "assets/app-eZr2sdaR.js", which a reply cannot send`,
    )
  })

  it.each([
    [{ headers: () => ({ 'x-bad': 'first\nsecond' }) }, '"x-bad"'],
    [{ headers: () => ({ 'invalid name': 'value' }) }, '"invalid name"'],
    [{ cacheControl: 'max-age=1, ext="first\nsecond"' }, 'cacheControl'],
  ] as Array<[MountOptions, string]>)('refuses a header the server cannot send (%o)', async (options, header) => {
    const err = await refusal(s => s.serve(spa, options))

    expect(err).toBeInstanceOf(ErrConfiguration)
    expect(firstLine(err)).toContain(header)
  })

  // A plugin such as cors() writes Vary: Origin first; replacing it lets a shared cache hand one origin's
  // Access-Control-Allow-Origin to another.
  it('keeps a Vary written before it, adding Accept-Encoding', async () => {
    const varying = plugin(app => {
      app.onRequest(ctx => {
        ctx.header('vary', 'Origin')
      })
    })

    await start(s => s.serve(spa, { anonymous: true }), [varying]).bootstrap()

    expect((await app!.request('/index.html')).headers.get('vary')).toBe('Origin, Accept-Encoding')
  })

  describe('refuses an option that overrides what the mount derives', () => {
    it.each([
      [{ cacheControl: 'public, max-age=60' }, `cacheControl names "public", which the mount derives from anonymous`],
      [
        { immutableMaxAge: 500 * Millisecond },
        'immutableMaxAge is 500ms, under the one second Cache-Control can carry',
      ],
      [
        { headers: () => ({ ETag: '"mine"' }) },
        `headers(file) returned "etag" for "assets/app-eZr2sdaR.js", which the server computes`,
      ],
      [
        { headers: () => ({ 'transfer-encoding': 'chunked' }) },
        `headers(file) returned "transfer-encoding" for "assets/app-eZr2sdaR.js", which the server computes`,
      ],
      [
        { headers: () => ({ 'cache-control': 'no-store' }) },
        `headers(file) returned "cache-control" for "assets/app-eZr2sdaR.js", which the server computes`,
      ],
    ] as Array<[MountOptions, string]>)('%o', async (options, detail) => {
      const err = await refusal(s => s.serve(spa, options))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(firstLine(err)).toBe(`Cannot serve "${spa}": ${detail}`)
    })
  })

  // Forgetting the build step must fail the deployment, not answer every request with a 404.
  it('fails start-up on a root with no manifest', async () => {
    const root = await tree('unbuilt', ['index.html'], false)

    const err = await refusal(s => s.serve(root))

    expect(err).toBeInstanceOf(ErrStaticManifest)
    expect(firstLine(err)).toBe(`Cannot serve "${root}": static.manifest.json is missing`)
  })

  // Start-up checks sizes alone, so a cold start reads no file's bytes. Bytes replaced at the same length are served
  // under the old ETag: verifyStatic, run on the release before it is deployed, is the check that refuses them.
  it.each([
    ['the file', (_manifest: StaticManifest) => 'app.js'],
    ['a variant', (manifest: StaticManifest) => manifest.files['app.js']!.variants.br!.path],
  ])('boots with %s replaced at the same length, which verifyStatic refuses', async (_case, pathOf) => {
    const root = join(dir, 'replaced')
    await mkdir(root)
    await writeFile(join(root, 'app.js'), 'console.log("a")\n'.repeat(100))
    await buildStatic({ root })
    const replaced = pathOf(await readManifest(root))
    const { size } = await stat(join(root, replaced))
    await writeFile(join(root, replaced), 'x'.repeat(size))

    await start(s => s.serve(root, { anonymous: true })).bootstrap()
    const err = (await verifyStatic({ root }).catch((cause: unknown) => cause)) as Error

    expect((await app!.request('/app.js')).status).toBe(200)
    expect(err).toBeInstanceOf(ErrStaticManifest)
    expect(firstLine(err)).toBe(
      `Cannot serve "${root}": "${replaced}" changed after the build, its bytes no longer match the manifest's hash`,
    )
  })

  // A path is the application's text: "__proto__" is a file like any other, in the manifest and on the router.
  it('serves a file named __proto__', async () => {
    const root = join(dir, 'proto')
    await mkdir(root)
    await writeFile(join(root, '__proto__'), 'proto')
    await buildStatic({ root, types: { ['__proto__']: 'text/plain' } })
    await start(s => s.serve(root, { anonymous: true })).bootstrap()

    const res = await app!.request('/__proto__')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('proto')
  })

  describe('dotfiles and exclude', () => {
    /** The application with `routes` mounted beside the mount. */
    function startWith(configure: StaticConfigurer, routes: Router<any, any, any, any, any>) {
      return start(configure).mount(routes) as WebApplication<never, never, unknown, NodeAdapter>
    }

    it('serves a listed dotfile only when the mount allows it', async () => {
      const root = await tree('dotfile', ['.env.txt', 'hello.txt'], false)
      await buildStatic({ root, dotfiles: 'allow' })
      const routes = new Router().get('/send', ctx => sendFile(ctx, '.env.txt'))

      await startWith(s => s.serve(root), routes).bootstrap()
      expect([(await app!.request('/.env.txt')).status, (await app!.request('/send')).status]).toEqual([404, 404])
      await app!.close()

      await startWith(s => s.serve(root, { dotfiles: 'allow' }), routes).bootstrap()
      const res = await app!.request('/.env.txt')
      expect([res.status, await res.text()]).toEqual([200, '.env.txt'])
    })

    // A glob naming a directory covers what it holds, as exclude reads it.
    it('keeps every file under a directory unrouted names off the router, and sendFile still sends them', async () => {
      const root = await tree('unrouted-dir', ['assets/a.css', 'hello.txt'])
      const routes = new Router().get('/send', ctx => sendFile(ctx, 'assets/a.css'))

      await startWith(s => s.serve(root, { unrouted: ['assets'] }), routes).bootstrap()

      expect([(await app!.request('/assets/a.css')).status, (await app!.request('/send')).status]).toEqual([404, 200])
    })

    it("stops serving .well-known under dotfiles 'ignore'", async () => {
      const root = await tree('ignore', ['.well-known/security.txt'])
      await start(s => s.serve(root, { dotfiles: 'ignore' })).bootstrap()

      expect((await app!.request('/.well-known/security.txt')).status).toBe(404)
    })

    it("refuses dotfiles 'deny' on a manifest mount at start-up", async () => {
      const root = await tree('deny', ['hello.txt'])

      const err = await refusal(s => s.serve(root, { dotfiles: 'deny' }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain("dotfiles 'deny'")
    })

    it('keeps an excluded file off every route, sendFile and assetURL', async () => {
      const root = await tree('exclude', ['secret/x.txt', 'secret/.y.txt'], false)
      await buildStatic({ root, dotfiles: 'allow' })
      const routes = new Router()
        .get('/send', ctx => sendFile(ctx, 'secret/x.txt'))
        .get('/asset', ctx => {
          try {
            return assetURL(ctx, 'secret/x.txt')
          } catch (err) {
            return `${(err as Error).name}|${(err as Error).message.split('\n')[0]}`
          }
        })

      await startWith(s => s.serve(root, { dotfiles: 'allow', exclude: ['secret/**'] }), routes).bootstrap()

      expect([
        (await app!.request('/secret/x.txt')).status,
        (await app!.request('/secret/.y.txt')).status,
        (await app!.request('/send')).status,
      ]).toEqual([404, 404, 404])
      expect(await (await app!.request('/asset')).text()).toBe(
        `ErrStaticFileUnavailable|Cannot build the URL of "secret/x.txt": the mount of "${root}" lists no such file`,
      )
    })

    it('applies exclude in scan mode', async () => {
      const root = await tree('scan-exclude', ['secret/x.txt', 'hello.txt'], false)
      await start(s => s.serve(root, { mode: 'scan', exclude: ['secret/**'] })).bootstrap()

      expect([(await app!.request('/secret/x.txt')).status, (await app!.request('/hello.txt')).status]).toEqual([
        404, 200,
      ])
    })

    it('lets unrouted match dotfiles, which sendFile still sends', async () => {
      const root = await tree('unrouted', ['private/x.txt', 'private/.h.txt'], false)
      await buildStatic({ root, dotfiles: 'allow' })
      const routes = new Router().get('/send', ctx => sendFile(ctx, 'private/.h.txt'))

      await startWith(s => s.serve(root, { dotfiles: 'allow', unrouted: ['private/**'] }), routes).bootstrap()

      expect([(await app!.request('/private/x.txt')).status, (await app!.request('/private/.h.txt')).status]).toEqual([
        404, 404,
      ])
      const sent = await app!.request('/send')
      expect([sent.status, await sent.text()]).toEqual([200, 'private/.h.txt'])
    })
  })

  describe('in scan mode', () => {
    it('serves a snapshot of the root taken at start-up', async () => {
      const root = await tree('dev', ['index.html'], false)
      await start(s => s.serve(root, { mode: 'scan' })).bootstrap()
      await writeFile(join(root, 'later.html'), 'later')

      expect(await (await app!.request('/index.html')).text()).toBe('index.html')
      expect((await app!.request('/later.html')).status).toBe(404)
    })

    // A scan hashes every file at start-up and compresses nothing: a production server pays that on every boot.
    it('is refused in production', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const root = await tree('dev', ['index.html'], false)

      const err = await refusal(s => s.serve(root, { mode: 'scan' }))

      expect(err).toBeInstanceOf(ErrStaticScanInProduction)
      expect((err as ErrStaticScanInProduction).code).toBe('ERR_STATIC_SCAN_IN_PRODUCTION')
    })

    it('is served in production after allowProduction()', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const root = await tree('dev', ['index.html'], false)

      await start(s => s.serve(root, { mode: 'scan' }).allowProduction()).bootstrap()

      expect((await app!.request('/index.html')).status).toBe(200)
    })
  })

  describe('a fingerprinted URL', () => {
    const IMMUTABLE = 'private, max-age=31536000, immutable'
    let root: string
    let files: StaticManifest['files']

    beforeEach(async () => {
      root = await tree('fp', ['logo.png', 'assets/app.js', 'index.html'], false)
      await writeFile(join(root, 'assets/app.js'), 'x'.repeat(2048))
      await buildStatic({ root })
      files = (await readManifest(root)).files
    })

    it("answers with the file's bytes and ETag, cached as immutable", async () => {
      await start(s => s.serve(root)).bootstrap()

      const alias = await app!.request(`/assets/app.${fp(files['assets/app.js']!.hash)}.js`)
      const plain = await app!.request('/assets/app.js')

      expect(alias.status).toBe(200)
      expect(await alias.text()).toBe('x'.repeat(2048))
      expect(alias.headers.get('cache-control')).toBe(IMMUTABLE)
      expect(alias.headers.get('etag')).toBe(plain.headers.get('etag'))
    })

    it('is public for an anonymous mount and lasts immutableMaxAge', async () => {
      await start(s => s.serve(root, { anonymous: true, immutableMaxAge: 60 * Second })).bootstrap()

      const res = await app!.request(`/logo.${fp(files['logo.png']!.hash)}.png`)

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('logo.png')
      expect(res.headers.get('cache-control')).toBe('public, max-age=60, immutable')
    })

    it("answers 304 to the file's ETag", async () => {
      await start(s => s.serve(root)).bootstrap()

      const res = await app!.request(`/assets/app.${fp(files['assets/app.js']!.hash)}.js`, {
        headers: { 'if-none-match': `"${files['assets/app.js']!.hash}"` },
      })

      expect(res.status).toBe(304)
    })

    it("negotiates the file's variants", async () => {
      await start(s => s.serve(root)).bootstrap()

      const res = await app!.request(`/assets/app.${fp(files['assets/app.js']!.hash)}.js`, {
        headers: { 'accept-encoding': 'br' },
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('content-encoding')).toBe('br')
      expect(res.headers.get('etag')).toBe(`"${files['assets/app.js']!.variants.br!.hash}"`)
    })

    // A cache that holds the alias as immutable must never be given other bytes under it.
    it.each(['logo.png', 'assets/app.js'])('answers 404 to a stale fingerprint of %s', async name => {
      await start(s => s.serve(root)).bootstrap()
      const right = fp(files[name]!.hash)
      const bad = `${right[0] === 'A' ? 'B' : 'A'}${right.slice(1)}`
      const ext = name.slice(name.lastIndexOf('.'))

      const res = await app!.request(`/${name.slice(0, -ext.length)}.${bad}${ext}`)

      expect(res.status).toBe(404)
    })

    it("answers 404 with a trailing slash when trailingSlash.file is 'not-found'", async () => {
      await start(s => s.serve(root, { trailingSlash: { file: 'not-found' } })).bootstrap()
      const alias = `/assets/app.${fp(files['assets/app.js']!.hash)}.js`

      const slashed = await app!.request(`${alias}/`)
      const bare = await app!.request(alias)

      expect(slashed.status).toBe(404)
      expect([bare.status, await bare.text()]).toEqual([200, 'x'.repeat(2048)])
    })

    it('is not registered for a file unrouted names', async () => {
      await start(s => s.serve(root, { unrouted: ['index.html'] })).bootstrap()

      const res = await app!.request(`/index.${fp(files['index.html']!.hash)}.html`)

      expect(res.status).toBe(404)
    })

    // A navigation the fallback would answer is still no file's stale fingerprint: the newer bytes never answer it.
    it('answers 404 to a navigation to a stale fingerprint of a root file, on a mount with a fallback', async () => {
      await start(s => s.serve(root, { fallback: 'index.html' })).bootstrap()
      const right = fp(files['index.html']!.hash)
      const bad = `${right[0] === 'A' ? 'B' : 'A'}${right.slice(1)}`

      const stale = await app!.request(`/index.${bad}.html`, { headers: NAVIGATE })
      const deep = await app!.request('/deep/link', { headers: NAVIGATE })

      expect([stale.status, deep.status, await deep.text()]).toEqual([404, 200, 'index.html'])
    })

    // A name may hold a line separator, which a regular expression's "." does not match by default.
    it('answers 404 to a stale fingerprint of a root file whose name holds a line separator', async () => {
      const named = await tree('separator', ['index.html', 'releasenotes.html'])
      await start(s => s.serve(named, { fallback: 'index.html' })).bootstrap()

      const res = await app!.request(`/${encodeURIComponent('releasenotes')}.AAAAAAAAAA.html`, {
        headers: NAVIGATE,
      })

      expect(res.status).toBe(404)
    })
  })

  describe('refuses two answers for one URL', () => {
    const name = (root: string, path: string) => relative(process.cwd(), join(root, path))

    // A real file at another file's fingerprinted URL would answer one URL with two files.
    it.each([['logo.png'], ['assets/logo.png']])('from a file at the fingerprinted URL of %s', async p => {
      const alias = p.replace(/\.png$/, `.${fp(createHash('sha256').update(p).digest('base64'))}.png`)
      const root = await tree('alias', [p, alias])

      const err = await refusal(s => s.serve(root))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/${alias}": "${name(root, alias)}" and "${name(root, p)}" both answer it`,
      )
    })

    it("from an application route at a file's fingerprinted URL", async () => {
      const root = await tree('logo', ['logo.png'])
      const url = `/logo.${fp((await readManifest(root)).files['logo.png']!.hash)}.png`
      app = start(s => s.serve(root)).mount(new Router().get(url, () => 'app')) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_ROUTE_CONFLICT' })
    })

    it('from two mounts', async () => {
      const one = await tree('one', ['a.txt'])
      const two = await tree('two', ['a.txt'])

      const err = await refusal(s => s.serve(one).serve(two))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/a.txt": "${name(one, 'a.txt')}" and "${name(two, 'a.txt')}" both answer it`,
      )
    })

    // find-my-way takes the longest wildcard: the nested mount's directory route would answer, and miss, the other's file.
    it("from a mount whose directory route takes in another mount's directory", async () => {
      const outer = await tree('outer', ['static/img/a.png'])
      const inner = await tree('inner', ['img/b.png'])

      const err = await refusal(s => s.serve(outer).serve(inner, { prefix: '/static' }))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/static/img/a.png": "${name(outer, 'static/img/a.png')}" and "${name(inner, 'img/b.png')}" both answer it`,
      )
    })

    // One route carries one gate: merging the two would expose the protected files or lock out the public ones.
    it('from two mounts sharing a directory that disagree on anonymous', async () => {
      const open = await tree('open', ['assets/a.js'])
      const closed = await tree('closed', ['assets/b.js'])

      const err = await refusal(s => s.serve(open, { anonymous: true }).serve(closed))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/assets/*": "${name(open, 'assets/a.js')}" and "${name(closed, 'assets/b.js')}" both answer it`,
      )
    })

    // One route carries one rule for a trailing slash: merging the two would apply one mount's to the other's files.
    it.each<[string, MountOptions['trailingSlash']]>([
      ['file', { file: 'not-found' }],
      ['directory', { directory: 'serve' }],
    ])('from two mounts sharing a directory that disagree on trailingSlash.%s', async (_member, trailingSlash) => {
      const plain = await tree('plain', ['assets/a.js'])
      const strict = await tree('strict', ['assets/b.js'])

      const err = await refusal(s => s.serve(plain).serve(strict, { trailingSlash }))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/assets/*": "${name(plain, 'assets/a.js')}" and "${name(strict, 'assets/b.js')}" both answer it`,
      )
    })

    it("from a fallback at another mount's directory", async () => {
      const outer = await tree('outer', ['b/x.js'])
      const inner = await tree('inner', ['index.html'])

      const err = await refusal(s => s.serve(outer).serve(inner, { prefix: '/b', fallback: 'index.html' }))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/b/*": "${name(outer, 'b/x.js')}" and "${name(inner, 'index.html')}" both answer it`,
      )
      expect(err.message).toContain('Remove fallback from the mount that sets it')
      expect(err.message).not.toContain('unrouted')
    })

    it("from a fallback at another mount's directory, registered first", async () => {
      const outer = await tree('outer', ['b/x.js'])
      const inner = await tree('inner', ['index.html'])

      const err = await refusal(s => s.serve(inner, { prefix: '/b', fallback: 'index.html' }).serve(outer))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/b/*": "${name(inner, 'index.html')}" and "${name(outer, 'b/x.js')}" both answer it`,
      )
      expect(err.message).toContain('Remove fallback from the mount that sets it')
    })

    it('from two fallbacks at one prefix', async () => {
      const one = await tree('one', ['index.html'])
      const two = await tree('two', ['shell.html'])

      const err = await refusal(s => s.serve(one, { fallback: 'index.html' }).serve(two, { fallback: 'shell.html' }))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/*": "${name(one, 'index.html')}" and "${name(two, 'shell.html')}" both answer it`,
      )
    })

    // A prefix with no index there is the fallback's URL too: one equal to another mount's file would take it over.
    it.each([
      ['after', 'outer first'],
      ['before', 'inner first'],
    ])("from a fallback whose prefix is another mount's file, registered %s it", async (_order, which) => {
      const outer = await tree('outer', ['assets/a.js'])
      const inner = await tree('inner', ['index.html'])
      const shell = { prefix: '/assets/a.js', unrouted: ['index.html'], fallback: 'index.html' }

      const err = await refusal(s =>
        which === 'outer first' ? s.serve(outer).serve(inner, shell) : s.serve(inner, shell).serve(outer),
      )

      const [first, second] =
        which === 'outer first'
          ? [name(outer, 'assets/a.js'), name(inner, 'index.html')]
          : [name(inner, 'index.html'), name(outer, 'assets/a.js')]
      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(`Cannot register "/assets/a.js": "${first}" and "${second}" both answer it`)
      expect(err.message).toContain('Remove fallback from the mount that sets it')
    })

    it("from a fallback that takes in another mount's files", async () => {
      const outer = await tree('outer', ['b/c/x.js'])
      const inner = await tree('inner', ['index.html'])

      const err = await refusal(s => s.serve(outer).serve(inner, { prefix: '/b/c', fallback: 'index.html' }))

      expect(err).toBeInstanceOf(ErrStaticRouteConflict)
      expect(firstLine(err)).toBe(
        `Cannot register "/b/c/x.js": "${name(outer, 'b/c/x.js')}" and "${name(inner, 'index.html')}" both answer it`,
      )
      expect(err.message).toContain('Remove fallback from the mount that sets it')
    })

    // The mount answers GET and HEAD alone: a form posting to a file's URL takes nothing from it.
    it('but not from a POST registered after the mount at the URL of a file under a directory', async () => {
      const root = await tree('nested', ['assets/private/report.txt'])
      start(s => s.serve(root, { anonymous: true })).mount(
        new Router().post('/assets/private/report.txt', () => 'posted'),
      )
      await app!.bootstrap()

      expect(await (await app!.request('/assets/private/report.txt', { method: 'POST' })).text()).toBe('posted')
      expect(await (await app!.request('/assets/private/report.txt')).text()).toBe('assets/private/report.txt')
    })

    // Either order: the live mount claims its prefix first here, and the index of the mount declared after it answers
    // that URL too.
    it('from a scan mount with an index at the prefix of a live mount declared before it', async () => {
      const live = join(dir, 'live')
      await mkdir(live)
      const site = await tree('site', ['index.html'], false)

      const err = await refusal(s =>
        s.serve(live, { mode: 'live', prefix: '/up' }).serve(site, { mode: 'scan', prefix: '/up' }),
      )

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(firstLine(err)).toBe(
        `Cannot serve "${live}" in live mode: "${name(site, 'index.html')}" answers "/up/" under its prefix`,
      )
    })

    // Only the router's duplicate is a conflict: another plugin's refusal of the route must reach the reader as written.
    it('but lets another error from registering a route through as it was thrown', async () => {
      const refused = new Error('refused by policy')
      const earlier = plugin(app => {
        app.onRoute(() => {
          throw refused
        })
      })

      expect(await refusal(s => s.serve(fixtures), [earlier])).toBe(refused)
    })
  })

  // Two are the user's to register: both serve, each at its own prefix.
  it('serves two staticFiles(...) on one server, each at its prefix', async () => {
    app = start(s => s.serve(fixtures)).use(staticFiles(s => s.serve(spa, { prefix: '/app' }))) as WebApplication<
      never,
      never,
      unknown,
      NodeAdapter
    >
    await app.bootstrap()
    const index = await readFile(join(spa, 'index.html'), 'utf8')

    const hello = await app.request('/hello.txt')
    const spaIndex = await app.request('/app/')
    expect([hello.status, (await hello.text()).trim(), spaIndex.status, await spaIndex.text()]).toEqual([
      200,
      'hello static world',
      200,
      index,
    ])
  })

  // A top-level directory's index answers the directory's URL as a route of its own.
  it("answers a directory's URL with its index", async () => {
    const root = await tree('docs', ['docs/index.html', 'docs/guide.html'])
    await start(s => s.serve(root)).bootstrap()

    expect(await (await app!.request('/docs/')).text()).toBe('docs/index.html')
  })

  // A directory's index answers the directory's own URL as a route of its own: an application route there is a
  // duplicate.
  it("refuses an application route at a directory's own URL", async () => {
    const root = await tree('docs', ['docs/index.html', 'docs/guide.html'])
    app = start(s => s.serve(root)).mount(new Router().get('/docs', () => 'app')) as WebApplication<
      never,
      never,
      unknown,
      NodeAdapter
    >

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_ROUTE_CONFLICT' })
  })

  // An index's relative URLs resolve against its directory only when the URL ends in "/": the bare spelling is sent
  // there, to the URL the index is registered at, never to one taken from the request's path.
  describe('an index requested without its trailing slash', () => {
    const manual = { redirect: 'manual' } as const

    async function redirected(url: string, init: RequestInit = {}): Promise<[number, string | null, string]> {
      const res = await app!.request(url, { ...manual, ...init })
      return [res.status, res.headers.get('location'), await res.text()]
    }

    it.each([
      ['/docs', '/docs/'],
      ['/docs?x=1&y=%2F', '/docs/?x=1&y=%2F'],
      ['/docs/a', '/docs/a/'],
      ['/docs/a?x', '/docs/a/?x'],
    ])('redirects %s to %s with a 301', async (url, location) => {
      const root = await tree('docs', ['docs/index.html', 'docs/guide.html', 'docs/a/index.html'])
      await start(s => s.serve(root)).bootstrap()

      expect(await redirected(url)).toEqual([301, location, ''])
    })

    // The redirect is cached as the index it leads to: a guarded mount's never by a shared cache.
    it.each([
      ['/docs', {}, 'private, no-cache'],
      ['/docs/a', {}, 'private, no-cache'],
      ['/docs', { anonymous: true }, 'public, no-cache'],
      ['/docs', { cacheControl: 'max-age=60' }, 'private, max-age=60'],
      ['/docs/a', { anonymous: true, immutable: ['docs/a/index.html'] }, 'public, max-age=31536000, immutable'],
    ] as Array<[string, MountOptions, string]>)(
      'sends %s %o with the Cache-Control of its index',
      async (url, options, cacheControl) => {
        const root = await tree('docs', ['docs/index.html', 'docs/a/index.html'])
        await start(s => s.serve(root, options)).bootstrap()

        const res = await app!.request(url, manual)
        expect([res.status, res.headers.get('cache-control')]).toEqual([301, cacheControl])
      },
    )

    it('answers a HEAD the same way', async () => {
      const root = await tree('docs', ['docs/index.html'])
      await start(s => s.serve(root)).bootstrap()

      const res = await app!.request('/docs', { ...manual, method: 'HEAD' })
      expect([res.status, res.headers.get('location')]).toEqual([301, '/docs/'])
    })

    it.each([
      ['/docs/', 'docs/index.html'],
      ['/docs/a/', 'docs/a/index.html'],
      ['/', 'index.html'],
    ])('serves %s, which ends in "/"', async (url, body) => {
      const root = await tree('docs', ['index.html', 'docs/index.html', 'docs/a/index.html'])
      await start(s => s.serve(root)).bootstrap()

      expect(await redirected(url)).toEqual([200, null, body])
    })

    it.each([
      ['/docs', 'docs/index.html'],
      ['/docs/a', 'docs/a/index.html'],
      ['/docs/', 'docs/index.html'],
    ])("serves %s in place when trailingSlash.directory is 'serve'", async (url, body) => {
      const root = await tree('docs', ['docs/index.html', 'docs/a/index.html'])
      await start(s => s.serve(root, { trailingSlash: { directory: 'serve' } })).bootstrap()

      expect(await redirected(url)).toEqual([200, null, body])
    })

    it("serves a mount's prefix in place when trailingSlash.directory is 'serve'", async () => {
      await start(s => s.serve(spa, { prefix: '/app', trailingSlash: { directory: 'serve' } })).bootstrap()

      const [status, location, body] = await redirected('/app')

      expect([status, location]).toEqual([200, null])
      expect(body).toContain('<div id="root">')
    })

    it("redirects a mount's prefix to the mount's index", async () => {
      await start(s => s.serve(spa, { prefix: '/app' })).bootstrap()

      expect((await redirected('/app')).slice(0, 2)).toEqual([301, '/app/'])
    })

    // The base is the request's: kept when the client sent it, left out when it did not.
    it.each([
      ['/api/r/m/docs?x=1', '/api/r/m/docs/?x=1'],
      ['/r/m/docs', '/r/m/docs/'],
      ['/api/r/m', '/api/r/m/'],
    ])('redirects %s under a base path and a router to %s', async (url, location) => {
      const root = await tree('docs', ['index.html', 'docs/index.html'])
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .basePath('/api')
        .mount(new Router('/r').use(staticFiles(s => s.serve(root, { prefix: '/m' })))) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >
      await app.bootstrap()

      expect((await redirected(url)).slice(0, 2)).toEqual([301, location])
    })

    // The server reads the base alone as "/", with or without the slash: the index at the server's root still answers
    // only the slashed spelling.
    it.each([
      ['/api?x=1', 301, '/api/?x=1'],
      ['/api', 301, '/api/'],
      ['/api/', 200, null],
      ['/api/?x=1', 200, null],
      ['/', 200, null],
    ])('answers %s with %i under a base path, for an index at the root', async (url, status, location) => {
      const root = await tree('docs', ['index.html'])
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .basePath('/api')
        .use(staticFiles(s => s.serve(root))) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()

      expect((await redirected(url)).slice(0, 2)).toEqual([status, location])
    })

    // "::" in a router's path is a literal ":": the Location spells the URL the route answers.
    it("spells a router path's escaped colon as the colon it matches", async () => {
      const root = await tree('docs', ['docs/index.html'])
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) }).mount(
        new Router('/service::name').use(staticFiles(s => s.serve(root))),
      ) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()

      const [status, location] = await redirected('/service:name/docs')
      expect([status, location]).toEqual([301, '/service:name/docs/'])
      expect(await (await app.request(location!)).text()).toBe('docs/index.html')
    })

    // An absolute-form target names a host of the client's choosing, and still matches the route: the Location takes
    // nothing from it but the query.
    it('redirects an absolute-form request to the registered URL, not to the host it names', async () => {
      const root = await tree('docs', ['docs/index.html'])
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
        .use(staticFiles(s => s.serve(root))) as WebApplication<never, never, unknown, NodeAdapter>
      const { address } = await app.run()

      const res = await absoluteFormGet(address.origin, '/docs?x=1', 'http://evil.example')

      expect([res.status, res.location]).toEqual([301, '/docs/?x=1'])
    })

    // A matcher may take a path the route does not spell: the Location is still the URL the index is registered at.
    it('redirects a spelling the matcher accepts to the registered URL', async () => {
      const root = await tree('docs', ['docs/index.html'])
      const caseless: RouteMatcherFactory = <S>(strategies: Parameters<RouteMatcherFactory>[0]): RouteMatcher<S> => {
        const matcher = findMyWayMatcher<S>(strategies)
        return {
          add: (method, path, constraints, store) => matcher.add(method, path, constraints, store),
          match: (method, path, constraints) => matcher.match(method, path.toLowerCase(), constraints),
        }
      }
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .server(() => ({ matcher: caseless }))
        .use(staticFiles(s => s.serve(root))) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()

      expect((await redirected('/DOCS?x=1')).slice(0, 2)).toEqual([301, '/docs/?x=1'])
    })

    // A name is sent percent-encoded: the Location spells it as a request for it would.
    it('percent-encodes the directory in the Location', async () => {
      const root = await tree('names', ['café menu/index.html', '100%/index.html'])
      await start(s => s.serve(root)).bootstrap()

      expect((await redirected('/caf%C3%A9%20menu')).slice(0, 2)).toEqual([301, '/caf%C3%A9%20menu/'])
      expect((await redirected('/100%25')).slice(0, 2)).toEqual([301, '/100%25/'])
    })

    // A Location starting with "//" names another host: no path of the request may become one.
    it.each(['//evil.example', '//docs', '//evil.example/docs', '/docs//', '/\\evil.example'])(
      'sends %s to no other host',
      async url => {
        const root = await tree('docs', ['index.html', 'docs/index.html'])
        await start(s => s.serve(root)).bootstrap()

        const location = (await redirected(url))[1]
        expect(location === null || /^\/[^/\\]/.test(location), String(location)).toBe(true)
      },
    )
  })

  describe('trailingSlash through the configuration schema', () => {
    async function configured(mount: object): Promise<void> {
      const appConfigSchema = $t.Object(
        { app: $t.Object({ static: $t.Object(StaticConfigSchema.properties, { default: {} }) }, { default: {} }) },
        { default: {} },
      )
      const config = newConfiguration(appConfigSchema)
        .source(new InlineConfigSource({ app: { static: { mounts: [mount] } } }))
        .build().config

      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }), config }).use(
        staticFiles((s, { config }) => s.config(config.app.static)),
      ) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()
    }

    it('reads trailingSlash from a mount', async () => {
      const root = await tree('cfg', ['docs/guide.html', 'docs/index.html'])
      await configured({ root, trailingSlash: { file: 'not-found', directory: 'serve' } })

      const slashed = await app!.request('/docs/guide.html/')
      const bare = await app!.request('/docs/guide.html')
      const directory = await app!.request('/docs', { redirect: 'manual' })

      expect(slashed.status).toBe(404)
      expect([bare.status, await bare.text()]).toEqual([200, 'docs/guide.html'])
      expect([directory.status, directory.headers.get('location'), await directory.text()]).toEqual([
        200,
        null,
        'docs/index.html',
      ])
    })

    it.each([[{ file: 'redirect' }], [{ directory: 'not-found' }]])(
      'refuses the value it does not know in %j',
      async trailingSlash => {
        const root = await tree('cfg', ['docs/guide.html'])

        await expect(configured({ root, trailingSlash })).rejects.toThrow(ErrConfigValidation)
      },
    )
  })

  describe('with a fallback', () => {
    it('answers a navigation no route claims with the file', async () => {
      await start(s => s.serve(spa, { fallback: 'index.html' })).bootstrap()
      const index = await readFile(join(spa, 'index.html'), 'utf8')

      const { hash } = (await readManifest(spa)).files['index.html']!

      const res = await app!.request('/deep/link', { headers: { ...NAVIGATE, 'accept-encoding': 'identity' } })

      expect(res.status).toBe(200)
      expect(await res.text()).toBe(index)
      expect(res.headers.get('etag')).toBe(`"${hash}"`)
      expect(res.headers.get('vary')).toBe('Sec-Fetch-Mode, Sec-Fetch-Dest, Accept, Accept-Encoding')
    })

    it('answers 404 for a request that is not a navigation, varying on the headers that said so', async () => {
      await start(s => s.serve(spa, { fallback: 'index.html' })).bootstrap()

      const res = await app!.request('/deep/link', { headers: { 'sec-fetch-mode': 'cors' } })

      expect(res.status).toBe(404)
      expect(res.headers.get('vary')).toBe('Sec-Fetch-Mode, Sec-Fetch-Dest, Accept')
    })

    it('answers 404 for a missing file, even to a navigation', async () => {
      await start(s => s.serve(spa, { fallback: 'index.html' })).bootstrap()

      expect((await app!.request('/missing.js', { headers: NAVIGATE })).status).toBe(404)
    })

    // A directory of files is a route that ranks above the fallback: a navigation under it is that route's miss.
    it('leaves a directory of files its own 404', async () => {
      await start(s => s.serve(spa, { fallback: 'index.html' })).bootstrap()

      expect((await app!.request('/assets/deep', { headers: NAVIGATE })).status).toBe(404)
    })

    it('serves a file unrouted keeps off the router', async () => {
      await start(s => s.serve(spa, { unrouted: ['index.html'], fallback: 'index.html' })).bootstrap()
      const index = await readFile(join(spa, 'index.html'), 'utf8')

      const named = await app!.request('/index.html', { headers: NAVIGATE })
      const root = await app!.request('/', { headers: NAVIGATE })

      expect([named.status, await named.text()]).toEqual([200, index])
      expect([root.status, await root.text()]).toEqual([200, index])
    })

    it("answers under its mount's prefix", async () => {
      await start(s => s.serve(spa, { prefix: '/app', fallback: 'index.html' })).bootstrap()
      const index = await readFile(join(spa, 'index.html'), 'utf8')

      const inside = await app!.request('/app/deep/link', { headers: NAVIGATE })

      expect([inside.status, await inside.text()]).toEqual([200, index])
      expect((await app!.request('/other', { headers: NAVIGATE })).status).toBe(404)
    })

    // With no index routed there, the prefix itself is a URL no route claims: the wildcard alone would miss it.
    it('answers at its prefix when no index does', async () => {
      await start(s => s.serve(spa, { prefix: '/app', unrouted: ['index.html'], fallback: 'index.html' })).bootstrap()
      const index = await readFile(join(spa, 'index.html'), 'utf8')

      const bare = await app!.request('/app', { headers: NAVIGATE })
      const slashed = await app!.request('/app/', { headers: NAVIGATE })

      expect([bare.status, await bare.text()]).toEqual([200, index])
      expect([slashed.status, await slashed.text()]).toEqual([200, index])
    })

    it('leaves an application route its own answer', async () => {
      app = start(s => s.serve(spa, { fallback: 'index.html' })).mount(
        new Router().get('/api/x', () => 'api'),
      ) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()

      expect(await (await app.request('/api/x', { headers: NAVIGATE })).text()).toBe('api')
    })

    it('fails start-up on a fallback the mount does not list', async () => {
      const err = await refusal(s => s.serve(spa, { fallback: 'missing.html' }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(firstLine(err)).toBe(`Cannot serve "${spa}": fallback "missing.html" names no file the mount lists`)
    })

    it("refuses an application route at the fallback's URL", async () => {
      app = start(s => s.serve(spa, { fallback: 'index.html' })).mount(
        new Router().get('/*', () => 'app'),
      ) as WebApplication<never, never, unknown, NodeAdapter>

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_ROUTE_CONFLICT' })
    })
  })

  describe('route names and answers beside the documented responses', () => {
    @Catch(ErrHTTPNotFound)
    class JSONNotFound implements ErrorHandler<ErrHTTPNotFound> {
      handle(ctx: IContext): ActionResult {
        ctx.status(404)
        ctx.header('content-type', 'application/vnd.error+json')

        return { missing: true }
      }
    }

    /** What the server answers for `url`: status, content type and body. */
    async function answer(url: string) {
      const res = await app!.request(url)

      return { status: res.status, type: res.headers.get('content-type'), body: await res.text() }
    }

    it('names its routes after their URLs', async () => {
      const root = await tree('named', ['app.js', 'index.html', 'docs/index.html', 'a.b.txt', 'a_b.txt'], false)
      await start(s => s.serve(root, { mode: 'scan' })).bootstrap()
      const handlers = app!.container.get(RouteRegistry).servers[0]!.routes.map(entry => String(entry.name))

      expect(handlers).toEqual(expect.arrayContaining(['app_js', 'index', 'index_html', 'docs', 'docs_all']))
      expect(handlers.filter(name => /^a_b_txt_[0-9a-f]{8}$/.test(name))).toHaveLength(2)
    })

    // Documenting a route adds no answer of its own: what the answer is does not depend on `openapi`.
    it.each([false, true])("answers a global error handler's JSON 404 as it is, with openapi %s", async openapi => {
      const root = await tree('handled', ['docs/index.html'], false)
      app = createWebApplication({ adapter: node() })
        .errorHandling(e => e.globalHandlers(JSONNotFound))
        .use(staticFiles(s => s.serve(root, { mode: 'scan', openapi }))) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >
      await app.bootstrap()

      expect(await answer('/docs/nope')).toEqual({
        status: 404,
        type: 'application/vnd.error+json; charset=utf-8',
        body: '{"missing":true}',
      })
    })

    it.each([false, true])("lets a hook answer JSON on a file's URL, with openapi %s", async openapi => {
      const root = await tree('hooked', ['app.js'], false)
      const hooking = plugin(server => {
        server.onRequest(ctx => {
          if (ctx.req.path === '/app.js') {
            ctx.body({ hooked: true })
          }
        })
      })
      await start(s => s.serve(root, { mode: 'scan', openapi }), [hooking]).bootstrap()

      const res = await answer('/app.js')

      expect([res.status, res.body]).toEqual([200, '{"hooked":true}'])
    })

    it('serves a file with an extra header named like an Object member, documented or not', async () => {
      const root = await tree('header-constructor', ['app.js'], false)
      await start(s => s.serve(root, { mode: 'scan', headers: () => ({ constructor: 'x' }) })).bootstrap()

      const res = await app!.request('/app.js')

      expect([res.status, res.headers.get('constructor')]).toEqual([200, 'x'])
    })

    it('starts a live mount whose index and listing are both JSON', async () => {
      const root = await tree('json-live', ['index.json'], false)
      await start(s => s.serve(root, { mode: 'live', index: 'index.json', listing: true })).bootstrap()

      expect((await app!.request('/')).status).toBe(200)
    })
  })

  describe('on a router', () => {
    function routed(router: Router<any, any, any, any, any>): WebApplication<never, never, unknown, NodeAdapter> {
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) }).mount(
        router,
      ) as WebApplication<never, never, unknown, NodeAdapter>
      return app
    }

    // A plugin serves where it is registered: under a router, the router's path leads every file URL.
    it("serves files under the router's path", async () => {
      await routed(new Router('/r').use(staticFiles(s => s.serve(fixtures)))).bootstrap()

      const res = await app!.request('/r/hello.txt')
      expect([res.status, (await res.text()).trim()]).toEqual([200, 'hello static world'])
      expect((await app!.request('/hello.txt')).status).toBe(404)
    })

    // An index answers at its directory's path, and the path without the slash is sent there, so the page's relative
    // links resolve. A mount with no prefix of its own starts at the router's path, which answers the same way.
    it.each([
      ['/app', '/r/app'],
      [undefined, '/r'],
    ])(
      "answers a mount's index at its prefix %j under the router, and redirects there without the slash",
      async (prefix, at) => {
        await routed(new Router('/r').use(staticFiles(s => s.serve(spa, { prefix })))).bootstrap()
        const index = await readFile(join(spa, 'index.html'), 'utf8')

        const bare = await app!.request(at)
        const slashed = await app!.request(`${at}/`)
        expect([bare.status, bare.headers.get('location'), slashed.status, await slashed.text()]).toEqual([
          301,
          `${at}/`,
          200,
          index,
        ])
      },
    )

    // The router's path is the mount's prefix as a request reads it: the wildcard alone would miss it there too.
    it("answers a fallback at the router's path when no index does", async () => {
      await routed(
        new Router('/r').use(staticFiles(s => s.serve(spa, { unrouted: ['index.html'], fallback: 'index.html' }))),
      ).bootstrap()
      const index = await readFile(join(spa, 'index.html'), 'utf8')

      const bare = await app!.request('/r', { headers: NAVIGATE })
      const slashed = await app!.request('/r/', { headers: NAVIGATE })

      expect([bare.status, await bare.text()]).toEqual([200, index])
      expect([slashed.status, await slashed.text()]).toEqual([200, index])
    })

    // What the router's path holds is the router's: a "/" inside its parentheses is no segment of the file's URL.
    it('finds a file under a directory under a router path holding a "/" in parentheses', async () => {
      const root = await tree('scoped-parenthesis', ['assets/App.js'])
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) }).mount(
        new Router('/release(v1/files)').use(staticFiles(s => s.serve(root))),
      ) as WebApplication<never, never, unknown, NodeAdapter>
      await app.bootstrap()

      const res = await app.request('/release(v1/files)/assets/App.js')
      expect([res.status, await res.text()]).toEqual([200, 'assets/App.js'])
    })
  })

  it("serves files under a matcher of the application's own", async () => {
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ matcher: strategies => findMyWayMatcher(strategies) }))
      .use(staticFiles(s => s.serve(spa))) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    expect([(await app.request('/favicon.svg')).status, (await app.request('/assets/app-eZr2sdaR.js')).status]).toEqual(
      [200, 200],
    )
  })
})

// Node's client writes `path` as the request target verbatim, so a full URL goes out in absolute form, naming `named`.
function absoluteFormGet(
  origin: string,
  path: string,
  named = origin,
): Promise<{ status: number; body: string; location?: string }> {
  const { hostname, port } = new URL(origin)

  return new Promise((resolve, reject) => {
    httpRequest({ host: hostname, port, path: `${named}${path}` }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode!, body, location: res.headers.location }))
    })
      .on('error', reject)
      .end()
  })
}
