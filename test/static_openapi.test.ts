import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWebApplication, Router, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { OpenAPI, openapi, type OpenAPIDocument } from '@caffeinejs/openapi'
import { staticFiles, type StaticConfigurer } from '@caffeinejs/static'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * `staticFiles()` over a generated OpenAPI document. Plugin-mounted groups stay out of `app.routeGroups`, so the
 * document is the only observer of which routes the plugin lists.
 */
describe('static files in the OpenAPI document', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-static-openapi-'))
    await writeFile(join(root, 'hello.txt'), 'hello.txt')
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await rm(root, { recursive: true, force: true })
  })

  /** The paths of the document an application with one `staticFiles(...)` per configurer generates. */
  async function pathsOf(...configures: StaticConfigurer[]): Promise<string[]> {
    let builder = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.docs(false).public()))

    for (const configure of configures) {
      builder = builder.use(staticFiles(configure))
    }

    app = builder as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument

    return Object.keys(document.paths ?? {})
  }

  it("leaves a mount's routes out of the document by default", async () => {
    const paths = await pathsOf(s => s.serve(root, { mode: 'scan' }))

    expect(paths).not.toContain('/hello.txt')
  })

  // The whole URL decides, the router's path included: OpenAPI reads a brace anywhere as a parameter.
  it('keeps a route under a router whose path holds a brace out of the document', async () => {
    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.docs(false).public()))
      .mount(
        new Router('/v{one}').use(staticFiles(s => s.serve(root, { mode: 'scan', openapi: true }))),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument

    expect(Object.keys(document.paths ?? {}).filter(path => path.includes('{one}'))).toEqual([])
  })

  // A brace in a parameter's pattern is the pattern's, not a character of the URL.
  it("lists a route under a router whose parameter's pattern holds a brace", async () => {
    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.docs(false).public()))
      .mount(
        new Router('/teams/:id(^[0-9]{2}$)').use(staticFiles(s => s.serve(root, { mode: 'scan', openapi: true }))),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument

    expect(Object.keys(document.paths ?? {}).filter(path => path.endsWith('/hello.txt'))).toHaveLength(1)
  })

  it("lists a mount's routes with openapi: true, but not its fingerprinted URLs", async () => {
    const paths = await pathsOf(s => s.serve(root, { mode: 'scan', openapi: true }))

    expect(paths).toContain('/hello.txt')
    expect(paths.filter(path => /^\/hello\.[\w-]{10}\.txt$/.test(path))).toEqual([])
  })

  it('builds one document from two registrations that both list their routes', async () => {
    const paths = await pathsOf(
      s => s.serve(root, { mode: 'scan', openapi: true, prefix: '/a' }),
      s => s.serve(root, { mode: 'scan', openapi: true, prefix: '/b' }),
    )

    expect(paths).toContain('/a/hello.txt')
    expect(paths).toContain('/b/hello.txt')
  })

  it('keeps a file whose URL holds a brace out of the document', async () => {
    await writeFile(join(root, 'a{b}.txt'), 'a{b}.txt')

    const paths = await pathsOf(s => s.serve(root, { mode: 'scan', openapi: true }))

    expect(paths).toContain('/hello.txt')
    expect(paths.filter(path => path.includes('{b}'))).toEqual([])
  })
})
