import { Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { Agent, interceptors, request } from 'undici'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import { HTTPCaching, type CacheControlOptions, type CacheStaleIfErrorEvent } from '../index.js'

// What a cache between the client and this server does with the answers, judged by a cache that is not ours.
const ttl = 60 * Second

let closeAll: (() => Promise<unknown>) | undefined

afterEach(async () => {
  vi.useRealTimers()
  await closeAll?.()
  closeAll = undefined
})

// `type: 'shared'` is a proxy, `'private'` a browser. `arrivals` holds the `If-None-Match` of each request the cache in
// front did not answer itself, the handler's runs count apart.
async function start(type: 'shared' | 'private', options: CacheControlOptions) {
  const state = { runs: 0, failing: false }
  const arrivals: (string | undefined)[] = []
  const rescues: CacheStaleIfErrorEvent[] = []
  const router = new Router('')
  router
    .get('/data')
    .config({ cache: options })
    .handler(ctx => {
      state.runs++
      if (state.failing) {
        ctx.status(500)
        return { error: 'down' }
      }
      return { n: state.runs }
    })

  const app = createWebApplication({ adapter: node() })
    .onRequest(ctx => {
      arrivals.push(ctx.req.header('if-none-match'))
    })
    .use(
      HTTPCaching(b =>
        b.store(new MemoryHTTPCacheStore()).observer({ onStaleIfError: event => void rescues.push(event) }),
      ),
    )
    .mount(router)
  const { address } = await app.run({ port: 0, host: '127.0.0.1' })
  const dispatcher = new Agent().compose(interceptors.cache({ type }))
  closeAll = async () => {
    await dispatcher.close()
    await app.close()
  }

  // Each answer is read whole before the next request, so the cache in front has stored it by then.
  async function get(headers: Record<string, string> = {}) {
    const res = await request(`http://127.0.0.1:${address.port}/data`, { dispatcher, headers })
    const body = await res.body.text()

    return {
      status: res.statusCode,
      xCache: res.headers['x-cache'],
      cacheControl: String(res.headers['cache-control']).split(', '),
      etag: res.headers.etag,
      body,
    }
  }

  return { state, arrivals, rescues, get }
}

describe('a proxy in front of a route that stores for identified clients', () => {
  // RFC 9111 §3, §5.2.2.7: a shared cache must not store a response marked `private`. §3.5: `must-revalidate` and
  // `s-maxage` would let it reuse an answer to a request with `Authorization`, so `private` must win over them.
  it.each([
    { name: 'alone', extra: {} },
    { name: 'with mustRevalidate', extra: { mustRevalidate: true } },
    { name: 'with sharedMaxAge', extra: { sharedMaxAge: 60 * Second } },
    { name: 'with noCache', extra: { noCache: true } },
    { name: 'with staleIfError', extra: { staleIfError: 300 * Second } },
    { name: 'with privacy: private', extra: { privacy: 'private' as const } },
  ])('never keeps an answer stored for identified clients, $name', async ({ extra }) => {
    const { state, arrivals, get } = await start('shared', { ttl, storeIdentified: true, ...extra })

    const alice = await get({ authorization: 'Bearer alice' })
    const bob = await get({ authorization: 'Bearer bob' })

    // A proxy also leaves out an answer to `Authorization` that says neither `public` nor `private`.
    expect(alice.cacheControl).toContain('private')
    expect(alice.cacheControl).not.toContain('public')
    expect(arrivals).toHaveLength(2)
    expect(state.runs).toBe(1)
    expect(bob.xCache).toBe('HIT')
  })

  // RFC 9111 §5.2.2.7: the answer an anonymous client filled is replayed to a signed-in one with the header it was
  // stored with, which must not say `public`.
  it('never keeps one an anonymous client filled either', async () => {
    const { state, arrivals, get } = await start('shared', { ttl, storeIdentified: true })

    await get()
    const alice = await get({ authorization: 'Bearer alice' })

    expect(arrivals).toHaveLength(2)
    expect(state.runs).toBe(1)
    expect(alice.xCache).toBe('HIT')
  })

  // RFC 9111 §3.5: `public` lets a shared cache reuse an answer to `Authorization`. This is the control: it proves the
  // proxy does cache, so the two tests above fail for the header and not for a proxy that never stores.
  it.each([
    { name: 'by default', extra: {} },
    { name: 'with storeIdentified', extra: { storeIdentified: true } },
  ])('does keep the answer of a public route, $name', async ({ extra }) => {
    const { arrivals, get } = await start('shared', { ttl, privacy: 'public', ...extra })

    const alice = await get({ authorization: 'Bearer alice' })
    const bob = await get({ authorization: 'Bearer bob' })

    expect(alice.cacheControl).toContain('public')
    expect(arrivals).toHaveLength(1)
    expect(bob.body).toBe(alice.body)
  })
})

describe('a cache in front of a noCache route', () => {
  // RFC 9111 §5.2.2.4: a `no-cache` answer is not reused without asking the origin. The origin answers from its own
  // store, through an outage too, because `noCache` is for the caches downstream.
  it.each(['shared', 'private'] as const)(
    'never reuses an answer without asking this server, which answers from its store, a %s cache',
    async type => {
      const { state, arrivals, rescues, get } = await start(type, { ttl, noCache: true, staleIfError: 300 * Second })
      vi.useFakeTimers({ toFake: ['Date'] })

      const first = await get()
      await get()

      expect(arrivals).toHaveLength(2)
      expect(state.runs).toBe(1)
      expect(first.etag).toBeTypeOf('string')
      expect(arrivals).toEqual([undefined, first.etag])

      vi.setSystemTime(Date.now() + 100_000)
      state.failing = true
      const outage = await get()

      expect(arrivals).toHaveLength(3)
      expect(outage.status).toBe(200)
      expect(outage.body).toBe(first.body)
      expect(rescues).toHaveLength(1)
    },
  )
})
