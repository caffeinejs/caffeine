import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../../application.js'
import { type HTTPPlugin, type WebApplication, Router } from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'

/**
 * A listener's own plugins: registered on its builder with `l.use(...)`, they run on that server alone, and nothing
 * the application registers on its own server reaches it.
 */

const listener = { host: '127.0.0.1', port: 0 }

/** A plugin marking every response it covers with `header`: a value already there is kept, this one appended. */
function marking(header: string, value = 'yes'): HTTPPlugin {
  return ({ server }) => {
    server.onRequest(ctx => {
      const previous = ctx.getHeader(header)
      ctx.header(header, previous === undefined ? value : `${String(previous)},${value}`)
    })
  }
}

const jobs = () => new Router('/jobs').get('/', () => ({ jobs: true }))

const api = () => new Router('/api').get('/', () => ({ api: true }))

describe("a listener's own plugins", () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = undefined
  })

  function at(server: 'main' | 'admin', path: string): Promise<Response> {
    const origin = server === 'main' ? app!.address!.origin : app!.listeners.get('admin')!.address!.origin
    return fetch(`${origin}${path}`)
  }

  it("installs its own plugins in the order they were written, and none of the application's", async () => {
    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .use(marking('x-order', 'first'))
          .use(marking('x-order', 'second'))
          .mount(jobs()),
      )
      .server(() => ({ listen: listener }))
      .use(marking('x-app-plugin'))
      .mount(api()) as WebApplication

    await app.run()

    const onAdmin = await at('admin', '/jobs')
    expect(onAdmin.headers.get('x-order')).toBe('first,second')
    expect(onAdmin.headers.get('x-app-plugin')).toBeNull()

    const onMain = await at('main', '/api')
    expect(onMain.headers.get('x-app-plugin')).toBe('yes')
    expect(onMain.headers.get('x-order')).toBeNull()
  })

  it("runs a listener's hooks and plugins in the order written", async () => {
    const trace: string[] = []
    app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
      l
        .server(() => ({ listen: listener }))
        .onRequest(() => void trace.push('m'))
        .use(({ server }) => {
          server.onRequest(() => void trace.push('p'))
        })
        .onRequest(() => void trace.push('h'))
        .mount(new Router('/x').get('/', () => 'x')),
    ) as WebApplication
    await app.bootstrap()

    await app.listeners.get('admin')!.request('/x')
    expect(trace).toEqual(['m', 'p', 'h'])
  })
})
