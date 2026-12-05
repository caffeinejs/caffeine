import { newTestContainer } from '@caffeinejs/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createContainer } from '../app.container.js'
import { type PetstoreApp, buildApp } from '../app.js'
import { rootModule } from '../root.gen.mod.js'

// The pages link `site.css` at the fingerprinted URL `assetURL` builds, so a browser may keep it for a year: that URL
// has to answer, and with the bytes cached as immutable.
describe('stylesheet', () => {
  let app: PetstoreApp

  beforeAll(async () => {
    app = buildApp(newTestContainer(createContainer(rootModule)).build(), { logger: false })
    await app.bootstrap()
  })

  afterAll(async () => {
    await app.close()
  })

  it('is linked from the home page at its fingerprinted URL, which serves it as immutable', async () => {
    const html = await (await app.request('/')).text()
    const href = /<link rel="stylesheet" href="(\/static\/site\.[\w-]{10}\.css)"/.exec(html)?.[1]
    expect(href).toBeDefined()

    const css = await app.request(href ?? '')
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')
    expect(css.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
  })
})
