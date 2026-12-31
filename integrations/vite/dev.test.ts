import { rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'

import { ErrConfiguration, Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ViteBuilder } from './builder.js'
import { frontEnd } from './front_end.js'
import { createProject, type Project } from './project.testkit.js'
import { vite } from './vite.js'

interface ServerEntry {
  render(): string
}

interface Page {
  scripts: string[]
  styles: string[]
  text: string
}

/** A kept-alive socket would hold Vite's close. */
const CLOSE = { connection: 'close' }

/** A Vite plugin, as text, that a test reaches through `globalThis`. */
const PLUGIN = (hooks: string) => `{ name: 'probe', ${hooks} }`

describe('the front end in development', { timeout: 30_000 }, () => {
  let project: Project | undefined
  let app: ReturnType<typeof start> | undefined
  let blocker: Server | undefined
  let release: (() => void) | undefined

  afterEach(async () => {
    // A latch a failed test left held would keep Vite's close waiting.
    release?.()
    await app?.close()
    await new Promise<void>(resolve => (blocker ? blocker.close(() => resolve()) : resolve()))
    await project?.remove()
    vi.unstubAllGlobals()
    app = undefined
    project = undefined
    blocker = undefined
    release = undefined
  })

  function start(root: Project, configure?: (builder: ViteBuilder) => void) {
    return createWebApplication({ adapter: node() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(
        vite(v => {
          v.root(root.root).dev(true)
          configure?.(v)
        }),
      )
      .mount(
        new Router('/page').get('/').handler(async ctx => {
          const { scripts, styles, server } = await frontEnd<ServerEntry>(ctx)

          return { scripts, styles, text: server.render() }
        }),
      )
  }

  async function setUp(config?: string, plugins?: string) {
    project = await createProject(config, plugins)
    app = start(project)

    return { project, app }
  }

  async function page(): Promise<Page> {
    const res = await app!.request('/page')
    expect(res.status).toBe(200)

    return (await res.json()) as Page
  }

  const pathsOf = (urls: string[]) => urls.map(url => new URL(url).pathname)

  it("gives a page Vite's URLs once the application runs, and closes Vite with it", async () => {
    const { app } = await setUp()
    await app.run()

    const { scripts, styles } = await page()
    const urls = [...scripts, ...styles]
    const answers = await Promise.all(urls.map(url => fetch(url, { headers: CLOSE })))

    expect(pathsOf(urls)).toEqual(['/@vite/client', '/web/client.js', '/web/styles.css'])
    expect(answers.map(res => res.status)).toEqual([200, 200, 200])
    await Promise.all(answers.map(res => res.text()))

    await app.close()

    await expect(fetch(urls[0]!, { headers: CLOSE })).rejects.toThrow(TypeError)
  })

  it('starts one Vite as soon as the application listens, before a page is asked for', async () => {
    const listening = Promise.withResolvers<void>()
    const started = vi.fn(() => listening.resolve())
    vi.stubGlobal('__started', started)
    const { app } = await setUp('', PLUGIN('configureServer() { globalThis.__started() }'))

    await app.run()
    await listening.promise
    await page()

    expect(started).toHaveBeenCalledTimes(1)
  })

  it('renders with the latest edit', async () => {
    const { project } = await setUp()
    await app!.run()
    expect((await page()).text).toBe('one')

    await project.write('web/server.js', "export const render = () => 'two'\n")

    await vi.waitFor(async () => expect((await page()).text).toBe('two'))
  })

  it('answers a request made before the application listens', async () => {
    const { app } = await setUp()
    await app.bootstrap()

    const res = await app.request('/page')

    expect(res.status).toBe(200)
  })

  it('starts no Vite for an application that only boots', async () => {
    const started = vi.fn()
    vi.stubGlobal('__started', started)
    const { project, app: idle } = await setUp('', PLUGIN('configureServer() { globalThis.__started() }'))

    await idle.bootstrap()

    expect(started).not.toHaveBeenCalled()

    // A close waits for a Vite that is still starting, so one started too early has run by now.
    await idle.close()

    expect(started).not.toHaveBeenCalled()

    app = start(project)
    await app.bootstrap()
    await page()

    expect(started).toHaveBeenCalledTimes(1)
  })

  it('tries again once the port Vite wants is free', async () => {
    blocker = createServer()
    await new Promise<void>(resolve => blocker!.listen(0, 'localhost', resolve))
    const { port } = blocker.address() as { port: number }
    const { app } = await setUp(`server: { port: ${port}, strictPort: true },`)
    await app.run()

    const refused = await app.request('/page')

    expect(refused.status).toBe(500)

    await new Promise<void>(resolve => blocker!.close(() => resolve()))
    blocker = undefined

    expect((await app.request('/page')).status).toBe(200)
  })

  it("gives an imported image a URL on Vite's server", async () => {
    const { project } = await setUp()
    await project.write('web/server.js', "import photo from './photo.png?url'\nexport const render = () => photo\n")
    await app!.run()

    const { scripts, text } = await page()

    expect(text).toBe(`${new URL(scripts[0]!).origin}/web/photo.png`)
  })

  // Vite stops listening before it closes its plugins, and forgets its URLs after: the first hook holds it in between.
  it.each(['closeBundle', 'closeServer'])(
    'asks to reload while Vite restarts, then follows it to its new port (%s)',
    async hook => {
      const closing = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      release = held.resolve
      vi.stubGlobal('__closing', closing)
      vi.stubGlobal('__held', held)
      const { project } = await setUp(
        '',
        PLUGIN(`async ${hook}() { globalThis.__closing.resolve(); await globalThis.__held.promise }`),
      )
      await project.write('web/server.js', "import photo from './photo.png?url'\nexport const render = () => photo\n")
      await app!.run()
      const before = new URL((await page()).scripts[0]!).origin

      await project.configure('server: { port: 5273 },', PLUGIN(`${hook}() {}`))
      await closing.promise

      expect((await app!.request('/page')).status).toBe(503)

      held.resolve()

      await vi.waitFor(async () => {
        const { scripts, text } = await page()
        const origin = new URL(scripts[0]!).origin

        expect(origin).not.toBe(before)
        expect(text).toBe(`${origin}/web/photo.png`)
      })
    },
  )

  it('keeps the origin the Vite config sets', async () => {
    const { app } = await setUp("server: { origin: 'http://assets.test' },")
    await app.run()

    const { scripts, styles } = await page()

    expect([...scripts, ...styles].map(url => url.startsWith('http://assets.test/'))).toEqual([true, true, true])
  })

  it('serves from the address viteCSP() allows by default', async () => {
    const { app } = await setUp()
    await app.run()

    const { scripts, styles } = await page()

    const hosts = [...scripts, ...styles].map(url => new URL(url)).map(url => `${url.protocol}//${url.hostname}`)

    expect(hosts).toEqual(['http://localhost', 'http://localhost', 'http://localhost'])
  })

  it('stops at start-up without caffeine() in the Vite config', async () => {
    const { project, app } = await setUp()
    await project.write('vite.config.mjs', "export default { plugins: [], logLevel: 'silent' }\n")

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('stops at start-up when the two build folders differ', async () => {
    project = await createProject()
    app = start(project, v => v.outDir('site'))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('stops at start-up where Vite is not installed', async () => {
    const { project, app } = await setUp()
    await rm(join(project.root, 'node_modules'), { recursive: true, force: true })

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })
})
