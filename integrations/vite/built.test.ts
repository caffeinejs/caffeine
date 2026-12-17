import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ErrConfiguration, Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { afterEach, describe, expect, it } from 'vitest'

import { frontEnd } from './front_end.js'
import { createBuild, type Build } from './project.testkit.js'
import { vite } from './vite.js'

interface ServerEntry {
  render(): string
}

describe('the front end built', () => {
  let build: Build | undefined
  let app: ReturnType<typeof start> | undefined

  afterEach(async () => {
    await app?.close()
    await build?.remove()
    app = undefined
    build = undefined
  })

  function start(outDir: string, basePath = '') {
    return createWebApplication({ adapter: node() })
      .basePath(basePath)
      .use(vite(v => v.outDir(outDir).dev(false)))
      .mount(
        new Router('/page')
          .get('/')
          .handler(async ctx => {
            const { scripts, preloads, styles } = await frontEnd(ctx)

            return { scripts, preloads, styles }
          })
          .get('/render')
          .handler(async ctx => (await frontEnd<ServerEntry>(ctx)).server.render()),
      )
  }

  it("serves the page's files to anyone, for the browser to keep", async () => {
    build = await createBuild()
    app = start(build.outDir)
    await app.bootstrap()

    const page = (await (await app.request('/page')).json()) as Record<'scripts' | 'preloads' | 'styles', string[]>
    const urls = [...page.scripts, ...page.preloads, ...page.styles]
    const answers = await Promise.all(urls.map(url => app!.request(url)))

    expect(page).toEqual({
      scripts: ['/assets/app-1a2b.js'],
      preloads: ['/assets/shared-5e6f.js'],
      styles: ['/assets/styles-3c4d.css'],
    })
    expect(answers.map(res => res.status)).toEqual([200, 200, 200])
    for (const res of answers) {
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    }
  })

  it('makes the browser ask again for a file whose name never changes', async () => {
    build = await createBuild()
    app = start(build.outDir)
    await app.bootstrap()

    const res = await app.request('/robots.txt')

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, no-cache')
  })

  it('renders with the built module', async () => {
    build = await createBuild()
    app = start(build.outDir)
    await app.bootstrap()

    const res = await app.request('/page/render')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('built')
  })

  it.each([
    { base: '/shop/', basePath: '/shop', url: '/shop/assets/app-1a2b.js' },
    { base: '/shopping/', basePath: '/shop', url: '/shopping/assets/app-1a2b.js' },
    { base: 'https://cdn.test/app/', basePath: '', url: '/app/assets/app-1a2b.js' },
  ])('serves the files where the pages look for them ($base under "$basePath")', async ({ base, basePath, url }) => {
    build = await createBuild(base)
    app = start(build.outDir, basePath)
    await app.bootstrap()

    const res = await app.request(url)

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('immutable')
  })

  it('stops at start-up when there is no build', async () => {
    app = start(join(tmpdir(), `caffeine-vite-${randomUUID()}`))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })
})
