import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CaffeineIoC } from '@caffeinejs/di'
import { createWebApplication, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildStatic } from './build/build.js'
import { staticFiles } from './static.js'

/** The status and `Location` of a GET for `path`, sent as written: nothing strips its fragment on the way out. */
function redirectOf(origin: string, path: string): Promise<[number, string | undefined]> {
  const { hostname, port } = new URL(origin)

  return new Promise((resolve, reject) => {
    httpRequest({ host: hostname, port, path }, res => {
      res.resume()
      res.on('end', () => resolve([res.statusCode!, res.headers.location]))
    })
      .on('error', reject)
      .end()
  })
}

describe('toDirectory', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-static-directory-'))
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await rm(root, { recursive: true, force: true })
  })

  // A request target can carry a fragment: the Location keeps the query, which ends where the fragment starts.
  it.each([
    ['/docs?x=1#frag', '/docs/?x=1'],
    ['/docs#frag?y', '/docs/'],
  ])('leaves the fragment of %s out of the Location, %s', async (url, location) => {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'index.html'), 'docs/index.html')
    await buildStatic({ root })
    app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(staticFiles(s => s.serve(root))) as WebApplication<never, never, unknown, NodeAdapter>
    const { address } = await app.run()

    expect(await redirectOf(address.origin, url)).toEqual([301, location])
  })
})
