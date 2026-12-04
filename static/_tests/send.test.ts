import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  $p,
  Args,
  Catch,
  Controller,
  ErrHTTPNotFound,
  ErrHTTPPreconditionFailed,
  Get,
  Responder,
  type ErrorHandler,
  type IContext,
  Router,
  createWebApplication,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, inject, it, vi } from 'vitest'

import { buildStatic } from '../build/index.js'
import {
  assetIntegrity,
  assetURL,
  ErrStaticFileUnavailable,
  sendFile,
  staticFiles,
  type StaticConfigurer,
} from '../index.js'

const { fixtures, fixtures2: other, spa } = inject('fixtures')

// Every application in this file routes it; only the ones that install a mount serving `hello.txt` answer it.
@Controller('/guarded')
class GuardedFilesController {
  @Get('/pick')
  @Args([$p.context()])
  pick(ctx: IContext) {
    return sendFile(ctx as never, 'hello.txt')
  }

  @Catch(ErrHTTPPreconditionFailed)
  stale(ctx: IContext) {
    ctx.status(412)
    return { reason: 'The file changed' }
  }
}

void GuardedFilesController

describe('sendFile', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined

  const start = async (configure: StaticConfigurer, routes?: Router<any, any, any, any, any>) => {
    app = createWebApplication({ adapter: node() }).use(staticFiles(configure)) as WebApplication<
      never,
      never,
      unknown,
      NodeAdapter
    >
    if (routes !== undefined) {
      app.mount(routes)
    }
    await app.bootstrap()

    return app
  }

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it('serves a file from a handler', async () => {
    const started = await start(
      s => s.serve(fixtures, { prefix: '/files' }),
      new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
    )

    const res = await started.request('/pick')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('hello static world\n')
  })

  // The handler answers by returning it, as with any Responder: the value carries the file, nothing else does.
  it('returns a Responder, which the handler returns', async () => {
    let returned: unknown
    const started = await start(
      s => s.serve(fixtures),
      new Router().get('/pick', ctx => (returned = sendFile(ctx, 'hello.txt'))),
    )

    await started.request('/pick')

    expect(returned).toBeInstanceOf(Responder)
  })

  // It cannot see the gate of the route that called it, so a shared cache never stores what it sends.
  it('marks what it sends private, whatever the mount writes on its own routes', async () => {
    const started = await start(
      s => s.serve(fixtures, { anonymous: true }),
      new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
    )

    expect((await started.request('/hello.txt')).headers.get('cache-control')).toBe('public, no-cache')
    expect((await started.request('/pick')).headers.get('cache-control')).toBe('private, no-cache')
  })

  it('finds the mount by the root it is given, and takes the first without one', async () => {
    const started = await start(
      s => s.serve(fixtures, { prefix: '/a' }).serve(pathToFileURL(`${other}/`), { prefix: '/b' }),
      new Router()
        .get('/first', ctx => sendFile(ctx, 'hello.txt'))
        .get('/second', ctx => sendFile(ctx, 'other.txt', other))
        .get('/url', ctx => sendFile(ctx, 'other.txt', pathToFileURL(other)))
        .get('/missing', ctx => sendFile(ctx, 'other.txt')),
    )

    expect(await (await started.request('/first')).text()).toBe('hello static world\n')
    expect(await (await started.request('/second')).text()).toBe('second mount file\n')
    expect(await (await started.request('/url')).text()).toBe('second mount file\n')
    // `other.txt` is the second mount's, and the first is asked without a root.
    expect((await started.request('/missing')).status).toBe(404)
  })

  // Two registrations are the user's to make: a handler reaches the mounts of both, by root.
  it('finds the mount of either of two staticFiles(...) by its root', async () => {
    app = createWebApplication({ adapter: node() })
      .use(staticFiles(s => s.serve(fixtures, { prefix: '/a' })))
      .use(staticFiles(s => s.serve(other, { prefix: '/b' })))
      .mount(
        new Router()
          .get('/first', ctx => sendFile(ctx, 'hello.txt', fixtures))
          .get('/second', ctx => sendFile(ctx, 'other.txt', other)),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    expect([(await app.request('/first')).status, (await app.request('/second')).status]).toEqual([200, 200])
  })

  it('sends a file unrouted keeps off the router', async () => {
    const started = await start(
      s => s.serve(fixtures, { unrouted: ['**'] }),
      new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
    )

    expect((await started.request('/hello.txt')).status).toBe(404)
    expect((await started.request('/pick')).status).toBe(200)
  })

  it('keeps .well-known files and their index URLs off an entirely unrouted mount', async () => {
    const root = await mkdtemp(join(tmpdir(), 'caffeine-static-well-known-'))

    try {
      await mkdir(join(root, '.well-known'))
      await writeFile(join(root, '.well-known/index.html'), 'well-known index')
      await buildStatic({ root })
      const started = await start(
        s => s.serve(root, { unrouted: ['**'] }),
        new Router().get('/pick', ctx => sendFile(ctx, '.well-known/index.html')),
      )

      expect((await started.request('/.well-known/index.html')).status).toBe(404)
      expect((await started.request('/.well-known/')).status).toBe(404)
      expect(await (await started.request('/pick')).text()).toBe('well-known index')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // A path with a leading "/" is a request path, looked up as it is decoded: nothing resolves `..` against a directory.
  it.each([
    ['/hello.txt', 200],
    ['/hello%2Etxt', 200],
    ['/../fixtures/hello.txt', 404],
    ['/%2E%2E/hello.txt', 404],
    ['/%E0%A4%A.txt', 404],
    ['nope.txt', 404],
  ])('reads %s as a request path, answering %i', async (path, status) => {
    const started = await start(
      s => s.serve(fixtures),
      new Router().get('/pick', ctx => sendFile(ctx, path)),
    )

    expect((await started.request('/pick')).status).toBe(status)
  })

  it('negotiates the encoding and answers preconditions as a mount route does', async () => {
    const started = await start(
      s => s.serve(spa, { unrouted: ['index.html'] }),
      new Router().get('/', ctx => sendFile(ctx, 'index.html')),
    )

    const first = await started.request('/', { headers: { 'accept-encoding': 'br' } })
    const etag = first.headers.get('etag')!

    expect(first.headers.get('content-encoding')).toBe('br')
    expect((await started.request('/', { headers: { 'accept-encoding': 'br', 'if-none-match': etag } })).status).toBe(
      304,
    )
  })

  it('retains configured cache metadata when a file is revalidated', async () => {
    const headers = {
      'content-location': '/hello.txt',
      date: 'Thu, 01 Jan 2026 00:00:00 GMT',
      expires: 'Fri, 01 Jan 2027 00:00:00 GMT',
    }
    const started = await start(
      s => s.serve(fixtures, { headers: () => headers, cacheControl: '' }),
      new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
    )

    for (const path of ['/hello.txt', '/pick']) {
      const first = await started.request(path)
      const refreshed = await started.request(path, { headers: { 'if-none-match': first.headers.get('etag')! } })

      expect(first.status).toBe(200)
      expect(refreshed.status).toBe(304)
      for (const [name, value] of Object.entries(headers)) {
        expect(first.headers.get(name)).toBe(value)
        expect(refreshed.headers.get(name)).toBe(value)
      }
    }
  })

  it('keeps a Vary the handler wrote, adding Accept-Encoding', async () => {
    const started = await start(
      s => s.serve(spa, { unrouted: ['index.html'] }),
      new Router().get('/', ctx => {
        ctx.header('vary', 'Cookie')
        return sendFile(ctx, 'index.html')
      }),
    )

    expect((await started.request('/')).headers.get('vary')).toBe('Cookie, Accept-Encoding')
  })

  it('keeps a status the handler set, with the whole file', async () => {
    const started = await start(
      s => s.serve(fixtures),
      new Router().get('/gone', ctx => {
        ctx.status(410)
        return sendFile(ctx, 'hello.txt')
      }),
    )

    const res = await started.request('/gone', { headers: { range: 'bytes=0-1' } })

    expect(res.status).toBe(410)
    expect(await res.text()).toBe('hello static world\n')
  })

  it('answers HEAD with the headers of the GET and no body', async () => {
    const started = await start(
      s => s.serve(fixtures),
      new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
    )

    const res = await started.request('/pick', { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('19')
    expect(await res.text()).toBe('')
  })

  // A 304 carries no body, and a HEAD of one must not tell a cache the file is now application/octet-stream, nor that
  // it is now empty: a cache updates its stored response with the headers of a 304.
  it('answers a conditional HEAD with 304 and no stand-in Content-Type or Content-Length', async () => {
    const started = await start(
      s => s.serve(fixtures),
      new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
    )
    const etag = (await started.request('/pick')).headers.get('etag')!

    const res = await started.request('/pick', { method: 'HEAD', headers: { 'if-none-match': etag } })

    expect(res.status).toBe(304)
    expect(res.headers.get('content-type')).toBe(null)
    expect(res.headers.get('content-length')).toBe(null)
  })

  // A name is the manifest's key as written; only a path with a leading "/" is a URL path to decode.
  it('takes a relative path as the manifest key, and decodes a path with a leading slash', async () => {
    const root = await mkdtemp(join(tmpdir(), 'caffeine-send-'))

    try {
      await mkdir(join(root, 'a'))
      await writeFile(join(root, '100%.txt'), 'percent')
      await writeFile(join(root, 'a/b.txt'), 'nested')
      await writeFile(join(root, 'a%2Fb.txt'), 'literal')
      await buildStatic({ root })
      const started = await start(
        s => s.serve(root),
        new Router().get('/pick/*', ctx => sendFile(ctx, ctx.req.param('*')!)),
      )
      const text = async (path: string) => {
        const res = await started.request(`/pick/${encodeURIComponent(path)}`)
        return res.status === 200 ? await res.text() : res.status
      }

      expect(await text('100%.txt')).toBe('percent')
      expect(await text('a%2Fb.txt')).toBe('literal')
      expect(await text('/100%25.txt')).toBe('percent')
      expect(await text('/a/b.txt')).toBe('nested')
      // Decoding must not turn one segment into two and reach a file the path does not name.
      expect(await text('/a%2Fb.txt')).toBe(404)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // The 503 goes out while the open still waits, so nothing reads the descriptor it then gets: left open, every timed
  // out request would hold one until the process exits. A FIFO keeps the open waiting until a writer comes.
  it.skipIf(process.platform !== 'linux')('closes a file it opened after the handler timed out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'caffeine-send-'))

    try {
      await writeFile(join(root, 'slow.txt'), 'slow')
      await buildStatic({ root })
      app = createWebApplication({ adapter: node() })
        .server(() => ({ handlerTimeout: 30 * Millisecond }))
        .use(staticFiles(s => s.serve(root, { unrouted: ['**'] }))) as WebApplication<
        never,
        never,
        unknown,
        NodeAdapter
      >
      app.mount(new Router().get('/pick', ctx => sendFile(ctx, 'slow.txt')))
      await app.bootstrap()
      const fifo = join(await realpath(root), 'slow.txt')
      await rm(fifo)
      execFileSync('mkfifo', [fifo])

      expect((await app.request('/pick')).status).toBe(503)

      // The writer's open completes the server's, and is then the only descriptor left on the FIFO.
      const writer = await open(fifo, 'w')
      try {
        await vi.waitFor(async () => expect(await descriptorsOn(fifo)).toBe(1))
      } finally {
        await writer.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // Thrown inside the compiled handler, so a controller's own handler sees the refusal.
  it("reaches a controller's @Catch with a failed precondition", async () => {
    const started = await start(s => s.serve(fixtures))

    const res = await started.request('/guarded/pick', { headers: { 'if-match': '"other"' } })

    expect(res.status).toBe(412)
    expect(await res.json()).toEqual({ reason: 'The file changed' })
  })

  it('names the cause when staticFiles(...) is not installed', async () => {
    let thrown: unknown
    app = createWebApplication({ adapter: node() }).mount(
      new Router().get('/pick', ctx => {
        try {
          return sendFile(ctx, 'hello.txt')
        } catch (err) {
          thrown = err
          throw err
        }
      }),
    ) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    expect((await app.request('/pick')).status).toBe(500)
    expect(thrown).toBeInstanceOf(ErrStaticFileUnavailable)
    expect((thrown as Error).message.split('\n')[0]).toBe('Cannot send a file: staticFiles(...) is not installed')
  })

  it('refuses sendFile on a request no route matched', async () => {
    let thrown: unknown

    @Catch(ErrHTTPNotFound)
    class MissHandler implements ErrorHandler<ErrHTTPNotFound> {
      handle(ctx: IContext) {
        try {
          return sendFile(ctx, 'index.html')
        } catch (err) {
          thrown = err
          throw err
        }
      }
    }

    app = createWebApplication({ adapter: node() })
      .use(staticFiles(s => s.serve(fixtures)))
      .errorHandling(e => e.globalHandlers(MissHandler)) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    const res = await app.request('/nothing')

    expect(thrown).toBeInstanceOf(ErrStaticFileUnavailable)
    expect((thrown as Error).message.split('\n')[0]).toBe(
      'Cannot send a file: the request matched no route, so no mount can be found',
    )
    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
  })

  // Installed, so "not installed" would send the reader to the wrong fix.
  it('names a staticFiles(...) that serves no root', async () => {
    let thrown: unknown
    await start(
      s => s,
      new Router().get('/pick', ctx => {
        try {
          return sendFile(ctx, 'hello.txt')
        } catch (err) {
          thrown = err
          throw err
        }
      }),
    )

    expect((await app!.request('/pick')).status).toBe(500)
    expect(thrown).toBeInstanceOf(ErrStaticFileUnavailable)
    expect((thrown as Error).message.split('\n')[0]).toBe('Cannot send a file: staticFiles(...) serves no root')
  })

  it('names the root no mount serves', async () => {
    let thrown: unknown
    const started = await start(
      s => s.serve(fixtures),
      new Router().get('/pick', ctx => {
        try {
          return sendFile(ctx, 'other.txt', other)
        } catch (err) {
          thrown = err
          throw err
        }
      }),
    )

    expect((await started.request('/pick')).status).toBe(500)
    expect(thrown).toBeInstanceOf(ErrStaticFileUnavailable)
    expect((thrown as ErrStaticFileUnavailable).code).toBe('ERR_STATIC_FILE_UNAVAILABLE')
    expect((thrown as Error).message.split('\n')[0]).toBe(`Cannot send a file from "${other}": no mount serves it`)
  })

  // The live mount is first, so a lookup that takes `mounts[0]` finds it and fails: only the skip answers 200.
  it('skips a live mount when no root is given', async () => {
    const live = await mkdtemp(join(tmpdir(), 'caffeine-send-live-'))

    try {
      await writeFile(join(live, 'new.txt'), 'new')
      const started = await start(
        s => s.serve(live, { mode: 'live', prefix: '/up' }).serve(fixtures),
        new Router().get('/pick', ctx => sendFile(ctx, 'hello.txt')),
      )

      const res = await started.request('/pick')

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('hello static world\n')
    } finally {
      await rm(live, { recursive: true, force: true })
    }
  })

  it('refuses sendFile without a root when only a live mount is served', async () => {
    const live = await mkdtemp(join(tmpdir(), 'caffeine-send-live-'))
    let thrown: unknown

    try {
      await writeFile(join(live, 'a.txt'), 'a')
      const started = await start(
        s => s.serve(live, { mode: 'live' }),
        new Router().get('/pick', ctx => {
          try {
            return sendFile(ctx, 'a.txt')
          } catch (err) {
            thrown = err
            throw err
          }
        }),
      )

      expect((await started.request('/pick')).status).toBe(500)
      expect(thrown).toBeInstanceOf(ErrStaticFileUnavailable)
      expect((thrown as ErrStaticFileUnavailable).code).toBe('ERR_STATIC_FILE_UNAVAILABLE')
      expect((thrown as Error).message).toContain('live mode')
    } finally {
      await rm(live, { recursive: true, force: true })
    }
  })

  it('refuses sendFile, assetURL and assetIntegrity on a live mount named by root', async () => {
    const live = await mkdtemp(join(tmpdir(), 'caffeine-send-live-'))
    const thrown: Record<string, unknown> = {}
    const attempt = (name: string, call: () => unknown) => {
      try {
        return call()
      } catch (err) {
        thrown[name] = err
        throw err
      }
    }

    try {
      await writeFile(join(live, 'new.txt'), 'new')
      const started = await start(
        s => s.serve(live, { mode: 'live', prefix: '/up' }).serve(fixtures),
        new Router()
          .get('/send', ctx => attempt('sendFile', () => sendFile(ctx, 'new.txt', live)))
          .get('/url', ctx => attempt('assetURL', () => assetURL(ctx, 'new.txt', live)))
          .get('/integrity', ctx => attempt('assetIntegrity', () => assetIntegrity(ctx, 'new.txt', live))),
      )

      for (const path of ['/send', '/url', '/integrity']) {
        expect((await started.request(path)).status).toBe(500)
      }

      expect(Object.keys(thrown)).toEqual(['sendFile', 'assetURL', 'assetIntegrity'])
      for (const err of Object.values(thrown)) {
        expect(err).toBeInstanceOf(ErrStaticFileUnavailable)
        expect((err as ErrStaticFileUnavailable).code).toBe('ERR_STATIC_FILE_UNAVAILABLE')
        expect((err as Error).message).toContain('live mode')
      }
    } finally {
      await rm(live, { recursive: true, force: true })
    }
  })
})

/** How many of this process's descriptors are open on `path`. */
async function descriptorsOn(path: string): Promise<number> {
  const fds = await readdir('/proc/self/fd')
  const targets = await Promise.all(fds.map(fd => readlink(`/proc/self/fd/${fd}`).catch(() => '')))

  return targets.filter(target => target === path).length
}
