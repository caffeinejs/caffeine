import { execFileSync } from 'node:child_process'
import { accessSync, constants, unlinkSync } from 'node:fs'
import { chmod, cp, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

import {
  Catch,
  ErrHTTPNotFound,
  ErrHTTPPreconditionFailed,
  Router,
  createWebApplication,
  type ErrorHandler,
  type IContext,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest'

import { fails } from './_tests/modes.js'
import { descriptorsOn, holdThreadpool, within } from './_tests/threadpool.js'
import { buildStatic } from './build/build.js'
import { ErrStaticFileUnreadable } from './errors.js'
import { ErrStaticManifest, type StaticManifest } from './manifest/manifest.js'
import { readManifest } from './manifest/read.js'
import { sendFile } from './send.js'
import { prepareFile, rootOnDisk, serveFile, type FilePolicy, type PreparedFile, type ServeOptions } from './serve.js'
import { staticFiles } from './static.js'

const { spa } = inject('fixtures')

const POLICY: FilePolicy = {
  routeCacheControl: () => 'public, no-cache',
  sendFileCacheControl: () => 'private, no-cache',
  headers: () => undefined,
}

const ROUTE: ServeOptions = { via: 'route', conditional: true }

const request = (headers: Record<string, string> = {}, method = 'GET') => ({
  method,
  header: (name: string) => headers[name],
})

async function text(body: Readable | undefined): Promise<string> {
  const chunks: Buffer[] = []

  for await (const chunk of body!) {
    chunks.push(chunk as Buffer)
  }

  return Buffer.concat(chunks).toString()
}

describe('serveFile', () => {
  let manifest: StaticManifest
  let page: PreparedFile
  let icon: PreparedFile

  beforeAll(async () => {
    manifest = await readManifest(spa)
    const disk = rootOnDisk(spa)
    page = prepareFile(disk, 'index.html', manifest.files['index.html']!, POLICY)
    icon = prepareFile(disk, 'favicon.svg', manifest.files['favicon.svg']!, POLICY)
  })

  // Computed once at start-up: a request only picks one of these objects.
  it('computes the headers of every representation, Vary on each, a file without variants included', () => {
    const entry = manifest.files['index.html']!

    expect(page.identity.headers).toEqual({
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(entry.size),
      etag: `"${entry.hash}"`,
      'last-modified': new Date(entry.lastModified).toUTCString(),
      'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes',
      vary: 'Accept-Encoding',
    })
    expect(page.encodings).toEqual(['br', 'zstd', 'gzip'])
    expect(page.variants[0]!.headers).toEqual({
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(entry.variants.br!.size),
      etag: `"${entry.variants.br!.hash}"`,
      'last-modified': new Date(entry.lastModified).toUTCString(),
      'x-content-type-options': 'nosniff',
      'content-encoding': 'br',
      vary: 'Accept-Encoding',
    })
    // Without a variant, a plugin that compresses may still code the file, so a shared cache must key on
    // Accept-Encoding, on the 304 that refreshes its copy too.
    expect(icon.identity.headers.vary).toBe('Accept-Encoding')
    expect(icon.identity.notModified.vary).toBe('Accept-Encoding')
  })

  // Each representation is its own tag: a client holding the gzip copy that now asks for brotli needs the body.
  it('answers 304 to the tag of the representation selected, with Vary, and 200 to a sibling', async () => {
    const br = page.variants[page.encodings.indexOf('br')]!.headers.etag!
    const gzip = page.variants[page.encodings.indexOf('gzip')]!.headers.etag!

    const fresh = await serveFile(page, request({ 'accept-encoding': 'br', 'if-none-match': br }), ROUTE)
    const stale = await serveFile(page, request({ 'accept-encoding': 'br', 'if-none-match': gzip }), ROUTE)

    expect(fresh.status).toBe(304)
    expect(fresh.headers).toEqual({
      etag: br,
      'last-modified': page.identity.headers['last-modified'],
      vary: 'Accept-Encoding',
    })
    expect(fresh.cacheControl).toBe('public, no-cache')
    expect(fresh.body).toBe(undefined)
    expect(stale.status).toBe(200)
    stale.body?.destroy()
  })

  it('sends the zstd variant to a client that accepts only zstd, under its own ETag', async () => {
    const entry = manifest.files['index.html']!

    const decision = await serveFile(page, request({ 'accept-encoding': 'zstd' }), ROUTE)

    expect(decision.status).toBe(200)
    expect(decision.headers['content-encoding']).toBe('zstd')
    expect(decision.headers.etag).toBe(`"${entry.variants.zstd!.hash}"`)
    expect(decision.headers.vary).toBe('Accept-Encoding')

    const chunks: Buffer[] = []
    for await (const chunk of decision.body!) {
      chunks.push(chunk as Buffer)
    }
    expect(Buffer.concat(chunks)).toEqual(await readFile(join(spa, entry.variants.zstd!.path)))
  })

  // Ranges are offsets into the identity: a client that resumes a download asks for the bytes it already has.
  it('serves a range of the identity, even to a client that accepts brotli', async () => {
    const decision = await serveFile(page, request({ 'accept-encoding': 'br', range: 'bytes=0-14' }), ROUTE)

    expect(decision.status).toBe(206)
    expect(decision.headers['content-encoding']).toBe(undefined)
    expect(decision.headers['content-range']).toBe(`bytes 0-14/${page.identity.size}`)
    expect(decision.headers['content-length']).toBe('15')
    expect(await text(decision.body)).toBe('<!doctype html>')
  })

  it('ignores Range, and negotiates, for a client that refuses identity', async () => {
    const decision = await serveFile(
      page,
      request({ 'accept-encoding': 'identity;q=0, br', range: 'bytes=0-14' }),
      ROUTE,
    )

    expect(decision.status).toBe(200)
    expect(decision.headers['content-encoding']).toBe('br')
    decision.body?.destroy()
  })

  it('takes If-Range with the strong tag of the identity, and serves the whole file for a weak one', async () => {
    const etag = page.identity.headers.etag!

    const held = await serveFile(page, request({ range: 'bytes=0-0', 'if-range': etag }), ROUTE)
    const weak = await serveFile(page, request({ range: 'bytes=0-0', 'if-range': `W/${etag}` }), ROUTE)

    expect(held.status).toBe(206)
    expect(weak.status).toBe(200)
    held.body?.destroy()
    weak.body?.destroy()
  })

  // A client asks for one range; serving several would mean a multipart body for a rare request.
  it('serves the whole file for several ranges', async () => {
    const decision = await serveFile(page, request({ range: 'bytes=0-1, 4-5' }), ROUTE)

    expect(decision.status).toBe(200)
    expect(decision.headers['content-length']).toBe(String(page.identity.size))
    decision.body?.destroy()
  })

  // A 416 must not carry the file's type, length or year-long Cache-Control: it is not the file.
  it('answers 416 with Content-Range alone', async () => {
    const decision = await serveFile(page, request({ range: `bytes=${page.identity.size}-` }), ROUTE)

    expect(decision).toEqual({
      status: 416,
      headers: { 'content-range': `bytes */${page.identity.size}` },
      cacheControl: undefined,
      body: undefined,
    })
  })

  it('refuses a failed If-Match', async () => {
    await expect(serveFile(page, request({ 'if-match': '"other"' }), ROUTE)).rejects.toThrow(ErrHTTPPreconditionFailed)
  })

  // RFC 9110 §12.1: nothing on disk is acceptable, so the identity goes out, for a plugin that compresses to code.
  it('answers a client that accepts no representation on disk with the identity', async () => {
    const decision = await serveFile(icon, request({ 'accept-encoding': 'identity;q=0' }), ROUTE)

    expect(decision.status).toBe(200)
    expect(decision.headers).toEqual(icon.identity.headers)
    expect(decision.headers['content-encoding']).toBe(undefined)
    decision.body?.destroy()
  })

  it('applies neither preconditions nor ranges to an answer that is not in place of a 200', async () => {
    const decision = await serveFile(page, request({ range: 'bytes=0-0', 'if-match': '"other"' }), {
      via: 'sendFile',
      conditional: false,
    })

    expect(decision.status).toBe(200)
    expect(decision.cacheControl).toBe('private, no-cache')
    decision.body?.destroy()
  })

  it('answers HEAD with the headers of the GET and no body', async () => {
    const decision = await serveFile(icon, request({}, 'HEAD'), ROUTE)

    expect(decision).toEqual({
      status: 200,
      headers: icon.identity.headers,
      cacheControl: 'public, no-cache',
      body: undefined,
    })
  })

  // A live file missing at the open is gone: the client asked for what is not there. A manifest
  // file the build listed is the server's fault.
  it('answers a live file that is missing with a 404 error, and a manifest file with ErrStaticManifest', async () => {
    const missing = { ...page.identity, path: join(spa, 'missing.html') }
    const checked = { dev: 0, ino: 0, size: 0, mtimeMs: 0 }

    await expect(serveFile({ ...page, live: checked, identity: missing }, request({}), ROUTE)).rejects.toBeInstanceOf(
      ErrHTTPNotFound,
    )
    await expect(serveFile({ ...page, live: undefined, identity: missing }, request({}), ROUTE)).rejects.toBeInstanceOf(
      ErrStaticManifest,
    )
  })

  // A FIFO swapped in for a checked file must not hold the open: it is refused, not waited on.
  it('answers a live file replaced by a FIFO with a 404 error instead of waiting', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-fifo-')))

    try {
      const path = join(dir, 'a.txt')
      await writeFile(path, 'first')
      const { dev, ino, size, mtimeMs } = await stat(path)
      await unlink(path)
      execFileSync('mkfifo', [path])

      const file = { ...page, live: { dev, ino, size, mtimeMs }, identity: { ...page.identity, path, size } }

      await expect(serveFile(file, request({}), ROUTE)).rejects.toBeInstanceOf(ErrHTTPNotFound)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 5_000)

  it('answers a live file swapped for a symlink with a 404 error', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-open-')))

    try {
      const path = join(dir, 'a.txt')
      await writeFile(path, 'first')
      const { dev, ino, size, mtimeMs } = await stat(path)
      await symlink('a.txt', join(dir, 'link.txt'))

      const file = {
        ...page,
        live: { dev, ino, size, mtimeMs },
        identity: { ...page.identity, path: join(dir, 'link.txt'), size },
      }

      await expect(serveFile(file, request({}), ROUTE)).rejects.toBeInstanceOf(ErrHTTPNotFound)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The file opens, then the held threadpool keeps the check that follows waiting: deleted in between, the path no
  // longer reaches the open file, which must not go out. Each pass lets one queued file system call run.
  it.skipIf(process.platform !== 'linux')(
    'answers a live file deleted once opened, before its path is checked, with a 404 error',
    { timeout: 15_000 },
    async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-open-')))

      try {
        const path = join(dir, 'a.txt')
        await writeFile(path, 'first')
        const { dev, ino, size, mtimeMs } = await stat(path)
        const file = { ...page, live: { dev, ino, size, mtimeMs }, identity: { ...page.identity, path, size } }
        const hold = await holdThreadpool()
        const served = serveFile(file, request({}), ROUTE)
        // A failed wait must not leave an unhandled rejection behind.
        served.catch(() => undefined)

        try {
          await vi.waitFor(
            () => {
              if (descriptorsOn(path) === 0) {
                hold.passOne()
                throw new Error('Cannot see the file open yet')
              }
            },
            { timeout: 5_000 },
          )
          unlinkSync(path)
        } finally {
          await hold.release()
        }

        await expect(within(served, 'the 404')).rejects.toBeInstanceOf(ErrHTTPNotFound)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  )

  it('hands a live file swapped for a socket to the error handler as ErrStaticFileUnreadable', async () => {
    // A socket path holds about 100 bytes, which a deep temporary directory can pass: this one stays short.
    const dir = await realpath(await mkdtemp('/tmp/cs-'))
    const server = createServer()

    try {
      const path = join(dir, 'a.txt')
      await writeFile(path, 'first')
      const { dev, ino, size, mtimeMs } = await stat(path)
      await unlink(path)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, resolve)
      })

      const file = { ...page, live: { dev, ino, size, mtimeMs }, identity: { ...page.identity, path, size } }
      const err = await serveFile(file, request({}), ROUTE).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ErrStaticFileUnreadable)
      // Linux names the refusal ENXIO; macOS's EOPNOTSUPP has no libuv name, so only the call is the same everywhere.
      expect(((err as Error).cause as NodeJS.ErrnoException).syscall).toBe('open')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('hands a live file it cannot open to the error handler as ErrStaticFileUnreadable', async context => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-open-')))
    const path = join(dir, 'a.txt')

    try {
      await writeFile(path, 'first')
      const { dev, ino, size, mtimeMs } = await stat(path)
      await chmod(path, 0o000)
      context.skip(!fails(() => accessSync(path, constants.R_OK)), 'this user reads a file whatever its mode')

      const file = { ...page, live: { dev, ino, size, mtimeMs }, identity: { ...page.identity, path, size } }
      const err = await serveFile(file, request({}), ROUTE).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ErrStaticFileUnreadable)
      expect(((err as Error).cause as NodeJS.ErrnoException).code).toBe('EACCES')
    } finally {
      await chmod(path, 0o644)
      await rm(dir, { recursive: true, force: true })
    }
  })

  // A FIFO opens at once without a writer and reads as empty: streamed, it would end short of the length the headers
  // state.
  it('refuses a built file replaced by a FIFO and closes it', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-fifo-')))

    try {
      const path = join(dir, 'a.txt')
      execFileSync('mkfifo', [path])

      const file = { ...page, live: undefined, identity: { ...page.identity, path, size: 5 } }

      await expect(serveFile(file, request({}), ROUTE)).rejects.toBeInstanceOf(ErrStaticManifest)
      if (process.platform === 'linux') {
        expect(descriptorsOn(path)).toBe(0)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // A file renamed into place between the live check and the open: its bytes must not go out under the old headers.
  it('answers a live file replaced since it was checked with a 404 error', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-live-')))

    try {
      const path = join(dir, 'a.txt')
      await writeFile(path, 'first')
      const { dev, ino, size, mtimeMs } = await stat(path)
      await writeFile(join(dir, 'next.tmp'), 'second, and longer')
      await rename(join(dir, 'next.tmp'), path)

      const file = { ...page, live: { dev, ino, size, mtimeMs }, identity: { ...page.identity, path, size } }

      await expect(serveFile(file, request({}), ROUTE)).rejects.toBeInstanceOf(ErrHTTPNotFound)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('prepareFile', () => {
  let root: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-serve-')))
    await cp(spa, join(root, 'site'), { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function refusal(path: string): Promise<string> {
    const site = join(root, 'site')
    const manifest = await readManifest(site)
    let err: unknown

    try {
      prepareFile(rootOnDisk(site), path, manifest.files[path]!, POLICY)
    } catch (caught) {
      err = caught
    }

    expect(err).toBeInstanceOf(ErrStaticManifest)

    return (err as Error).message.split('\n')[0]!.replace(`Cannot serve "${site}": `, '')
  }

  // A file edited after the build would be served under the old ETag and cut at the old length.
  it('refuses a file of another size than the manifest says', async () => {
    await writeFile(join(root, 'site/favicon.svg'), 'changed')

    expect(await refusal('favicon.svg')).toMatch(/^"favicon\.svg" is 7 bytes, and the manifest says \d+$/)
  })

  it('refuses a listed file that is gone', async () => {
    await unlink(join(root, 'site/favicon.svg'))

    expect(await refusal('favicon.svg')).toBe('"favicon.svg" is listed but missing')
  })

  it('refuses a symlink in place of a listed file', async () => {
    await unlink(join(root, 'site/favicon.svg'))
    await symlink(join(spa, 'favicon.svg'), join(root, 'site/favicon.svg'))

    expect(await refusal('favicon.svg')).toBe('"favicon.svg" is not a regular file')
  })

  it('refuses a file a symlinked directory moves out of the root', async () => {
    await rm(join(root, 'site/assets'), { recursive: true })
    await symlink(join(spa, 'assets'), join(root, 'site/assets'))

    expect(await refusal('assets/app-eZr2sdaR.js')).toBe('"assets/app-eZr2sdaR.js" resolves outside the root')
  })
})

describe('a file served by a route and by sendFile', () => {
  let site: string
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined

  beforeEach(async () => {
    site = await mkdtemp(join(tmpdir(), 'caffeine-serve-app-'))
    await cp(spa, site, { recursive: true })
    await buildStatic({ root: site })
    app = createWebApplication({ adapter: node() })
      .use(staticFiles(s => s.serve(site, { anonymous: true })))
      .mount(new Router().get('/sent', ctx => sendFile(ctx, 'index.html'))) as WebApplication<
      never,
      never,
      unknown,
      NodeAdapter
    >
    await app.bootstrap()
  })

  afterEach(async () => {
    await app?.close()
    await rm(site, { recursive: true, force: true })
  })

  // One engine: what differs is only whose gate decides the cache.
  it('answers with the same headers but Cache-Control', async () => {
    const headers = { 'accept-encoding': 'br' }
    const routed = await app!.request('/index.html', { headers })
    const sent = await app!.request('/sent', { headers })
    const strip = (res: Response) =>
      Object.fromEntries(
        [...res.headers].filter(([name]) => !['cache-control', 'date', 'connection', 'keep-alive'].includes(name)),
      )

    expect(strip(sent)).toEqual(strip(routed))
    expect(routed.headers.get('cache-control')).toBe('public, no-cache')
    expect(sent.headers.get('cache-control')).toBe('private, no-cache')
    expect(await sent.arrayBuffer()).toEqual(await routed.arrayBuffer())
  })

  // The headers are written only once the file is open, so a 500 carries none of the file's.
  it('answers 500 without the file headers for a file removed after start-up, and HEAD as before', async () => {
    const size = (await readFile(join(site, 'index.html'))).byteLength
    await unlink(join(site, 'index.html'))

    const get = await app!.request('/index.html')
    const head = await app!.request('/index.html', { method: 'HEAD' })

    expect(get.status).toBe(500)
    expect(((await get.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    for (const name of ['content-encoding', 'etag', 'cache-control']) {
      expect(get.headers.get(name)).toBe(null)
    }
    // The problem details' own Vary, without the file's Accept-Encoding.
    expect(get.headers.get('vary')).toBe('Accept')
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(size))
  })

  it('hands a file it cannot open to the error handler as ErrStaticManifest', async () => {
    let thrown: unknown

    @Catch(ErrStaticManifest)
    class OpenFailure implements ErrorHandler<ErrStaticManifest> {
      handle(_ctx: IContext, err: ErrStaticManifest): never {
        thrown = err
        throw err
      }
    }

    const handled = createWebApplication({ adapter: node() })
      .use(staticFiles(s => s.serve(site, { anonymous: true })))
      .errorHandling(e => e.globalHandlers(OpenFailure)) as WebApplication<never, never, unknown, NodeAdapter>
    try {
      await handled.bootstrap()
      await unlink(join(site, 'index.html'))

      expect((await handled.request('/index.html')).status).toBe(500)
      expect(thrown).toBeInstanceOf(ErrStaticManifest)
      expect((thrown as Error).message.split('\n')[0]).toBe(
        `Cannot serve "${join(await realpath(site), 'index.html')}": it cannot be opened, though it was there at start-up`,
      )
      expect(((thrown as Error).cause as NodeJS.ErrnoException).code).toBe('ENOENT')
    } finally {
      await handled.close()
    }
  })
})
