import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { get, type IncomingMessage } from 'node:http'
import { text } from 'node:stream/consumers'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { startBun } from './internal/bun.js'
import { LONG } from './internal/long.js'
import { reachable } from './internal/redis/index.js'
import { required } from './internal/strict.js'
import { startProxy, type TCPProxy } from './internal/tcp_proxy.js'
import { startUpstream, type Upstream } from './internal/upstream.js'

/**
 * A storefront on Bun as it is deployed: two instances, each a `bun` process of its own, in front of one catalog
 * service, sharing their HTTP cache in one Redis or Valkey through Bun's own client.
 *
 *   npm run build && make redis-up && npx vitest run --config test/e2e/vitest.config.ts caching_storefront
 *
 * `CAFFEINE_E2E_LONG=1` adds the outage that outlasts the attempts Bun's client makes by default.
 *
 * The instances run the built `dist/`. The spec is everyone around them: the shoppers, the merchant who changes a
 * price, and the catalog, which counts what reaches it. It asserts only what those see. An outage is staged by the TCP
 * relay the instances dial instead of the server, so no container is touched.
 *
 * A second block runs four instances that share a lock (`HTTPCaching(b => b.lock(...))`) and stages the thundering
 * herds and the failures around it. It departs from the rule above in one place: it reads `GET /_lock` on each
 * instance, a counter the fixture keeps of the times its lock found the key taken. No relay or catalog signal tells
 * that an instance is waiting on the lock, and a herd must be waiting before the catalog is allowed to answer.
 */

const HAS_BUN = spawnSync('bun', ['--version']).status === 0

// Adding a server is adding a row. Bun's client knows no cluster.
const SERVERS = [
  { name: 'Redis', url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  { name: 'Valkey', url: process.env.VALKEY_URL ?? 'redis://127.0.0.1:6380' },
]

const targets = await Promise.all(SERVERS.map(async server => ({ ...server, up: await reachable(server.url) })))

type Instance = Awaited<ReturnType<typeof startBun>>

interface Page {
  readonly status: number
  readonly cache: string | null
  readonly body: unknown
}

async function read(instance: Instance, path: string): Promise<Page> {
  const res = await fetch(`${instance.origin}${path}`)
  return { status: res.status, cache: res.headers.get('x-cache'), body: await res.json() }
}

// Another process keeps its own clock and its own connection: what it comes round to is polled for.
const eventually = (assertion: () => Promise<void>) => vi.waitFor(assertion, { timeout: 15_000, interval: 100 })

describe.each(targets)('a storefront on Bun, cached in $name', ({ name, url, up }) => {
  const ready = required(name, up) && required('bun', HAS_BUN)

  describe.skipIf(!ready)('against a live server', { timeout: 60_000 }, () => {
    const { hostname, port } = new URL(url)
    const prefix = `caffeinejs:cache:storefront:${randomUUID()}:`
    let relay: TCPProxy
    let catalog: Upstream
    let a: Instance
    let b: Instance

    const start = () =>
      startBun(new URL('./_testdata/storefront_bun.ts', import.meta.url), [
        `redis://127.0.0.1:${relay.port}`,
        prefix,
        catalog.origin,
      ])

    /** How many times the storefront asked the catalog for `path`. */
    const asked = (path: string) =>
      catalog.arrivals.filter(arrival => arrival.method === 'GET' && arrival.path === path).length

    /** The merchant changes a price through one instance; the catalog answers with it from then on. */
    async function changePrice(instance: Instance, id: string, price: number): Promise<void> {
      catalog.setDefault({ status: 200, body: { price } })
      const res = await fetch(`${instance.origin}/products/${id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ price }),
      })
      expect(res.status).toBe(204)
    }

    beforeAll(async () => {
      relay = await startProxy({ host: hostname, port: Number(port || 6379) })
      catalog = await startUpstream()
      a = await start()
      b = await start()
    })

    afterAll(async () => {
      await a?.close()
      await b?.close()
      await catalog?.close()
      await relay?.close()
    })

    it('serves on one instance the page the other rendered', async () => {
      catalog.setDefault({ status: 200, body: { price: 10 } })

      expect(await read(a, '/products/shared')).toEqual({
        status: 200,
        cache: 'MISS',
        body: { id: 'shared', price: 10 },
      })
      expect(await read(b, '/products/shared')).toEqual({
        status: 200,
        cache: 'HIT',
        body: { id: 'shared', price: 10 },
      })
      expect(asked('/prices/shared')).toBe(1)
    })

    it('tells a browser its copy still holds, whichever instance it asks', async () => {
      catalog.setDefault({ status: 200, body: { price: 10 } })
      const first = await fetch(`${a.origin}/products/revalidated`)
      await first.arrayBuffer()
      const etag = first.headers.get('etag')!

      // Not `fetch`: given a validator it adds `Cache-Control: no-cache`, which a browser renewing its copy does not.
      const again = await new Promise<IncomingMessage>((resolve, reject) => {
        get(`${b.origin}/products/revalidated`, { headers: { 'if-none-match': etag } }, resolve).on('error', reject)
      })

      expect(again.statusCode).toBe(304)
      expect(again.headers['x-cache']).toBe('HIT')
      expect(again.headers.etag).toBe(etag)
      expect(await text(again)).toBe('')
      expect(asked('/prices/revalidated')).toBe(1)
    })

    it('hands a thumbnail back byte for byte', async () => {
      const bytes = Buffer.from(Uint8Array.from({ length: 262144 }, (_, i) => i % 256))

      for (const [instance, cache] of [
        [a, 'MISS'],
        [b, 'HIT'],
      ] as const) {
        const res = await fetch(`${instance.origin}/products/pictured/thumbnail`)

        expect(res.headers.get('x-cache')).toBe(cache)
        expect(res.headers.get('content-type')).toBe('image/png')
        // `equals`, not `toEqual`: a failure would print both pictures.
        expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true)
      }
    })

    it('shows a price change on every instance at once, and keeps the pages of other products', async () => {
      catalog.setDefault({ status: 200, body: { price: 10 } })
      for (const id of ['repriced', 'untouched']) {
        expect((await read(a, `/products/${id}`)).cache).toBe('MISS')
        expect((await read(b, `/products/${id}`)).cache).toBe('HIT')
      }

      await changePrice(a, 'repriced', 12)

      expect(await read(b, '/products/repriced')).toEqual({
        status: 200,
        cache: 'MISS',
        body: { id: 'repriced', price: 12 },
      })
      expect(await read(a, '/products/repriced')).toEqual({
        status: 200,
        cache: 'HIT',
        body: { id: 'repriced', price: 12 },
      })
      expect(await read(b, '/products/untouched')).toEqual({
        status: 200,
        cache: 'HIT',
        body: { id: 'untouched', price: 10 },
      })
    })

    // A product never priced before has no tag in the cache yet: there the late write is refused. Otherwise it goes
    // through, and the page is recognized as outdated when it is read.
    it.each([
      { product: 'a new product', id: 'overtaken-new', pricedBefore: false },
      { product: 'a product priced before', id: 'overtaken-known', pricedBefore: true },
    ])(
      'does not keep the page of $product when its price changes on the other instance while it is rendered',
      async ({ id, pricedBefore }) => {
        if (pricedBefore) {
          await changePrice(b, id, 10)
        }
        catalog.setDefault('hang')
        const rendering = read(a, `/products/${id}`)
        const settled = Promise.allSettled([rendering])
        try {
          await eventually(async () => expect(asked(`/prices/${id}`)).toBe(1))
          await changePrice(b, id, 12)
        } finally {
          catalog.setDefault({ status: 200, body: { price: 12 } })
          catalog.releaseHung({ status: 200, body: { price: 10 } })
          await settled
        }

        expect(await rendering).toEqual({ status: 200, cache: 'MISS', body: { id, price: 10 } })
        const fresh = { id, price: 12 }
        expect(await read(a, `/products/${id}`)).toEqual({ status: 200, cache: 'MISS', body: fresh })
        expect(await read(b, `/products/${id}`)).toEqual({ status: 200, cache: 'HIT', body: fresh })
      },
    )

    // Two views of one product are two keys under one tag, which nothing was stored under yet. Both writes must land, or
    // the requests waiting behind the lost one would each ask the catalog.
    it('asks the catalog once per view when crowds arrive for two views of a product never priced before', async () => {
      const id = `unpriced-${randomUUID()}`
      const answer = { status: 200, body: { price: 5 } }
      // Each view's first read is held until both have asked, so both write under a tag that had no marker.
      catalog.setDefault('hang')
      const crowds = ['list', 'grid'].map(view =>
        Promise.all(Array.from({ length: 25 }, () => read(a, `/products/${id}?view=${view}`))),
      )
      const settled = Promise.allSettled(crowds)
      try {
        await eventually(async () => expect(asked(`/prices/${id}`)).toBeGreaterThanOrEqual(2))
      } finally {
        catalog.setDefault(answer)
        catalog.releaseHung(answer)
        await settled
      }

      for (const pages of await Promise.all(crowds)) {
        expect(pages.map(page => page.body)).toEqual(Array(25).fill({ id, price: 5 }))
        expect(pages.filter(page => page.cache === 'MISS')).toHaveLength(1)
        expect(pages.filter(page => page.cache === 'HIT')).toHaveLength(24)
      }
      expect(asked(`/prices/${id}`)).toBe(2)
    })

    it('asks the catalog once per instance when a crowd arrives for a price that just changed', async () => {
      await changePrice(a, 'on-sale', 5)
      const answer = { status: 200, body: { price: 5 } }
      // Each instance's first read is held until both have asked, so neither finds the other's page.
      catalog.setDefault('hang')
      const crowds = [a, b].map(instance =>
        Promise.all(Array.from({ length: 25 }, () => read(instance, '/products/on-sale'))),
      )
      const settled = Promise.allSettled(crowds)
      try {
        await eventually(async () => expect(asked('/prices/on-sale')).toBeGreaterThanOrEqual(2))
      } finally {
        catalog.setDefault(answer)
        catalog.releaseHung(answer)
        await settled
      }

      for (const pages of await Promise.all(crowds)) {
        expect(pages.map(page => page.body)).toEqual(Array(25).fill({ id: 'on-sale', price: 5 }))
        expect(pages.filter(page => page.cache === 'MISS')).toHaveLength(1)
        expect(pages.filter(page => page.cache === 'HIT')).toHaveLength(24)
      }
      expect(asked('/prices/on-sale')).toBe(2)
    })

    it('shows the last known stock while the catalog is down, and the new one once it is back', async () => {
      catalog.setDefault({ status: 200, body: { count: 7 } })
      expect((await read(a, '/products/scarce/stock')).cache).toBe('MISS')

      catalog.setDefault({ status: 503, body: {} })
      await eventually(async () => {
        expect(await read(b, '/products/scarce/stock')).toEqual({
          status: 200,
          cache: 'STALE',
          body: { id: 'scarce', count: 7 },
        })
      })

      catalog.setDefault({ status: 200, body: { count: 6 } })
      expect(await read(b, '/products/scarce/stock')).toEqual({
        status: 200,
        cache: 'MISS',
        body: { id: 'scarce', count: 6 },
      })
    })

    it('starts warm after a deploy replaced an instance', async () => {
      catalog.setDefault({ status: 200, body: { price: 10 } })
      expect((await read(a, '/products/deployed')).cache).toBe('MISS')

      await a.close()
      a = await start()

      expect(await read(a, '/products/deployed')).toEqual({
        status: 200,
        cache: 'HIT',
        body: { id: 'deployed', price: 10 },
      })
      expect(asked('/prices/deployed')).toBe(1)
    })

    it('goes on from the catalog while the cache server does not answer, and from the cache once it does', async () => {
      catalog.setDefault({ status: 200, body: { price: 10 } })
      const body = { id: 'stalled', price: 10 }
      expect((await read(a, '/products/stalled')).cache).toBe('MISS')

      relay.hold()
      try {
        expect(await read(a, '/products/stalled')).toEqual({ status: 200, cache: 'MISS', body })
        expect(asked('/prices/stalled')).toBe(2)
      } finally {
        relay.release()
      }

      await eventually(async () => {
        expect(await read(a, '/products/stalled')).toEqual({ status: 200, cache: 'HIT', body })
      })
    })

    it('goes on from the catalog while the cache server is gone, and reconnects with no restart', async () => {
      catalog.setDefault({ status: 200, body: { price: 10 } })
      const path = '/products/cut-off'
      const body = { id: 'cut-off', price: 10 }
      expect((await read(a, path)).cache).toBe('MISS')
      expect((await read(b, path)).cache).toBe('HIT')

      relay.refuse()
      relay.dropConnections()
      try {
        for (const instance of [a, b]) {
          expect(await read(instance, path)).toEqual({ status: 200, cache: 'MISS', body })
        }
      } finally {
        relay.accept()
      }

      for (const instance of [a, b]) {
        await eventually(async () => {
          expect(await read(instance, path)).toEqual({ status: 200, cache: 'HIT', body })
        })
      }

      await changePrice(a, 'cut-off', 12)
      expect(await read(b, path)).toEqual({ status: 200, cache: 'MISS', body: { id: 'cut-off', price: 12 } })
    })

    it.skipIf(!LONG)(
      'is cached again after an outage longer than the attempts a client makes by default',
      { timeout: 150_000 },
      async () => {
        catalog.setDefault({ status: 200, body: { price: 10 } })
        const path = '/products/long-gone'
        const body = { id: 'long-gone', price: 10 }
        expect((await read(a, path)).cache).toBe('MISS')
        expect((await read(b, path)).cache).toBe('HIT')

        const before = relay.refused
        relay.refuse()
        relay.dropConnections()
        try {
          // Bun's client makes 20 attempts by default: past twice that, the two have gone on for longer.
          await vi.waitFor(() => expect(relay.refused - before).toBeGreaterThan(2 * 20), {
            timeout: 120_000,
            interval: 500,
          })
          for (const instance of [a, b]) {
            expect(await read(instance, path)).toEqual({ status: 200, cache: 'MISS', body })
          }
        } finally {
          relay.accept()
        }

        for (const instance of [a, b]) {
          await eventually(async () => {
            expect(await read(instance, path)).toEqual({ status: 200, cache: 'HIT', body })
          })
        }

        // A page first rendered after the outage is stored too, not only read.
        const after = { id: 'long-gone-after', price: 10 }
        expect(await read(a, '/products/long-gone-after')).toEqual({ status: 200, cache: 'MISS', body: after })
        expect(await read(b, '/products/long-gone-after')).toEqual({ status: 200, cache: 'HIT', body: after })
      },
    )
  })
})

interface LockCounts {
  readonly refused: number
  readonly lockTimeouts: number
  readonly notAcquired: number
  readonly arrived: number
}

describe.each(targets)('four storefronts on Bun sharing one lock in $name', ({ name, url, up }) => {
  const ready = required(name, up) && required('bun', HAS_BUN)

  describe.skipIf(!ready)(url, { timeout: 60_000 }, () => {
    const { hostname, port } = new URL(url)
    const prefix = `caffeinejs:cache:storefront-lock:${randomUUID()}:`
    let storeRelay: TCPProxy
    let lockRelay: TCPProxy
    let catalog: Upstream
    let a: Instance
    let b: Instance
    let c: Instance
    let d: Instance

    const start = () =>
      startBun(new URL('./_testdata/storefront_bun.ts', import.meta.url), [
        `redis://127.0.0.1:${storeRelay.port}`,
        prefix,
        catalog.origin,
        `redis://127.0.0.1:${lockRelay.port}`,
        '6s',
        '4s',
      ])

    const instances = () => [a, b, c, d]

    /** How many times the storefronts asked the catalog for `path`. */
    const asked = (path: string) =>
      catalog.arrivals.filter(arrival => arrival.method === 'GET' && arrival.path === path).length

    /**
     * What one instance counted: the times its lock found the key taken, the times it gave up on the lock at
     * `lockTimeout`, the times its lock spent its whole wait, and the product reads that arrived.
     */
    async function counts(instance: Instance): Promise<LockCounts> {
      const res = await fetch(`${instance.origin}/_lock`)
      return (await res.json()) as LockCounts
    }

    const countsOfAll = (fleet: readonly Instance[]) => Promise.all(fleet.map(counts))

    /** How many times each instance's lock found the key taken since `before`. */
    async function refusedSince(fleet: readonly Instance[], before: readonly LockCounts[]): Promise<number[]> {
      const now = await countsOfAll(fleet)
      return now.map((count, i) => count.refused - before[i]!.refused)
    }

    const crowd = (instance: Instance, id: string, size: number) =>
      Promise.all(Array.from({ length: size }, () => read(instance, `/products/${id}`)))

    /** The merchant changes a price through one instance; the catalog answers with it from then on. */
    async function changePrice(instance: Instance, id: string, price: number): Promise<void> {
      catalog.setDefault({ status: 200, body: { price } })
      const res = await fetch(`${instance.origin}/products/${id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ price }),
      })
      expect(res.status).toBe(204)
    }

    beforeAll(async () => {
      storeRelay = await startProxy({ host: hostname, port: Number(port || 6379) })
      lockRelay = await startProxy({ host: hostname, port: Number(port || 6379) })
      catalog = await startUpstream()
      a = await start()
      b = await start()
      c = await start()
      d = await start()
    })

    afterAll(async () => {
      await Promise.all([a, b, c, d].map(instance => instance?.close()))
      await catalog?.close()
      await storeRelay?.close()
      await lockRelay?.close()
    })

    it('asks the catalog once when a crowd arrives on four instances for a product never seen', async () => {
      const id = `new-${randomUUID()}`
      const path = `/prices/${id}`
      const answer = { status: 200, body: { price: 5 } }
      const before = await countsOfAll(instances())
      // The first read on each instance is held until every instance is waiting, so none finds another's page.
      catalog.setDefault('hang')
      const crowds = instances().map(instance => crowd(instance, id, 25))
      const settled = Promise.allSettled(crowds)
      try {
        await eventually(async () => {
          expect(asked(path)).toBe(1)
          const refused = await refusedSince(instances(), before)
          expect(refused.filter(count => count >= 1).length).toBeGreaterThanOrEqual(3)
        })
      } finally {
        catalog.setDefault(answer)
        catalog.releaseHung(answer)
        await settled
      }

      const pages = (await Promise.all(crowds)).flat()
      expect(pages.map(page => page.body)).toEqual(Array(100).fill({ id, price: 5 }))
      expect(pages.filter(page => page.cache === 'MISS')).toHaveLength(1)
      expect(pages.filter(page => page.cache === 'HIT')).toHaveLength(99)
      expect(asked(path)).toBe(1)
    })

    it('asks the catalog once when a crowd arrives after a price change', async () => {
      const id = `repriced-${randomUUID()}`
      const path = `/prices/${id}`
      catalog.setDefault({ status: 200, body: { price: 10 } })
      expect((await read(a, `/products/${id}`)).cache).toBe('MISS')
      expect((await read(b, `/products/${id}`)).cache).toBe('HIT')

      await changePrice(a, id, 12)
      const answer = { status: 200, body: { price: 12 } }
      const askedBefore = asked(path)
      const before = await countsOfAll(instances())
      catalog.setDefault('hang')
      const crowds = instances().map(instance => crowd(instance, id, 25))
      const settled = Promise.allSettled(crowds)
      try {
        await eventually(async () => {
          expect(asked(path) - askedBefore).toBe(1)
          const refused = await refusedSince(instances(), before)
          expect(refused.filter(count => count >= 1).length).toBeGreaterThanOrEqual(3)
        })
      } finally {
        catalog.setDefault(answer)
        catalog.releaseHung(answer)
        await settled
      }

      const pages = (await Promise.all(crowds)).flat()
      expect(pages.map(page => page.body)).toEqual(Array(100).fill({ id, price: 12 }))
      expect(asked(path) - askedBefore).toBe(1)
    })

    it('asks the catalog once when a crowd keeps coming while the page renders', async () => {
      const id = `rendering-${randomUUID()}`
      const path = `/prices/${id}`
      const answer = { status: 200, body: { price: 5 } }
      const before = await countsOfAll(instances())
      catalog.setDefault('hang')
      const firstWave = instances().map(instance => crowd(instance, id, 10))
      const settled = Promise.allSettled(firstWave)
      let secondWave: Promise<Page[]>[] = []
      try {
        await eventually(async () => {
          expect(asked(path)).toBe(1)
          const refused = await refusedSince(instances(), before)
          expect(refused.filter(count => count >= 1).length).toBeGreaterThanOrEqual(3)
        })
        // The second wave reaches every instance while the page still renders: both waves, 20 reads each.
        secondWave = instances().map(instance => crowd(instance, id, 10))
        await eventually(async () => {
          const now = await countsOfAll(instances())
          expect(now.map((count, i) => count.arrived - before[i]!.arrived)).toEqual([20, 20, 20, 20])
        })
      } finally {
        catalog.setDefault(answer)
        catalog.releaseHung(answer)
        await settled
        await Promise.allSettled(secondWave)
      }

      const pages = (await Promise.all([...firstWave, ...secondWave])).flat()
      expect(pages.map(page => page.body)).toEqual(Array(80).fill({ id, price: 5 }))
      expect(asked(path)).toBe(1)
    })

    it('hands the miss to one instance when the render that held the lock fails', async () => {
      const id = `failing-${randomUUID()}`
      const path = `/prices/${id}`
      const others = [b, c, d]
      const before = await countsOfAll(others)
      catalog.setDefault('hang')
      const rendering = read(a, `/products/${id}`)
      let crowds: Promise<Page[]>[] = []
      let settled: Promise<unknown> = Promise.allSettled([rendering])
      try {
        await eventually(async () => expect(asked(path)).toBe(1))
        crowds = others.map(instance => crowd(instance, id, 25))
        settled = Promise.allSettled([rendering, ...crowds])
        await eventually(async () => {
          const refused = await refusedSince(others, before)
          expect(refused.every(count => count >= 1)).toBe(true)
        })
      } finally {
        catalog.setDefault({ status: 200, body: { price: 7 } })
        catalog.releaseHung({ status: 503, body: { error: 'down' } })
        await settled
      }

      expect((await rendering).status).toBe(503)
      const pages = (await Promise.all(crowds)).flat()
      expect(pages.map(page => ({ status: page.status, body: page.body }))).toEqual(
        Array(75).fill({ status: 200, body: { id, price: 7 } }),
      )
      expect(pages.filter(page => page.cache === 'MISS')).toHaveLength(1)
      expect(asked(path)).toBe(2)
    })

    it('costs each other instance at most one call when the instance holding the lock dies', async () => {
      const id = `orphaned-${randomUUID()}`
      const path = `/prices/${id}`
      const others = [b, c, d]
      const before = await countsOfAll(others)
      catalog.setDefault('hang')
      const rendering = Promise.allSettled([read(a, `/products/${id}`)])
      let crowds: Promise<Page[]>[] = []
      let settled: Promise<unknown> = Promise.resolve()
      try {
        await eventually(async () => expect(asked(path)).toBe(1))
        crowds = others.map(instance => crowd(instance, id, 25))
        settled = Promise.allSettled(crowds)
        await eventually(async () => {
          const refused = await refusedSince(others, before)
          expect(refused.every(count => count >= 1)).toBe(true)
        })
        catalog.setDefault({ status: 200, body: { price: 7 } })
        await a.close()
        await settled
      } finally {
        catalog.setDefault({ status: 200, body: { price: 7 } })
        catalog.releaseHung({ status: 200, body: { price: 7 } })
        await rendering
        await settled
        a = await start()
      }

      const pages = (await Promise.all(crowds)).flat()
      const groups = await Promise.all(crowds)
      expect(pages.map(page => page.body)).toEqual(Array(75).fill({ id, price: 7 }))
      for (const group of groups) {
        expect(group.filter(page => page.cache === 'MISS').length).toBeLessThanOrEqual(1)
      }
      expect(asked(path)).toBeGreaterThanOrEqual(2)
      expect(asked(path)).toBeLessThanOrEqual(4)
    })

    it('asks an origin that keeps failing once per instance, one after another', async () => {
      const id = `broken-${randomUUID()}`
      const path = `/prices/${id}`
      const down = { status: 503, body: { error: 'down' } }
      const start = catalog.arrivals.length
      const before = await countsOfAll(instances())
      // Each call is held until the catalog sees it, the first until the three other instances are seen waiting for
      // the lock, then answered 503.
      catalog.setDefault('hang')
      const reads = Promise.all(instances().map(instance => read(instance, `/products/${id}`)))
      const settled = reads.catch(() => undefined)
      try {
        for (let k = 1; k <= 4; k++) {
          await catalog.arrived(start + k)
          if (k === 1) {
            const held = await countsOfAll(instances())
            await eventually(async () => {
              const refused = await refusedSince(instances(), held)
              expect(refused.filter(count => count >= 1)).toHaveLength(3)
            })
          }
          expect(catalog.inFlight).toBe(1)
          expect(asked(path)).toBe(k)
          catalog.releaseHung(down)
        }
      } finally {
        catalog.setDefault(down)
        catalog.releaseHung(down)
        await settled
      }

      const pages = await reads
      expect(pages.map(page => page.status)).toEqual([503, 503, 503, 503])
      expect(asked(path)).toBe(4)
      // Each ran under the lock: none gave up waiting for it and ran without.
      const after = await countsOfAll(instances())
      expect(after.map((count, i) => count.notAcquired - before[i]!.notAcquired)).toEqual([0, 0, 0, 0])
    })

    it('asks the catalog once per instance, as without a lock, when the lock server is gone', async () => {
      const answer = { status: 200, body: { price: 5 } }
      const id = `unlocked-${randomUUID()}`
      const path = `/prices/${id}`
      lockRelay.refuse()
      lockRelay.dropConnections()
      try {
        catalog.setDefault('hang')
        const crowds = instances().map(instance => crowd(instance, id, 25))
        const settled = Promise.allSettled(crowds)
        try {
          await eventually(async () => expect(asked(path)).toBe(4))
        } finally {
          catalog.setDefault(answer)
          catalog.releaseHung(answer)
          await settled
        }

        const pages = (await Promise.all(crowds)).flat()
        expect(pages.map(page => page.body)).toEqual(Array(100).fill({ id, price: 5 }))
        expect(asked(path)).toBe(4)
      } finally {
        lockRelay.accept()
      }

      // An attempt made while the lock clients still reconnect fails, and is retried with a new product.
      await eventually(async () => {
        const next = `locked-again-${randomUUID()}`
        const nextPath = `/prices/${next}`
        const before = await countsOfAll(instances())
        catalog.setDefault('hang')
        const crowds = instances().map(instance => crowd(instance, next, 5))
        const settled = Promise.allSettled(crowds)
        try {
          await vi.waitFor(
            async () => {
              const refused = await refusedSince(instances(), before)
              expect(asked(nextPath) >= 2 || (asked(nextPath) === 1 && refused.filter(n => n >= 1).length >= 3)).toBe(
                true,
              )
            },
            { timeout: 5_000, interval: 100 },
          )
        } finally {
          catalog.setDefault(answer)
          catalog.releaseHung(answer)
          await settled
        }

        expect(asked(nextPath)).toBe(1)
      })
    })

    // Last of the block: the held replies may leave lock keys taken until their leases lapse.
    it('goes on without the lock after lockTimeout when the lock server does not answer', async () => {
      const id = `held-${randomUUID()}`
      const path = `/prices/${id}`
      catalog.setDefault({ status: 200, body: { price: 5 } })
      const before = await countsOfAll(instances())

      lockRelay.hold()
      let pages: Page[]
      try {
        pages = await Promise.all(instances().map(instance => read(instance, `/products/${id}`)))
      } finally {
        lockRelay.release()
      }

      expect(pages.map(page => ({ status: page.status, body: page.body }))).toEqual(
        Array(4).fill({ status: 200, body: { id, price: 5 } }),
      )
      expect(asked(path)).toBe(4)
      const now = await countsOfAll(instances())
      expect(now.map((count, i) => count.lockTimeouts - before[i]!.lockTimeouts)).toEqual([1, 1, 1, 1])
    })
  })
})
