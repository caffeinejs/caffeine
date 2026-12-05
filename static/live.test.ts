import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { CaffeineIoC } from '@caffeinejs/di'
import {
  Catch,
  createWebApplication,
  ErrConfiguration,
  ErrHTTPForbidden,
  Router,
  type ErrorHandler,
  type IContext,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fails } from './_tests/modes.js'
import type { MountOptions } from './config.js'
import { ErrStaticFileUnreadable } from './errors.js'
import { isoSecond } from './scan/scan.js'
import { staticFiles, type StaticConfigurer } from './static.js'

/** Whether the temporary directory's file system reads `P` as `p`: a case alias then reaches the file. */
const caseInsensitive = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'caffeine-static-case-'))

  try {
    writeFileSync(join(probe, 'p'), '')

    return existsSync(join(probe, 'P'))
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

describe('a live mount', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let origin: string
  let dir: string
  let root: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-static-live-'))
    root = join(dir, 'root')
    await mkdir(root)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await app?.close()
    app = undefined
    await rm(dir, { recursive: true, force: true })
  })

  /** Writes each of `paths` under `base`, its own path as content. */
  async function write(paths: readonly string[], base = root): Promise<void> {
    for (const path of paths) {
      await mkdir(dirname(join(base, path)), { recursive: true })
      await writeFile(join(base, path), path)
    }
  }

  /** An application that routes nothing but the mount, not yet started. */
  function build(configure: StaticConfigurer): WebApplication<never, never, unknown, NodeAdapter> {
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(staticFiles(configure)) as WebApplication<never, never, unknown, NodeAdapter>

    return app
  }

  /** Serves `options` over `root` as a live mount and listens. */
  async function live(options: MountOptions = {}): Promise<void> {
    origin = (await build(s => s.serve(root, { mode: 'live', ...options })).run()).address.origin
  }

  async function refusal(configure: StaticConfigurer): Promise<Error> {
    const err = await build(configure)
      .bootstrap()
      .catch((err: unknown) => err)

    expect(err).toBeInstanceOf(Error)

    return err as Error
  }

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

  describe('serving what is on disk now', () => {
    it('serves a file written after start-up', async () => {
      await live()
      await write(['new.txt'])

      const res = await get('/new.txt')
      const { mtimeMs } = await stat(join(root, 'new.txt'))

      expect(res.status).toBe(200)
      expect(res.body).toBe('new.txt')
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
      expect(res.headers.etag).toBe(`W/"${(7).toString(16)}-${Math.floor(mtimeMs).toString(16)}"`)
      expect(res.headers['last-modified']).toBe(new Date(isoSecond(mtimeMs)).toUTCString())
    })

    it('serves a file asked for with a trailing slash as without', async () => {
      await write(['new.txt'])
      await live()

      const res = await get('/new.txt/')

      expect([res.status, res.body]).toEqual([200, 'new.txt'])
    })

    it('serves a file without a known type as application/octet-stream, with nosniff', async () => {
      await write(['data.unknownext'])
      await live()

      const res = await get('/data.unknownext')

      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toBe('application/octet-stream')
      expect(res.headers['x-content-type-options']).toBe('nosniff')
    })

    it('answers 404 for a file deleted after start-up', async () => {
      await write(['new.txt'])
      await live()
      expect((await get('/new.txt')).status).toBe(200)

      await rm(join(root, 'new.txt'))

      expect((await get('/new.txt')).status).toBe(404)
    })

    it('answers 304 to If-None-Match with the weak ETag', async () => {
      await write(['new.txt'])
      await live()
      const etag = (await get('/new.txt')).headers.etag!

      const res = await get('/new.txt', { 'if-none-match': etag })

      expect(res.status).toBe(304)
      expect(res.body).toBe('')
    })

    it('answers a range with 206 and its Content-Range', async () => {
      await write(['new.txt'])
      await live()

      const res = await get('/new.txt', { range: 'bytes=0-2' })

      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe('bytes 0-2/7')
      expect(res.body).toBe('new')
    })

    it('applies headers(file) per request, with the type the file is served as', async () => {
      await write(['new.txt'])
      let n = 0
      await live({ headers: file => ({ 'x-type': file.type, 'x-call': String(++n) }) })

      const first = await get('/new.txt')
      const second = await get('/new.txt')

      expect(first.headers['x-type']).toBe('text/plain; charset=utf-8')
      expect([first.headers['x-call'], second.headers['x-call']]).toEqual(['1', '2'])
    })

    // A file system's root is a directory like any other: what lies under it is inside it.
    it('serves a file when the root is the file system root', async () => {
      await write(['new.txt'])
      const file = await realpath(join(root, 'new.txt'))
      origin = (await build(s => s.serve('/', { mode: 'live', dotfiles: 'allow' })).run()).address.origin

      const res = await get(encodeURI(file))

      expect([res.status, res.body]).toEqual([200, 'new.txt'])
    })

    // An index is a file name: one that climbs out of its directory must not reach out of the root.
    it('never serves an index outside the root', async () => {
      await writeFile(join(dir, 'out.txt'), 'out.txt')
      await live({ index: '../out.txt', dotfiles: 'allow' })

      expect((await get('/')).status).toBe(404)
    })

    // Under a router, the redirect keeps the router's path, percent-encoded as a request spells it.
    it("redirects a directory under a router to the URL under the router's path", async () => {
      await write(['docs/index.html'])
      app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
        .mount(new Router('/café menu').use(staticFiles(s => s.serve(root, { mode: 'live' })))) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >
      origin = (await app.run()).address.origin

      const res = await get('/caf%C3%A9%20menu/docs')

      expect(res.status).toBe(301)
      expect(res.headers.location).toBe('/caf%C3%A9%20menu/docs/')
    })

    it('is allowed in production', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      await write(['new.txt'])

      await live()

      expect((await get('/new.txt')).status).toBe(200)
    })

    it('is served beside a site at the root', async () => {
      const site = join(dir, 'site')
      await write(['hello.txt'], site)
      await write(['new.txt'])
      origin = (
        await build(s => s.serve(site, { mode: 'scan' }).serve(root, { mode: 'live', prefix: '/uploads' })).run()
      ).address.origin

      expect([(await get('/hello.txt')).status, (await get('/uploads/new.txt')).status]).toEqual([200, 200])
    })
  })

  describe('a request that names nothing', () => {
    // `a/b.txt` exists, and `out.txt` lies beside the root: none of these may reach either by another spelling.
    it.each([
      '/..%2fout.txt',
      '/%2e%2e/out.txt',
      '/a/../a/b.txt',
      '/a%2Fb.txt',
      '/a%5Cb.txt',
      '/a/./b.txt',
      '/a//b.txt',
    ])('answers 404 for %s and never names the root', async path => {
      await write(['a/b.txt'])
      await writeFile(join(dir, 'out.txt'), 'out.txt')
      await live()

      const res = await get(path)

      expect(res.status).toBe(404)
      expect(res.body).not.toContain(root)
      expect(res.body).not.toContain(await realpath(root))
    })

    it('answers 400 for a malformed escape, before the route', async () => {
      await live()

      expect((await get('/%E0%A4%A.txt')).status).toBe(400)
    })

    it("answers 404 for a file asked for with a trailing slash when trailingSlash.file is 'not-found'", async () => {
      await write(['new.txt'])
      await live({ trailingSlash: { file: 'not-found' } })

      expect((await get('/new.txt/')).status).toBe(404)

      const bare = await get('/new.txt')
      expect([bare.status, bare.body]).toEqual([200, 'new.txt'])
    })

    it('answers 404 for a directory holding an index when index is false', async () => {
      await write(['docs/index.html'])
      await live({ index: false })

      expect((await get('/docs/')).status).toBe(404)
    })

    it('answers 404 for a directory without an index', async () => {
      await mkdir(join(root, 'empty'))
      await live()

      expect((await get('/empty/')).status).toBe(404)
    })
  })

  describe('the disk', () => {
    it('answers 404 for a symlink under the root, to a file inside, to a file outside and to a directory', async () => {
      await write(['a/b.txt'])
      await writeFile(join(dir, 'out.txt'), 'out.txt')
      await symlink('a/b.txt', join(root, 'link.txt'))
      await symlink('../out.txt', join(root, 'out-link.txt'))
      await symlink('a', join(root, 'linked'))
      await live()

      expect((await get('/a/b.txt')).status).toBe(200)
      expect([
        (await get('/link.txt')).status,
        (await get('/out-link.txt')).status,
        (await get('/linked/b.txt')).status,
      ]).toEqual([404, 404, 404])
    })

    it('answers 404 for a FIFO under the root', async () => {
      execFileSync('mkfifo', [join(root, 'p')])
      await live()

      expect((await get('/p')).status).toBe(404)
    })

    it.skipIf(!caseInsensitive)('answers 404 for a case alias', async () => {
      await write(['secret.txt'])
      await live()

      expect((await get('/secret.txt')).status).toBe(200)
      expect((await get('/SECRET.txt')).status).toBe(404)
    })

    it('answers 404 for a directory it can search but not read, with listing on', async context => {
      await write(['unlisted/a.txt'])
      const unlisted = join(root, 'unlisted')
      await chmod(unlisted, 0o300)

      try {
        context.skip(!fails(() => readdirSync(unlisted)), 'this user reads a directory whatever its mode')
        await live({ listing: true })

        expect((await get('/unlisted/')).status).toBe(404)
      } finally {
        await chmod(unlisted, 0o755)
      }
    })
  })

  describe('a path the disk refuses', () => {
    const LOCKED = [
      { name: 'a file under a directory it cannot search', url: '/locked/a.txt' },
      { name: 'a directory it cannot search, which may hold an index', url: '/locked/' },
    ] as const

    it.for(LOCKED)('answers 403 for $name and hands the cause to the error handler', async ({ url }, context) => {
      await write(['locked/a.txt'])
      const locked = join(root, 'locked')
      await chmod(locked, 0o000)

      try {
        context.skip(
          !fails(() => accessSync(locked, constants.X_OK)),
          'this user searches a directory whatever its mode',
        )
        let caught: unknown

        @Catch(ErrHTTPForbidden)
        class Refused implements ErrorHandler<ErrHTTPForbidden> {
          handle(_ctx: IContext, err: ErrHTTPForbidden): never {
            caught = err
            throw err
          }
        }

        app = createWebApplication({ adapter: node() })
          .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
          .errorHandling(e => e.globalHandlers(Refused))
          .use(staticFiles(s => s.serve(root, { mode: 'live', listing: true }))) as WebApplication<
          never,
          never,
          unknown,
          NodeAdapter
        >
        origin = (await app.run()).address.origin

        const res = await get(url)

        expect(res.status).toBe(403)
        expect(caught).toBeInstanceOf(ErrHTTPForbidden)
        expect(((caught as Error).cause as NodeJS.ErrnoException).code).toBe('EACCES')
        expect(res.body).not.toContain(root)
        expect(res.body).not.toContain(await realpath(root))
      } finally {
        await chmod(locked, 0o755)
      }
    })

    it('answers 403 for a name too long to look up', async () => {
      await live()

      expect((await get(`/${'n'.repeat(256)}`)).status).toBe(403)
    })

    it.each([
      ['ENOTDIR', '/a.txt/b'],
      ['ELOOP', '/loop'],
    ])('answers 404 for a path the disk names nothing at, %s', async (_code, url) => {
      await write(['a.txt'])
      await symlink('loop', join(root, 'loop'))
      await live()

      expect((await get(url)).status).toBe(404)
    })

    // A symlink names nothing, wherever it points: a target the server cannot search must not turn it into a 403,
    // which would tell a client about a directory that can lie outside the root.
    it.for([
      { name: 'a symlink to a file', link: 'link.txt', target: 'locked/x.txt', url: '/link.txt' },
      { name: 'a file under a symlinked directory', link: 'linked', target: 'locked', url: '/linked/x.txt' },
    ])('answers 404 for $name whose target it cannot search', async ({ link, target, url }, context) => {
      const outside = join(dir, 'outside')
      await write(['locked/x.txt'], outside)
      await symlink(join(outside, target), join(root, link))
      const locked = join(outside, 'locked')
      await chmod(locked, 0o000)

      try {
        context.skip(
          !fails(() => accessSync(locked, constants.X_OK)),
          'this user searches a directory whatever its mode',
        )
        await live()

        expect((await get(url)).status).toBe(404)
      } finally {
        await chmod(locked, 0o755)
      }
    })

    it('hands a file it cannot open to the error handler as ErrStaticFileUnreadable', async context => {
      await write(['a.txt'])
      const file = join(root, 'a.txt')
      await chmod(file, 0o000)

      try {
        context.skip(!fails(() => accessSync(file, constants.R_OK)), 'this user reads a file whatever its mode')
        let caught: unknown

        @Catch(ErrStaticFileUnreadable)
        class Unreadable implements ErrorHandler<ErrStaticFileUnreadable> {
          handle(_ctx: IContext, err: ErrStaticFileUnreadable): never {
            caught = err
            throw err
          }
        }

        app = createWebApplication({ adapter: node() })
          .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
          .errorHandling(e => e.globalHandlers(Unreadable))
          .use(staticFiles(s => s.serve(root, { mode: 'live' }))) as WebApplication<never, never, unknown, NodeAdapter>
        origin = (await app.run()).address.origin

        const res = await get('/a.txt')

        expect(res.status).toBe(500)
        expect(caught).toBeInstanceOf(ErrStaticFileUnreadable)
        expect((caught as Error).message.split('\n')[0]).toBe(
          `Cannot serve "${join(await realpath(root), 'a.txt')}": opening it failed with EACCES`,
        )
        expect((caught as ErrStaticFileUnreadable).code).toBe('ERR_STATIC_FILE_UNREADABLE')
        expect(((caught as Error).cause as NodeJS.ErrnoException).code).toBe('EACCES')
      } finally {
        await chmod(file, 0o644)
      }
    })

    it('answers 500 without naming the path when no handler catches it', async context => {
      await write(['a.txt'])
      const file = join(root, 'a.txt')
      await chmod(file, 0o000)

      try {
        context.skip(!fails(() => accessSync(file, constants.R_OK)), 'this user reads a file whatever its mode')
        await live()

        const res = await get('/a.txt')

        expect(res.status).toBe(500)
        expect((JSON.parse(res.body) as { code: string }).code).toBe('ERR_INTERNAL')
        expect(res.body).not.toContain(root)
        expect(res.body).not.toContain(await realpath(root))
      } finally {
        await chmod(file, 0o644)
      }
    })
  })

  describe('the mount rules', () => {
    it('hides a dotfile by default, but serves .well-known', async () => {
      await write(['.env.txt', '.well-known/a.txt'])
      await live()

      expect([(await get('/.env.txt')).status, (await get('/.well-known/a.txt')).status]).toEqual([404, 200])
    })

    it("answers a dotfile with 403 under dotfiles 'deny'", async () => {
      await write(['.env.txt'])
      await live({ dotfiles: 'deny' })

      const res = await get('/.env.txt')

      expect(res.status).toBe(403)
      expect((JSON.parse(res.body) as { code: string }).code).toBe('ERR_HTTP_FORBIDDEN')
    })

    it("serves a dotfile under dotfiles 'allow'", async () => {
      await write(['.env.txt'])
      await live({ dotfiles: 'allow' })

      expect((await get('/.env.txt')).status).toBe(200)
    })

    it('keeps a file and a directory that exclude names off the route', async () => {
      await write(['private/a.txt', 'private/sub/b.txt', 'public.txt'])
      await live({ exclude: ['private'] })

      expect([
        (await get('/private/a.txt')).status,
        (await get('/private/sub/b.txt')).status,
        (await get('/private/')).status,
        (await get('/public.txt')).status,
      ]).toEqual([404, 404, 404, 200])
    })

    it('does not serve an index that exclude refuses through its directory', async () => {
      await write(['docs/index.html'])
      await live({ exclude: ['docs/index.html'] })

      expect((await get('/docs/')).status).toBe(404)
    })
  })

  describe('a directory with an index', () => {
    it('redirects without its slash and serves the index with it', async () => {
      await write(['docs/index.html'])
      await live()

      const bare = await get('/docs')
      const slashed = await get('/docs/')

      expect([bare.status, bare.headers.location]).toEqual([301, '/docs/'])
      expect([slashed.status, slashed.body]).toEqual([200, 'docs/index.html'])
    })

    it("serves an index in place without its slash when trailingSlash.directory is 'serve'", async () => {
      await write(['docs/index.html'])
      await live({ trailingSlash: { directory: 'serve' } })

      const res = await get('/docs')

      expect([res.status, res.headers.location, res.body]).toEqual([200, undefined, 'docs/index.html'])
    })

    it('redirects the prefix without its slash to it', async () => {
      await write(['index.html'])
      await live({ prefix: '/files' })

      const bare = await get('/files')
      const slashed = await get('/files/')

      expect([bare.status, bare.headers.location]).toEqual([301, '/files/'])
      expect([slashed.status, slashed.body]).toEqual([200, 'index.html'])
    })

    it('redirects under the prefix', async () => {
      await write(['docs/index.html'])
      await live({ prefix: '/files' })

      const res = await get('/files/docs')

      expect([res.status, res.headers.location]).toEqual([301, '/files/docs/'])
    })

    // A path read as a host would send the client to another site.
    it('never redirects to another host', async () => {
      await write(['docs/index.html'])
      await live()

      for (const path of ['//evil.com/docs', '/docs']) {
        expect((await get(path)).headers.location?.startsWith('//') ?? false).toBe(false)
      }
    })
  })

  describe('start-up', () => {
    it('refuses fallback', async () => {
      await write(['index.html'])

      const err = await refusal(s => s.serve(root, { mode: 'live', fallback: 'index.html' }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('fallback is not supported in live mode')
    })

    it('refuses unrouted', async () => {
      await write(['a.txt'])

      const err = await refusal(s => s.serve(root, { mode: 'live', unrouted: ['a.txt'] }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('unrouted is not supported in live mode')
    })

    it('refuses a root that does not exist', async () => {
      const err = await refusal(s => s.serve(join(dir, 'missing'), { mode: 'live' }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('does not exist or is not a directory')
    })

    // Either order: the other mount's directory route and the live wildcard share one URL.
    it.each([
      [
        'after',
        (site: string, live: string): StaticConfigurer =>
          s =>
            s.serve(site, { mode: 'scan' }).serve(live, { mode: 'live', prefix: '/up' }),
      ],
      [
        'before',
        (site: string, live: string): StaticConfigurer =>
          s =>
            s.serve(live, { mode: 'live', prefix: '/up' }).serve(site, { mode: 'scan' }),
      ],
    ])('refuses a prefix under which another mount has a file, declared %s it', async (_, configure) => {
      const site = join(dir, 'site')
      await write(['up/a.txt'], site)

      const err = await refusal(configure(site, root))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('in live mode')
      expect(err.message).toContain('/up/')
    })

    it('refuses a scan mount at its prefix with an index and a fallback, declared after it', async () => {
      const site = join(dir, 'site')
      await write(['index.html'], site)

      const err = await refusal(s =>
        s.serve(root, { mode: 'live' }).serve(site, { mode: 'scan', fallback: 'index.html' }),
      )

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('in live mode')
    })

    it('refuses a scan mount at the prefix of a live mount, with an index, declared before it', async () => {
      const site = join(dir, 'site')
      await write(['index.html'], site)

      const err = await refusal(s =>
        s.serve(site, { mode: 'scan', prefix: '/up' }).serve(root, { mode: 'live', prefix: '/up' }),
      )

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('in live mode')
    })

    it('refuses two live mounts, one at the root and one under a prefix', async () => {
      const other = join(dir, 'other')
      await mkdir(other)

      const err = await refusal(s => s.serve(root, { mode: 'live' }).serve(other, { mode: 'live', prefix: '/up' }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('in live mode')
    })

    it('refuses a prefix under another mount fallback', async () => {
      const site = join(dir, 'site')
      await write(['index.html'], site)

      const err = await refusal(s =>
        s.serve(site, { mode: 'scan', fallback: 'index.html' }).serve(root, { mode: 'live', prefix: '/up/' }),
      )

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('in live mode')
    })
  })
})
