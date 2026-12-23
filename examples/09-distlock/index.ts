import { once } from 'node:events'
import { setInterval } from 'node:timers/promises'

import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { DistLock, DistributedLock, ErrLockLost } from '@caffeinejs/distlock'
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { createClient } from '@redis/client'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379'

const KEY = 'stock:sku-1'
const PAUSED_KEY = 'stock:sku-2'

// --- the store: it refuses a write that carries a lower fencing token than the last one it accepted ---

// Stands in for a database's `UPDATE stock SET qty = $1, fence = $2 WHERE sku = $3 AND fence <= $2`: the comparison
// and the write are one step, so a holder that paused past its lease cannot overwrite a newer holder's write.
class FencedStore {
  readonly #rows = new Map<string, { value: number; fence: number }>()

  read(key: string): number {
    return this.#rows.get(key)?.value ?? 0
  }

  write(key: string, value: number, fence: number): boolean {
    const row = this.#rows.get(key)
    if (row !== undefined && fence < row.fence) {
      return false
    }

    this.#rows.set(key, { value, fence })

    return true
  }
}

// --- one replica: its own Redis client and its own application, as a separate process would have ---

interface Replica {
  readonly name: string
  readonly locks: DistLock
  close(): Promise<void>
}

async function startReplica(name: string): Promise<Replica> {
  // The offline queue is off, so a command fails at once while the server is unreachable instead of waiting for it.
  const client = createClient({ url: REDIS_URL, disableOfflineQueue: true })
  client.on('error', err => console.error(`[${name}] redis error:`, err))

  // `connect()` does not resolve while the server is unreachable. A script that needs Redis waits for it here; an
  // application that must start with Redis down does not await it.
  await client.connect()

  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    DistributedLock(d => d.backend(new RedisLockBackend(client))),
  )

  try {
    await app.bootstrap()
  } catch (err) {
    await client.close()
    throw err
  }

  return {
    name,
    locks: app.container.get(DistLock),
    // The application first: closing it releases the locks it holds, which needs the client.
    async close() {
      try {
        await app.close()
      } finally {
        await client.close()
      }
    },
  }
}

// --- demo 1: a job on a timer, run by one replica per window ---

async function demoOnce(replicas: readonly Replica[]): Promise<void> {
  await Promise.all(
    replicas.map(async replica => {
      let tick = 0
      // Leaving the loop clears the interval.
      for await (const _ of setInterval(1 * Second)) {
        tick += 1
        // The report is held for 1.5 s, so the next tick finds it taken and the one after finds it free.
        const result = await replica.locks.once('reports:hourly', () => 'report', { ttl: 1500 * Millisecond })
        console.log(`[${replica.name}] tick ${tick}: ${result.executed ? 'ran the report' : 'skipped'}`)
        if (tick === 4) {
          break
        }
      }
    }),
  )
}

// --- demo 2: a section one replica at a time ---

async function demoWithLock(replicas: readonly Replica[], store: FencedStore): Promise<void> {
  store.write(KEY, 10, 0)

  await Promise.all(
    replicas.map(async replica => {
      for (let i = 0; i < 5; i++) {
        await replica.locks.withLock(KEY, lock => store.write(KEY, store.read(KEY) - 1, lock.fencingToken))
      }
    }),
  )

  console.log(`${KEY} = ${store.read(KEY)}`)
}

// --- demo 3: a holder whose lease ran out writes after the next holder ---

async function demoPausedHolder(a: Replica, b: Replica, store: FencedStore): Promise<void> {
  store.write(PAUSED_KEY, 10, 0)

  // A takes the key without renewal and goes quiet, as a process paused for longer than its lease would.
  const lock = await a.locks.acquire(PAUSED_KEY, { ttl: 1 * Second, renew: false })
  const seen = store.read(PAUSED_KEY)

  if (!lock.signal.aborted) {
    await once(lock.signal, 'abort')
  }
  const reason = lock.signal.reason
  console.log(`[a] lease lost: ${reason instanceof ErrLockLost ? reason.reason : String(reason)}`)

  // B takes the key and writes with a higher token.
  const fresh = await b.locks.withLock(PAUSED_KEY, held => ({
    fencingToken: held.fencingToken,
    written: store.write(PAUSED_KEY, seen - 1, held.fencingToken),
  }))
  console.log(`[b] wrote with token ${fresh.fencingToken}: ${fresh.written}`)

  // A resumes and writes what it read before it paused: the store refuses it.
  const written = store.write(PAUSED_KEY, seen - 1, lock.fencingToken)
  console.log(`[a] wrote with token ${lock.fencingToken}: ${written}${written ? '' : ' (refused)'}`)

  await lock.release()
}

// --- main ---

async function main(): Promise<void> {
  const replicas: Replica[] = []

  try {
    for (const name of ['a', 'b']) {
      replicas.push(await startReplica(name))
    }

    const [a, b] = replicas as [Replica, Replica]
    const store = new FencedStore()

    console.log('--- once: a job on a timer ---')
    await demoOnce(replicas)

    console.log('--- withLock: one replica at a time ---')
    await demoWithLock(replicas, store)

    console.log('--- a paused holder: the store refuses its stale write ---')
    await demoPausedHolder(a, b, store)
  } finally {
    const closed = await Promise.allSettled(replicas.map(replica => replica.close()))
    for (const result of closed) {
      if (result.status === 'rejected') {
        console.error(result.reason)
      }
    }
  }
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
