import { afterEach, describe, expect, it } from 'vitest'

import { buildApp } from '../app.js'
import { devFrontEnd } from './dev.js'

describe('the front end in development', () => {
  let close: (() => Promise<void>) | undefined

  afterEach(async () => {
    await close?.()
  })

  async function run() {
    const frontEnd = await devFrontEnd()
    const app = buildApp(frontEnd, { host: '127.0.0.1', port: 0 })
    close = () => app.close()

    await app.run()
    await frontEnd.start()

    return app
  }

  /** A URL on Vite's server, whatever port it took. */
  async function viteURL(app: Awaited<ReturnType<typeof run>>, path: string): Promise<URL> {
    const body = await (await app.request('/')).text()

    return new URL(path, /<link rel="stylesheet" href="([^"]+)"/.exec(body)![1])
  }

  it('loads the page from Vite, and closes it with the application', async () => {
    const app = await run()

    const body = await (await app.request('/')).text()
    const urls = [...body.matchAll(/(?:<script type="module" src|<link rel="stylesheet" href)="([^"]+)"/g)].map(
      ([, url]) => url!,
    )
    const answers = await Promise.all(urls.map(url => fetch(url, { headers: { connection: 'close' } })))

    expect(urls.map(url => new URL(url).pathname)).toEqual([
      '/web/styles.css',
      '/@vite/client',
      '/web/shell/entry-client.tsx',
    ])
    expect(answers.map(res => res.status)).toEqual([200, 200, 200])
    await Promise.all(answers.map(res => res.text()))

    await app.close()

    await expect(fetch(urls[0]!)).rejects.toThrow(TypeError)
  })

  it("gives an imported image a URL on Vite's server, since the page comes from another port", async () => {
    const url = await viteURL(await run(), '/web/styles.css')

    // What `import url from './photo.png'` compiles to.
    const module = await (await fetch(`${url.href}?url`, { headers: { connection: 'close' } })).text()

    expect(module).toContain(`export default "${url.href}"`)
  })

  it('lets the shop alone read the sources, not every page on this machine', async () => {
    const url = await viteURL(await run(), '/web/shell/entry-client.tsx')
    const allowed = async (origin: string) =>
      (await fetch(url, { headers: { origin, connection: 'close' } })).headers.get('access-control-allow-origin')

    expect(await allowed('http://127.0.0.1:9030')).toBe('http://127.0.0.1:9030')
    expect(await allowed('http://localhost:4000')).toBe(null)
  })
})
