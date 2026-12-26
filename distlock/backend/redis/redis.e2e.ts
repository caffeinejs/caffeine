/**
 * The Redis lock backends against real servers: Redis and Valkey, one server each. It runs the fencing token contract
 * every backend passes, and reads the counter the backend keeps on the server.
 *
 *   make redis-up && npx vitest run --config test/e2e/vitest.config.ts distlock
 *
 * Under Bun (`npm run test:e2e:bun`) it is `BunRedisLockBackend` on Bun's own client, and elsewhere
 * `RedisLockBackend`.
 *
 * It lives beside the backend, not under `test/e2e`, so it can run the contract: `test/e2e` takes nothing from the
 * package's testkit. The e2e Vitest project picks up every `*.e2e.ts` in the repository.
 */
import { randomUUID } from 'node:crypto'
import { connect as dial } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'

import { Second } from '@caffeinejs/std/duration'
import { createClient } from '@redis/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { DistLockBackend } from '../../backend.js'
import { distLockBackendContract } from '../../testing/index.js'
import { BunRedisLockBackend } from '../redisbun/index.js'
import { RedisLockBackend, type RedisLockBackendOptions, type RedisLockClient } from './index.js'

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

type LockClient = RedisLockClient | Bun.RedisClient

type Connection = LockClient & { close(): Promise<unknown> | void }

function backendOn(client: LockClient, options?: RedisLockBackendOptions): DistLockBackend {
  return 'send' in client ? new BunRedisLockBackend(client, options) : new RedisLockBackend(client, options)
}

// Every server the suite runs against. Adding a server is adding a row; the cases below run once per row.
const SERVERS = [
  { name: 'Redis', url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  { name: 'Valkey', url: process.env.VALKEY_URL ?? 'redis://127.0.0.1:6380' },
]

// Probed once, up front, so a row whose server is down skips on its own and the others still run.
const targets = await Promise.all(
  SERVERS.map(async server => ({ ...server, up: required(server.name, await reachable(server.url)) })),
)

// Prefixes are unique per run, so a rerun never meets a counter a previous one left behind.
const RUN = randomUUID()

// The client the backend runs on: Bun's own under Bun, node-redis elsewhere.
async function connectedLockClient(url: string): Promise<Connection> {
  if (!('Bun' in globalThis)) {
    const client = createClient({ url })
    await client.connect()
    return client
  }

  const client = new Bun.RedisClient(url)
  await client.connect()
  return client
}

describe.each(targets)('distlock backend over $name', ({ name, url, up }) => {
  describe.skipIf(!up)('backend', () => {
    let admin: ReturnType<typeof createClient>
    let client: Connection

    beforeAll(async () => {
      admin = createClient({ url })
      await admin.connect()
      client = await connectedLockClient(url)
    })

    afterAll(async () => {
      await Promise.all([admin, client].map(async connection => connection?.close()))
    })

    for (const c of distLockBackendContract(() => ({ backend: backendOn(client), elapse: d => sleep(d) }))) {
      it(c.name, () => c.run())
    }

    it('draws the fencing token of every key from the one counter under the prefix', async () => {
      const prefix = `caffeine:distlock:e2e:${RUN}:${name}:`
      const backend = backendOn(client, { prefix })

      const a = (await backend.tryAcquire('a', 5 * Second))!
      const b = (await backend.tryAcquire('b', 5 * Second))!

      expect(a.fencingToken).toBe(1)
      expect(b.fencingToken).toBe(2)
      expect(await admin.get(`${prefix}f`)).toBe('2')

      await backend.release(a)
      await backend.release(b)

      expect(await admin.get(`${prefix}f`)).toBe('2')
      expect(await admin.pTTL(`${prefix}f`)).toBe(-1)

      await admin.del(`${prefix}f`)
    })

    it('keeps the name of the holder in the key', async () => {
      const prefix = `caffeine:distlock:e2e:${RUN}:${name}:holder:`
      const backend = backendOn(client, { prefix, holderName: () => 'büro 7' })

      const lease = (await backend.tryAcquire('k', 5 * Second))!

      expect(await admin.get(`${prefix}k:k`)).toBe(lease.holderID)
      expect(lease.holderID.startsWith('b-ro-7:')).toBe(true)
      expect(await backend.extend(lease, 5 * Second)).toBeTypeOf('number')
      expect(await backend.release(lease)).toBe(true)

      await admin.del(`${prefix}f`)
    })
  })
})
