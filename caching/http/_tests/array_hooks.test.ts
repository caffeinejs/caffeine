import { CaffeineIoC } from '@caffeinejs/di'
import { Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import { cachePlugin, type CacheHitEvent, type CacheMissEvent } from '../index.js'

/**
 * The cache adds its hooks to the route beside the ones the route declares itself, and the HEAD route of a GET shares
 * them all.
 */
describe('a route that declares hooks of its own', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  // Hooks doubled on the route, or on its HEAD twin, would run the cache twice per request and report every
  // outcome twice.
  it('runs the cache once per request, on the route and on its HEAD twin', async () => {
    const misses: CacheMissEvent[] = []
    const hits: CacheHitEvent[] = []
    const router = new Router('')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .onBeforeValidation(async () => {})
      .onBeforeValidation(async () => {})
      .onSend(async () => {})
      .onSend(async () => {})
      .handler(() => ({ ok: true }))

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .use(
        cachePlugin({
          store: new MemoryHTTPCacheStore(),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
          observer: { onMiss: event => misses.push(event), onHit: event => hits.push(event) },
        }),
      )
      .mount(router)
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/data')
    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect([misses.length, hits.length]).toEqual([1, 0])

    const headMiss = await app.request('/data', { method: 'HEAD' })
    expect(headMiss.headers.get('x-cache')).toBe('MISS')
    expect([misses.length, hits.length]).toEqual([2, 0])

    const head = await app.request('/data', { method: 'HEAD' })
    expect(head.headers.get('x-cache')).toBe('HIT')
    expect([misses.length, hits.length]).toEqual([2, 1])
  })

  // A hook at the lookup's own point comes before it wherever it was added, so it sees a hit as it sees a miss.
  it("runs the server's, a plugin's, the router's and the route's onBeforeValidation hooks on a hit", async () => {
    const trace: string[] = []
    let handled = 0
    const router = new Router('')
      .use(({ server }) => {
        server.onBeforeValidation(() => void trace.push('plugin'))
      })
      .onBeforeValidation(() => void trace.push('router'))
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .onBeforeValidation(() => void trace.push('route'))
      .handler(() => ({ n: ++handled }))

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .onBeforeValidation(() => void trace.push('server'))
      .use(
        cachePlugin({
          store: new MemoryHTTPCacheStore(),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
        }),
      )
      .mount(router)
    close = () => app.close()
    await app.bootstrap()
    await app.request('/data')
    trace.length = 0

    const hit = await app.request('/data')

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(trace).toEqual(['server', 'plugin', 'router', 'route'])
    expect(handled).toBe(1)
  })
})
