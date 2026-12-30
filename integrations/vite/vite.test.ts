import {
  Catch,
  createWebApplication,
  csrf,
  ErrConfiguration,
  ErrHTTPForbidden,
  ErrHTTPNotFound,
  Router,
  type IContext,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { frontEnd } from './front_end.js'
import { createBuild, type Build } from './project.testkit.js'
import { vite } from './vite.js'

interface ServerEntry {
  render(): string
}

describe('vite()', () => {
  let build: Build | undefined
  let app: { close(): Promise<void> } | undefined

  afterEach(async () => {
    vi.unstubAllEnvs()
    await app?.close()
    await build?.remove()
    app = undefined
    build = undefined
  })

  it('gives the front end to the page of a request no route matched', async () => {
    @Catch(ErrHTTPNotFound)
    class NotFoundPage {
      async handle(ctx: IContext) {
        ctx.status(404)

        return (await frontEnd<ServerEntry>(ctx)).server.render()
      }
    }

    build = await createBuild()
    const server = createWebApplication({ adapter: node() })
      .use(vite(v => v.outDir(build!.outDir).dev(false)))
      .errorHandling(e => e.globalHandlers(NotFoundPage))
    app = server
    await server.bootstrap()

    const res = await server.request('/nothing/here')

    expect(res.status).toBe(404)
    expect(await res.text()).toBe('built')
  })

  it('gives the front end to the page of a request a later plugin refused', async () => {
    @Catch(ErrHTTPForbidden)
    class RefusedPage {
      async handle(ctx: IContext) {
        ctx.status(403)

        return (await frontEnd<ServerEntry>(ctx)).server.render()
      }
    }

    build = await createBuild()
    const server = createWebApplication({ adapter: node() })
      .use(vite(v => v.outDir(build!.outDir).dev(false)))
      .use(csrf())
      .errorHandling(e => e.globalHandlers(RefusedPage))
      .mount(new Router('/reviews').post('/', () => 'added'))
    app = server
    await server.bootstrap()

    const res = await server.request('/reviews', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })

    expect(res.status).toBe(403)
    expect(await res.text()).toBe('built')
  })

  // What a tracing plugin names the span of a hook after.
  it('adds a hook named after it', async () => {
    const hooks: string[] = []
    build = await createBuild()
    const server = createWebApplication({ adapter: node() })
      .onRoute(route => {
        if (route.url === '/page') {
          route.trace = (point, name, run) => {
            hooks.push(`${point} ${name}`)
            return run
          }
        }
      })
      .use(vite(v => v.outDir(build!.outDir).dev(false)))
      .mount(new Router('/page').get('/', () => 'ok'))
    app = server

    await server.bootstrap()

    // The compiler of the test run may number a name that shadows another; the published build does not.
    expect(hooks).toEqual([expect.stringMatching(/^onRequest vite\d*$/)])
  })

  it('has no front end for the page of a request that a plugin before it refused', async () => {
    let rejected: unknown
    @Catch(ErrHTTPForbidden)
    class RefusedPage {
      async handle(ctx: IContext) {
        ctx.status(403)
        rejected = await frontEnd(ctx).then(
          () => 'loaded',
          (err: unknown) => err,
        )

        return 'plain'
      }
    }

    build = await createBuild()
    const server = createWebApplication({ adapter: node() })
      .use(csrf())
      .use(vite(v => v.outDir(build!.outDir).dev(false)))
      .errorHandling(e => e.globalHandlers(RefusedPage))
      .mount(new Router('/reviews').post('/', () => 'added'))
    app = server
    await server.bootstrap()

    const res = await server.request('/reviews', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })

    expect(res.status).toBe(403)
    expect(rejected).toBeInstanceOf(ErrConfiguration)
  })

  it('frontEnd() rejects without the plugin', async () => {
    let rejected: unknown
    const server = createWebApplication({ adapter: node() }).mount(
      new Router('/page').get('/').handler(ctx =>
        frontEnd(ctx).then(
          () => 'loaded',
          (err: unknown) => {
            rejected = err
            return 'rejected'
          },
        ),
      ),
    )
    app = server
    await server.bootstrap()

    const res = await server.request('/page')

    expect(await res.text()).toBe('rejected')
    expect(rejected).toBeInstanceOf(ErrConfiguration)
  })

  it('serves the build where NODE_ENV is production, and asks for Vite elsewhere', async () => {
    build = await createBuild()
    const startAt = (outDir: string) =>
      createWebApplication({ adapter: node() })
        .use(vite(v => v.root(outDir).outDir(outDir)))
        .mount(new Router('/page').get('/').handler(async ctx => (await frontEnd<ServerEntry>(ctx)).server.render()))

    vi.stubEnv('NODE_ENV', 'production')
    const production = startAt(build.outDir)
    app = production
    await production.bootstrap()

    const res = await production.request('/page')

    expect(await res.text()).toBe('built')

    await production.close()
    vi.stubEnv('NODE_ENV', 'test')
    const development = startAt(build.outDir)
    app = development

    await expect(development.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })
})
