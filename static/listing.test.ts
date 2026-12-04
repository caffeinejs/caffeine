import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { CaffeineIoC } from '@caffeinejs/di'
import { createWebApplication, ErrConfiguration, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildStatic } from './build/build.js'
import type { MountOptions } from './config.js'
import { type DirectoryListing, type ListingRenderer } from './listing.js'
import { readManifest } from './manifest/read.js'
import { staticFiles, type StaticConfigurer } from './static.js'

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

describe('a directory listing', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let origin: string
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-static-listing-'))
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
  async function tree(name: string, paths: readonly string[], built = true): Promise<string> {
    const root = join(dir, name)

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

  /** Serves `options` over `root` and listens. */
  async function serve(root: string, options: MountOptions): Promise<void> {
    origin = (await build(s => s.serve(root, options)).run()).address.origin
  }

  async function refusal(configure: StaticConfigurer): Promise<Error> {
    const err = await build(configure)
      .bootstrap()
      .catch((err: unknown) => err)

    expect(err).toBeInstanceOf(Error)

    return err as Error
  }

  /** A request with `path` sent as written: nothing normalizes it on the way out. */
  function get(path: string): Promise<Reply> {
    const { hostname, port } = new URL(origin)

    return new Promise((resolve, reject) => {
      httpRequest({ host: hostname, port, path, method: 'GET' }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
      })
        .on('error', reject)
        .end()
    })
  }

  const listingOf = async (path: string) => JSON.parse((await get(path)).body) as DirectoryListing

  describe('on a manifest mount', () => {
    it('answers a directory without an index with a JSON listing', async () => {
      const root = await tree('site', ['docs/a.txt', 'docs/sub/b.txt'])
      const { files } = await readManifest(root)
      await serve(root, { listing: true })

      const res = await get('/docs/')

      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toBe('application/json; charset=utf-8')
      expect(JSON.parse(res.body)).toEqual({
        path: 'docs/',
        directories: ['sub'],
        files: [
          {
            name: 'a.txt',
            size: 10,
            type: 'text/plain; charset=utf-8',
            lastModified: files['docs/a.txt']!.lastModified,
          },
        ],
        truncated: false,
      })
    })

    it("lists the mount's root at its prefix", async () => {
      const root = await tree('site', ['docs/a.txt', 'hello.txt'])
      const { files } = await readManifest(root)
      await serve(root, { listing: true, prefix: '/files' })

      expect(await listingOf('/files/')).toEqual({
        path: '',
        directories: ['docs'],
        files: [
          {
            name: 'hello.txt',
            size: 9,
            type: 'text/plain; charset=utf-8',
            lastModified: files['hello.txt']!.lastModified,
          },
        ],
        truncated: false,
      })
    })

    it('lists a deeper directory through its top-level route', async () => {
      const root = await tree('site', ['docs/a.txt', 'docs/sub/b.txt'])
      await serve(root, { listing: true })

      const listing = await listingOf('/docs/sub/')

      expect(listing.path).toBe('docs/sub/')
      expect(listing.directories).toEqual([])
      expect(listing.files.map(file => file.name)).toEqual(['b.txt'])
    })

    it('redirects a directory URL without its slash to it', async () => {
      const root = await tree('site', ['docs/a.txt', 'docs/sub/b.txt'])
      await serve(root, { listing: true })

      const top = await get('/docs')
      const deep = await get('/docs/sub')

      expect([top.status, top.headers.location]).toEqual([301, '/docs/'])
      expect([deep.status, deep.headers.location]).toEqual([301, '/docs/sub/'])
    })

    it("serves a listing in place without its slash when trailingSlash.directory is 'serve'", async () => {
      const root = await tree('site', ['docs/a.txt', 'docs/sub/b.txt'])
      await serve(root, { prefix: '/files', listing: true, trailingSlash: { directory: 'serve' } })

      for (const [url, path] of [
        ['/files', ''],
        ['/files/docs', 'docs/'],
        ['/files/docs/sub', 'docs/sub/'],
      ]) {
        const res = await get(url!)

        expect([url, res.status, res.headers.location]).toEqual([url, 200, undefined])
        expect([url, (JSON.parse(res.body) as DirectoryListing).path]).toEqual([url, path])
      }
    })

    it('serves the index of a directory that has one, not a listing', async () => {
      const root = await tree('site', ['docs/index.html', 'docs/a.txt'])
      await serve(root, { listing: true })

      const res = await get('/docs/')

      expect([res.status, res.body]).toEqual([200, 'docs/index.html'])
    })

    it('leaves out what the mount does not serve', async () => {
      const root = await tree('site', ['.env.txt', 'hello.txt', 'secret/x.txt', 'skip/y.txt'], false)
      await buildStatic({ root, dotfiles: 'allow' })
      await serve(root, { listing: true, exclude: ['secret/**'], unrouted: ['skip/**'] })

      const listing = await listingOf('/')

      // `secret` is excluded and `skip` holds only unrouted files.
      expect(listing.directories).toEqual([])
      expect(listing.files.map(file => file.name)).toEqual(['hello.txt'])
    })

    it('writes the body and the content type of a custom renderer', async () => {
      const root = await tree('site', ['docs/a.txt'])
      const renderer: ListingRenderer = {
        type: 'text/markdown; charset=utf-8',
        render: listing => listing.files.map(file => `- ${file.name}`).join('\n'),
      }
      await serve(root, { listing: renderer })

      const res = await get('/docs/')

      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8')
      expect(res.body).toBe('- a.txt')
    })

    // The mount's root is a directory even when the mount serves nothing in it.
    it('lists an empty root when every file is excluded', async () => {
      const root = await tree('site', ['secret/x.txt'])
      await serve(root, { listing: true, exclude: ['secret'] })

      const res = await get('/')

      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toEqual({ path: '', directories: [], files: [], truncated: false })
    })

    it('answers a directory with 404 when listing is off', async () => {
      const root = await tree('site', ['docs/a.txt'])
      await serve(root, {})

      expect((await get('/docs/')).status).toBe(404)
    })
  })

  describe('on a live mount', () => {
    it('leaves out what the mount does not serve', async () => {
      const root = join(dir, 'root')
      await write(['.env.txt', 'hello.txt', 'secret/x.txt', '.static-variants/v.txt'], root)
      await symlink('hello.txt', join(root, 'l.txt'))
      await serve(root, { mode: 'live', listing: true, exclude: ['secret'] })

      const listing = await listingOf('/')

      expect(listing.directories).toEqual([])
      expect(listing.files.map(file => file.name)).toEqual(['hello.txt'])
    })

    it("answers 403 for a dot directory's listing under dotfiles 'deny', never its names", async () => {
      const root = join(dir, 'root')
      await write(['.git/config.txt'], root)
      await serve(root, { mode: 'live', listing: true, dotfiles: 'deny' })

      const res = await get('/.git/')

      expect(res.status).toBe(403)
      expect(res.body).not.toContain('config')
    })

    it.each(['/..%2f/', '/%2e%2e/'])('answers 404 for %s, which leaves the root', async path => {
      const root = join(dir, 'root')
      await write(['a.txt'], root)
      await write(['out.txt'], dir)
      await serve(root, { mode: 'live', listing: true })

      const res = await get(path)

      expect(res.status).toBe(404)
      expect(res.body).not.toContain('out.txt')
    })

    it('lists a subdirectory and a file without a known type', async () => {
      const root = join(dir, 'root')
      await write(['sub/a.txt', 'data.unknownext'], root)
      await serve(root, { mode: 'live', listing: true })

      const listing = await listingOf('/')

      expect(listing.directories).toEqual(['sub'])
      expect(listing.files.find(file => file.name === 'data.unknownext')?.type).toBe('application/octet-stream')
    })

    it('redirects a directory without its slash to it, private', async () => {
      const root = join(dir, 'root')
      await write(['docs/a.txt'], root)
      await serve(root, { mode: 'live', listing: true })

      const res = await get('/docs')

      expect([res.status, res.headers.location]).toEqual([301, '/docs/'])
      expect(res.headers['cache-control']).toBe('private, no-cache')
    })

    it("serves a listing in place without its slash when trailingSlash.directory is 'serve'", async () => {
      const root = join(dir, 'root')
      await write(['docs/a.txt'], root)
      await serve(root, { mode: 'live', listing: true, trailingSlash: { directory: 'serve' } })

      const res = await get('/docs')
      const listing = JSON.parse(res.body) as DirectoryListing

      expect([res.status, res.headers.location]).toEqual([200, undefined])
      expect(listing.path).toBe('docs/')
      expect(listing.files.map(file => file.name)).toEqual(['a.txt'])
    })

    it('shows a file written after start-up', async () => {
      const root = join(dir, 'root')
      await mkdir(root)
      await serve(root, { mode: 'live', listing: true })
      expect((await listingOf('/')).files).toEqual([])

      await write(['new.txt'], root)

      expect((await listingOf('/')).files.map(file => file.name)).toEqual(['new.txt'])
    })

    it('stops at 1000 entries', async () => {
      const root = join(dir, 'root')
      await write(
        Array.from({ length: 1001 }, (_, i) => `f${String(i).padStart(4, '0')}.txt`),
        root,
      )
      await serve(root, { mode: 'live', listing: true })

      const listing = await listingOf('/')

      expect(listing.files).toHaveLength(1000)
      expect(listing.truncated).toBe(true)
    })

    // The read budget bounds the work, not what is shown: once spent, the listing says it may have missed entries.
    it('is truncated once 10000 entries are read, though it holds every entry it shows', async () => {
      const root = join(dir, 'root')
      await write(['hello.txt', ...Array.from({ length: 9999 }, (_, i) => `.h${String(i).padStart(4, '0')}.txt`)], root)
      await serve(root, { mode: 'live', listing: true })

      const listing = await listingOf('/')

      expect(listing.files.map(file => file.name)).toEqual(['hello.txt'])
      expect(listing.truncated).toBe(true)
    })

    it('gives a renderer names as they are on disk', async () => {
      const root = join(dir, 'root')
      await write(['<b>.txt'], root)
      let seen: DirectoryListing | undefined
      await serve(root, {
        mode: 'live',
        listing: {
          type: 'text/plain; charset=utf-8',
          render: listing => {
            seen = listing

            return 'listed'
          },
        },
      })

      const res = await get('/')

      expect([res.status, res.body]).toEqual([200, 'listed'])
      expect(seen?.files[0]?.name).toBe('<b>.txt')
    })
  })

  describe('start-up', () => {
    it('refuses listing beside fallback', async () => {
      const root = await tree('site', ['index.html'])

      const err = await refusal(s => s.serve(root, { listing: true, fallback: 'index.html' }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('listing and fallback')
    })

    it('refuses a renderer whose type is not a valid Content-Type', async () => {
      const root = await tree('site', ['docs/a.txt'])

      const err = await refusal(s => s.serve(root, { listing: { type: 'a\nb', render: () => '' } }))

      expect(err).toBeInstanceOf(ErrConfiguration)
      expect(err.message).toContain('not a valid Content-Type')
    })
  })

  describe('Cache-Control', () => {
    it.each([
      ['private, no-cache', {}],
      ['public, no-cache', { anonymous: true }],
    ])('is %s', async (expected, options: MountOptions) => {
      const root = await tree('site', ['docs/a.txt'])
      await serve(root, { listing: true, ...options })

      expect((await get('/docs/')).headers['cache-control']).toBe(expected)
    })
  })
})
