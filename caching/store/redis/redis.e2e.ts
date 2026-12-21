import { randomUUID } from 'node:crypto'
import { connect as dial } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'

import { CaffeineIoC } from '@caffeinejs/di'
import { Router, createWebApplication } from '@caffeinejs/http'
/**
 * The Redis stores of the HTTP cache against real servers: Redis and Valkey, each as one server and as a cluster. The
 * cluster rows are what prove the store never names keys from two slots — a one-node cluster still answers CROSSSLOT.
 *
 *   make redis-up && npx vitest run --config test/e2e/vitest.config.ts redis.e2e
 *
 * Under Bun (`npm run test:e2e:bun`) it is `BunRedisHTTPCacheStore`, whose client knows no cluster, and elsewhere
 * `RedisHTTPCacheStore`.
 *
 * It lives beside the store, not under `test/e2e`, so it can run the contract every `HTTPCacheStore` passes; the
 * e2e Vitest project picks up every `*.e2e.ts` in the repository.
 */
import { Second } from '@caffeinejs/std/duration'
import { createClient, createCluster } from '@redis/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { HTTPCaching } from '../../http/index.js'
import type { HTTPCacheStore } from '../../http/store.js'
import { describeHTTPCacheStoreContract, versionsOf } from '../../http/store.testkit.js'
import { BunRedisHTTPCacheStore } from '../redisbun/index.js'
import { RedisHTTPCacheStore, type RedisHTTPCacheClient, type RedisHTTPCacheStoreOptions } from './index.js'

// Copies of `test/e2e/internal`'s two helpers: this spec is inside the package's check project, which takes no
// file from outside the package.
function reachable(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url)

  return new Promise(resolve => {
    const socket = dial({ host: hostname, port: Number(port || 6379), timeout: 2000 })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }

    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

// A server that is down skips its row — except under `CAFFEINE_E2E_STRICT=1`, as CI runs, where it fails it.
function required(service: string, up: boolean): boolean {
  if (!up && process.env.CAFFEINE_E2E_STRICT === '1') {
    throw new Error(`Cannot run e2e: "${service}" is not reachable`)
  }

  return up
}

type AnyClient = RedisHTTPCacheClient | Bun.RedisClient

interface Connected {
  connect(): Promise<unknown>
  close(): Promise<unknown> | void
}

type Connection = AnyClient & Connected

interface Server {
  name: string
  url: string
  connect: (url: string) => Connection
}

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const VALKEY_URL = process.env.VALKEY_URL ?? 'redis://127.0.0.1:6380'

const onBun = 'Bun' in globalThis

const bunClient = (url: string): Connection => new Bun.RedisClient(url)

function storeOn(client: AnyClient, options: RedisHTTPCacheStoreOptions): HTTPCacheStore {
  return 'withTypeMapping' in client
    ? new RedisHTTPCacheStore(client, options)
    : new BunRedisHTTPCacheStore(client, options)
}

const BUN_SERVERS: Server[] = [
  { name: 'Redis, Bun client', url: REDIS_URL, connect: bunClient },
  { name: 'Valkey, Bun client', url: VALKEY_URL, connect: bunClient },
]

const NODE_SERVERS: Server[] = [
  { name: 'Redis', url: REDIS_URL, connect: url => createClient({ url }) },
  { name: 'Valkey', url: VALKEY_URL, connect: url => createClient({ url }) },
  {
    name: 'Redis cluster',
    url: process.env.REDIS_CLUSTER_URL ?? 'redis://127.0.0.1:6381',
    connect: url => createCluster({ rootNodes: [{ url }] }),
  },
  {
    name: 'Valkey cluster',
    url: process.env.VALKEY_CLUSTER_URL ?? 'redis://127.0.0.1:6382',
    connect: url => createCluster({ rootNodes: [{ url }] }),
  },
]

// Every server the suite runs against. Adding a server is adding a row; the cases below run once per row.
const SERVERS = onBun ? BUN_SERVERS : NODE_SERVERS

// Probed once, up front, so a row whose server is down skips on its own and the others still run.
const targets = await Promise.all(SERVERS.map(async server => ({ ...server, up: await reachable(server.url) })))

const FORBIDDEN = [
  'scan',
  'scanIterator',
  'keys',
  'flushDb',
  'flushAll',
  'mGet',
  'mSet',
  'del',
  'eval',
  'evalSha',
  'multi',
]

/** Hands the store its commands through a recorder, so a test can say what went to the server and what never did. */
function recording(client: AnyClient): { client: AnyClient; sent: { command: string; key: unknown }[] } {
  const sent: { command: string; key: unknown }[] = []

  // A view bound to a signal is a view like any other: what it sends is recorded the same way.
  const record = <T extends object>(view: T): T =>
    new Proxy(view as Record<string, (...args: unknown[]) => unknown>, {
      get(target, property: string) {
        const member = target[property]
        if (typeof member !== 'function') {
          return member
        }
        if (property === 'withAbortSignal') {
          return (signal: AbortSignal) => record(member.call(target, signal) as object)
        }

        return (...args: unknown[]) => {
          sent.push({ command: property, key: args[0] })
          return member.apply(target, args)
        }
      },
    }) as unknown as T

  if (!('withTypeMapping' in client)) {
    return { client: record(client), sent }
  }

  const wrapped: RedisHTTPCacheClient = {
    withTypeMapping: mapping => record(client.withTypeMapping(mapping)),
    withCommandOptions: options => record(client.withCommandOptions(options)),
  }

  return { client: wrapped, sent }
}

const httpEntry = (payload: string | Buffer) => ({ payload, statusCode: 200, headers: {} })

describe.each(targets)('HTTP cache store over $name', ({ name, url, up, connect }) => {
  if (!up) {
    it('is skipped, its server being down', () => {
      expect(required(name, up)).toBe(false)
    })
  }

  describe.skipIf(!up)('against a live server', () => {
    let client: Connection
    const sent: { command: string; key: unknown }[] = []

    const newStore = () => {
      const recorded = recording(client)
      const prefix = `caffeinejs:cache:e2e:${randomUUID()}:`

      return { store: storeOn(recorded.client, { prefix }), sent: recorded.sent, prefix }
    }

    beforeAll(async () => {
      client = connect(url)
      await client.connect()
    })

    afterAll(async () => {
      await client?.close()
    })

    // An entry lapses on the server's clock, which no test can move: the contract waits it out.
    describeHTTPCacheStoreContract(
      name,
      () => {
        const created = newStore()
        // Shared with the last case below, which reads back everything the contract made the store send.
        created.sent.push = (...items) => sent.push(...items)
        return created.store
      },
      ms => sleep(ms),
    )

    // Evicted once first, so that the concurrent puts share a marker that exists.
    it('evicts a tag with one SET, whatever it covers', async () => {
      const { store, sent: commands } = newStore()
      await store.evictByTag('pets')
      const versions = await versionsOf(store, 'pets')
      await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          store.put(`/pets/${i}`, httpEntry(`pet ${i}`), { ttl: 60 * Second, tags: versions }),
        ),
      )
      expect((await store.get('/pets/0', { tags: ['pets'] })).entry?.payload).toBe('pet 0')
      expect((await store.get('/pets/49')).entry?.payload).toBe('pet 49')
      commands.length = 0

      await store.evictByTag('pets')

      expect(commands.map(item => item.command)).toEqual(['set'])
      expect((await store.get('/pets/0', { tags: ['pets'] })).entry).toBeUndefined()
      expect((await store.get('/pets/49')).entry).toBeUndefined()
    })

    // Two application instances share the server, not the process: one evicting a tag is a miss on the other.
    it('lets one instance evict what another instance reads', async () => {
      const prefix = `caffeinejs:cache:e2e:${randomUUID()}:`
      const writer = storeOn(client, { prefix })
      const reader = storeOn(client, { prefix })
      const stranger = storeOn(client, { prefix: `${prefix}other:` })

      await writer.put('k', httpEntry('shared'), { ttl: 60 * Second, tags: await versionsOf(writer, 'pets') })
      await stranger.put('k', httpEntry('theirs'), { ttl: 60 * Second, tags: await versionsOf(stranger, 'pets') })
      expect((await reader.get('k', { tags: ['pets'] })).entry?.payload).toBe('shared')

      await writer.evictByTag('pets')

      expect((await reader.get('k', { tags: ['pets'] })).entry).toBeUndefined()
      expect((await stranger.get('k', { tags: ['pets'] })).entry?.payload).toBe('theirs')
    })

    // Responses that read a tag before it had a marker compete to create it: the ones that lose record the winner's.
    it('stores every entry put at once under a tag that had no marker, and evicts them all', async () => {
      const { store } = newStore()
      const keys = Array.from({ length: 20 }, (_, i) => `/crowd/${i}`)
      const versions = await versionsOf(store, 'crowd')
      expect(versions.get('crowd')).toBeUndefined()

      await Promise.all(keys.map(key => store.put(key, httpEntry(key), { ttl: 60 * Second, tags: versions })))

      expect((await Promise.all(keys.map(key => store.get(key)))).map(read => read.entry?.payload)).toEqual(keys)

      await store.evictByTag('crowd')
      expect((await Promise.all(keys.map(key => store.get(key)))).map(read => read.entry)).toEqual(
        Array(20).fill(undefined),
      )
    })

    // An application may run on Node.js and on Bun at once, over one server and one prefix. Both clients run under Bun.
    it.runIf(onBun)('shares entries and evictions between the store on node-redis and the one on Bun', async () => {
      const nodeClient = createClient({ url })
      await nodeClient.connect()

      try {
        const prefix = `caffeinejs:cache:e2e:${randomUUID()}:`
        const onNodeRedis = storeOn(nodeClient, { prefix })
        const onBunRedis = storeOn(client, { prefix })
        const payload = Buffer.from([0x00, 0x0a, 0xff, 0x7b])

        for (const [writer, reader] of [
          [onNodeRedis, onBunRedis],
          [onBunRedis, onNodeRedis],
        ]) {
          await writer.put('k', httpEntry(payload), { ttl: 60 * Second, tags: await versionsOf(writer, 'pets') })
          expect((await reader.get('k', { tags: ['pets'] })).entry).toEqual(httpEntry(payload))

          await reader.evictByTag('pets')
          expect((await writer.get('k')).entry).toBeUndefined()
        }
      } finally {
        await nodeClient.close()
      }
    })

    // Keys carry no hash tag and scatter over the slots, an entry's tag markers included: a call's commands must
    // still go through, which they only do when no command names two of them. The tags are evicted once first, so
    // that the concurrent puts share markers that exist.
    it('reads, writes and evicts entries whose keys fall in different slots', async () => {
      const { store } = newStore()
      const keys = Array.from({ length: 40 }, (_, i) => `/scattered/${i}`)
      await store.evictByTag(['scattered', ...keys])

      await Promise.all(
        keys.map(async key =>
          store.put(key, httpEntry(key), { ttl: 60 * Second, tags: await versionsOf(store, 'scattered', key) }),
        ),
      )
      expect(
        (await Promise.all(keys.map(key => store.get(key, { tags: ['scattered', key] })))).map(r => r.entry?.payload),
      ).toEqual(keys)

      await store.evictByTag(keys.slice(0, 20))
      expect(
        (await Promise.all(keys.map(key => store.get(key)))).filter(read => read.entry !== undefined),
      ).toHaveLength(20)

      await store.evictByTag('scattered')
      expect((await Promise.all(keys.map(key => store.get(key)))).every(read => read.entry === undefined)).toBe(true)
    })

    it('sends nothing for a call whose signal is already aborted', async () => {
      const { store, sent: commands } = newStore()
      await store.put('k', httpEntry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      commands.length = 0
      const signal = AbortSignal.abort()

      await expect(store.get('k', { tags: ['pets'], signal })).rejects.toThrow()
      await expect(store.put('k', httpEntry('w'), { ttl: 60 * Second, signal })).rejects.toThrow()
      await expect(store.evictByTag('pets', { signal })).rejects.toThrow()

      expect(commands).toEqual([])
      expect((await store.get('k', { tags: ['pets'] })).entry?.payload).toBe('v')
    })

    // Its marker is already on its way when the signal aborts: the entry is the command that must not follow.
    it('stores nothing for a put aborted before its entry is written', async () => {
      const { store } = newStore()
      const versions = await versionsOf(store, 'pets')
      const controller = new AbortController()

      const putting = store.put('k', httpEntry('v'), {
        ttl: 60 * Second,
        tags: versions,
        signal: controller.signal,
      })
      controller.abort()

      await expect(putting).rejects.toThrow()
      expect((await store.get('k')).entry).toBeUndefined()
    })

    // The read does not name the entry's tag, so its marker is a second command, which must not follow the abort.
    it('reads nothing more for a get aborted while its entry is on its way', async () => {
      const { store, sent: commands, prefix } = newStore()
      await store.put('k', httpEntry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      commands.length = 0
      const controller = new AbortController()

      const getting = store.get('k', { signal: controller.signal })
      controller.abort()

      await expect(getting).rejects.toThrow()
      expect(commands.map(item => item.key)).toEqual([`${prefix}e:k`])
    })

    // The marker a put creates is the one command that carries both an expiry and a condition.
    it('lets the marker a put created lapse after tagTtl, and the entry with it', async () => {
      const store = storeOn(client, {
        prefix: `caffeinejs:cache:e2e:${randomUUID()}:`,
        tagTtl: 1 * Second,
      })
      await store.put('k', httpEntry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      expect((await store.get('k', { tags: ['pets'] })).entry?.payload).toBe('v')

      await sleep(1.2 * Second)

      const read = await store.get('k', { tags: ['pets'] })
      expect(read.versions.get('pets')).toBeUndefined()
      expect(read.entry).toBeUndefined()
    })

    it('backs the HTTP cache: a miss, a hit with the same response, a miss again once the tag is evicted', async () => {
      const { store } = newStore()
      let calls = 0

      const pets = new Router('/pets')
      pets
        .get('/')
        .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
        .handler(() => ({ calls: ++calls }))
      pets
        .post('/')
        .config({ cacheInvalidate: { tags: ['pets'] } })
        .handler(() => ({ created: true }))

      const app = createWebApplication({ container: new CaffeineIoC({ decorators: false }) })
        .use(HTTPCaching(b => b.store(store)))
        .mount(pets)
      await app.bootstrap()

      try {
        const miss = await app.request('/pets')
        const hit = await app.request('/pets')
        expect(miss.headers.get('x-cache')).toBe('MISS')
        expect(hit.headers.get('x-cache')).toBe('HIT')
        expect(await hit.json()).toEqual({ calls: 1 })
        expect(hit.headers.get('content-type')).toBe(miss.headers.get('content-type'))

        await app.request('/pets', { method: 'POST' })

        const after = await app.request('/pets')
        expect(after.headers.get('x-cache')).toBe('MISS')
        expect(await after.json()).toEqual({ calls: 2 })
      } finally {
        await app.close()
      }
    })

    // Last on purpose: it reads back what every case of the contract made the store send.
    it('never walked the keyspace, flushed, ran a script, or named two keys in one command', () => {
      expect(sent.length).toBeGreaterThan(0)
      expect(sent.filter(item => FORBIDDEN.includes(item.command))).toEqual([])
      // Each of these was handed one key, never a list of them, so nothing the store sent could cross a slot.
      expect(new Set(sent.map(item => item.command))).toEqual(
        new Set(onBun ? ['getBuffer', 'get', 'set'] : ['get', 'set']),
      )
      expect(sent.filter(item => typeof item.key !== 'string')).toEqual([])
    })
  })
})
