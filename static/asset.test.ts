import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { CaffeineIoC } from '@caffeinejs/di'
import { createWebApplication, Router, type IContext, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { assetIntegrity, assetURL } from './asset.js'
import { buildStatic } from './build/build.js'
import { ErrStaticFileUnavailable } from './errors.js'
import type { StaticManifest } from './manifest/manifest.js'
import { readManifest } from './manifest/read.js'
import { staticFiles } from './static.js'

/** A fingerprint: the first 10 characters of a manifest hash, as base64url. */
const fp = (hash: string) => hash.slice(0, 10).replaceAll('+', '-').replaceAll('/', '_')

describe('assetURL and assetIntegrity', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let dir: string
  let root: string
  let files: StaticManifest['files']

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-asset-'))
    root = join(dir, 'site')

    for (const path of ['assets/app.js', 'index.html', 'café menu.js']) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), path)
    }

    await buildStatic({ root })
    files = (await readManifest(root)).files
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await rm(dir, { recursive: true, force: true })
  })

  /**
   * An application under `/api` whose router at `router` serves `root` (unless `served` is false) and answers `/page`
   * with `call`'s string, or what it throws as `ErrStaticFileUnavailable|code|first line`.
   */
  async function start(
    call: (ctx: IContext) => string,
    router = '/r',
    served = true,
  ): Promise<WebApplication<never, never, unknown, NodeAdapter>> {
    let routes = new Router(router)

    if (served) {
      routes = routes.use(staticFiles(s => s.serve(root, { prefix: '/m', unrouted: ['index.html'] })))
    }

    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .basePath('/api')
      .mount(
        routes.get('/page', ctx => {
          try {
            return call(ctx)
          } catch (err) {
            return err instanceof ErrStaticFileUnavailable
              ? `ErrStaticFileUnavailable|${err.code}|${err.message.split('\n')[0]}`
              : String(err)
          }
        }),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    return app
  }

  const read = async (url: string) => await (await app!.request(url)).text()

  // The base path is the request's: kept when the client sent it, left out when it did not.
  it.each([
    ['/api/r/page', '/api/r'],
    ['/r/page', '/r'],
  ])('builds the fingerprinted URL under the base path and router of a request for %s', async (page, under) => {
    await start(ctx => assetURL(ctx, 'assets/app.js'))

    expect(await read(page)).toBe(`${under}/m/assets/app.${fp(files['assets/app.js']!.hash)}.js`)
  })

  it('builds a URL the server answers with the file', async () => {
    await start(ctx => assetURL(ctx, 'assets/app.js'))

    const res = await app!.request(await read('/api/r/page'))

    expect([res.status, await res.text()]).toEqual([200, 'assets/app.js'])
  })

  it('reads a path with a leading slash as a URL path, as sendFile does', async () => {
    await start(ctx => assetURL(ctx, '/assets/app.js'))

    expect(await read('/api/r/page')).toBe(`/api/r/m/assets/app.${fp(files['assets/app.js']!.hash)}.js`)
  })

  it('percent-encodes a name a URL cannot carry, and the URL answers', async () => {
    await start(ctx => assetURL(ctx, 'café menu.js'))

    const url = await read('/api/r/page')
    const res = await app!.request(url)

    expect(url).toBe(`/api/r/m/caf%C3%A9%20menu.${fp(files['café menu.js']!.hash)}.js`)
    expect([res.status, await res.text()]).toEqual([200, 'café menu.js'])
  })

  // The router's parameters are the request's: a value that needs escaping is escaped again in the URL.
  it.each([
    ['/api/tenants/7/page', '/api/tenants/7'],
    ['/api/tenants/a%2Bb/page', '/api/tenants/a%2Bb'],
  ])('fills the parameters of the router path from the request for %s', async (page, under) => {
    await start(ctx => assetURL(ctx, 'assets/app.js'), '/tenants/:id')

    const url = await read(page)
    const res = await app!.request(url)

    expect(url).toBe(`${under}/m/assets/app.${fp(files['assets/app.js']!.hash)}.js`)
    expect([res.status, await res.text()]).toEqual([200, 'assets/app.js'])
  })

  it('returns the subresource integrity value of a listed file, one unrouted included', async () => {
    await start(ctx => `${assetIntegrity(ctx, 'assets/app.js')} ${assetIntegrity(ctx, 'index.html')}`)

    expect(await read('/api/r/page')).toBe(`sha256-${files['assets/app.js']!.hash} sha256-${files['index.html']!.hash}`)
  })

  describe('throws ErrStaticFileUnavailable', () => {
    it.each([
      [
        'for a file the mount does not list',
        (ctx: IContext) => assetURL(ctx, 'nope.js'),
        (r: string) => `Cannot build the URL of "nope.js": the mount of "${r}" lists no such file`,
      ],
      [
        'for a file unrouted keeps off the router',
        (ctx: IContext) => assetURL(ctx, 'index.html'),
        (r: string) =>
          `Cannot build the URL of "index.html": unrouted keeps the file off the router of "${r}", so no URL answers it`,
      ],
      [
        'for an integrity of a file the mount does not list',
        (ctx: IContext) => assetIntegrity(ctx, 'nope.js'),
        (r: string) => `Cannot read the integrity of "nope.js": the mount of "${r}" lists no such file`,
      ],
    ])('%s', async (_, call, line) => {
      await start(call)

      expect(await read('/api/r/page')).toBe(`ErrStaticFileUnavailable|ERR_STATIC_FILE_UNAVAILABLE|${line(root)}`)
    })

    it('for an application with no staticFiles(...)', async () => {
      await start(ctx => assetURL(ctx, 'assets/app.js'), '/r', false)

      expect(await read('/api/r/page')).toBe(
        'ErrStaticFileUnavailable|ERR_STATIC_FILE_UNAVAILABLE|Cannot build the URL of "assets/app.js": staticFiles(...) is not installed',
      )
    })
  })
})
