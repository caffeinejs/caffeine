import { randomBytes, randomUUID } from 'node:crypto'
import { connect as dial } from 'node:net'

import { Second } from '@caffeinejs/std/duration'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { IdempotencyService } from '../../idempotency.js'
import { idempotencyStoreContract, type IdempotencyStoreHarness } from '../../testing/testing.js'
import { PostgresIdempotencyStore } from './postgres.js'

// Copies of `test/e2e/internal`'s helpers: this spec is inside the package's check project, which takes no file
// from outside the package.
const POSTGRES_URL = process.env.POSTGRES_URL ?? 'postgres://caffeine@127.0.0.1:5432/caffeine'

function reachable(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url)

  return new Promise(resolve => {
    const socket = dial({ host: hostname, port: Number(port || 5432), timeout: 2000 })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }

    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

// A server that is down skips the spec — except under `CAFFEINE_E2E_STRICT=1`, as CI runs, where it fails it.
function required(service: string, up: boolean): boolean {
  if (!up && process.env.CAFFEINE_E2E_STRICT === '1') {
    throw new Error(`Cannot run e2e: "${service}" is not reachable`)
  }

  return up
}

const up = required('postgres', await reachable(POSTGRES_URL))

const tableName = (): string => `idem_${randomBytes(6).toString('hex')}`
const newKey = (): string => randomBytes(32).toString('hex')

describe.skipIf(!up)('PostgresIdempotencyStore on PostgreSQL', { timeout: 60_000 }, () => {
  let pool: pg.Pool

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 20 })
  })

  afterAll(async () => {
    await pool.end()
  })

  async function table(): Promise<{ name: string; store: PostgresIdempotencyStore; drop(): Promise<void> }> {
    const name = tableName()
    for (const statement of PostgresIdempotencyStore.schema(name)) {
      await pool.query(statement)
    }

    return {
      name,
      store: new PostgresIdempotencyStore(pool, { table: name }),
      drop: async () => {
        await pool.query(`DROP TABLE IF EXISTS ${name}`)
        await pool.query(`DROP FUNCTION IF EXISTS ${name}_visible()`)
      },
    }
  }

  async function elapse(name: string, d: number): Promise<void> {
    await pool.query(`UPDATE ${name} SET expires_at = expires_at - $1::double precision * interval '1 millisecond'`, [
      d,
    ])
  }

  async function harness(): Promise<IdempotencyStoreHarness> {
    const t = await table()
    return {
      store: t.store,
      elapse: d => elapse(t.name, d),
      async transaction(fn) {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const result = await fn(client)
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      },
      close: () => t.drop(),
    }
  }

  describe('store contract', () => {
    for (const c of idempotencyStoreContract(harness, { concurrency: 32 })) {
      it(c.name, () => c.run())
    }
  })

  it('gives exactly one of 32 concurrent acquires across connections the lease', async () => {
    const t = await table()
    try {
      const key = newKey()
      const results = await Promise.all(
        Array.from({ length: 32 }, () =>
          t.store.acquire({ key, owner: randomUUID(), fingerprint: 'f', lockTTL: 30 * Second }),
        ),
      )

      expect(results.filter(r => r.state === 'acquired')).toHaveLength(1)
      expect(results.filter(r => r.state === 'in-flight')).toHaveLength(31)
    } finally {
      await t.drop()
    }
  })

  /** Runs `fn` on a client inside `BEGIN`, rolled back afterwards unless `fn` ended the transaction itself. */
  async function inTransaction(
    on: pg.Pool,
    fn: (client: pg.PoolClient, end: (how: 'COMMIT' | 'ROLLBACK') => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const client = await on.connect()
    let open = true
    try {
      await client.query('BEGIN')
      await fn(client, async how => {
        await client.query(how)
        open = false
      })
    } finally {
      if (open) {
        await client.query('ROLLBACK')
      }
      client.release()
    }
  }

  /** Resolves once a statement on `name` waits on a lock; rejects after ten seconds without one. */
  async function blockedOn(name: string): Promise<void> {
    const deadline = performance.now() + 10 * Second
    while (performance.now() < deadline) {
      const waiting = await pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [name],
      )
      if (waiting.rows.length > 0) {
        return
      }

      await new Promise(resolve => setTimeout(resolve, 20))
    }

    throw new Error(`no statement on "${name}" waited on a lock`)
  }

  // A claim that waited on the row lock held a connection for as long as the caller's transaction stayed open, after
  // its own caller had given up: duplicates of one slow payment could fill the pool.
  for (const end of ['COMMIT', 'ROLLBACK'] as const) {
    it(`answers a claim at once while a completion holds the record in an open transaction, then sees its ${end}`, async () => {
      const t = await table()
      try {
        const lease = { key: newKey(), owner: randomUUID() }
        await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
        await inTransaction(pool, async (client, close) => {
          expect(await t.store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: client })).toBe(true)
          const started = performance.now()

          const found = await t.store.acquire({
            key: lease.key,
            owner: randomUUID(),
            fingerprint: 'f',
            lockTTL: 30 * Second,
          })

          expect(found.state).toBe('in-flight')
          expect(performance.now() - started).toBeLessThan(1000)
          await close(end)
        })

        if (end === 'ROLLBACK') {
          await elapse(t.name, 31 * Second)
        }
        const after = await t.store.acquire({
          key: lease.key,
          owner: randomUUID(),
          fingerprint: 'f',
          lockTTL: 30 * Second,
        })
        expect(after.state).toBe(end === 'COMMIT' ? 'completed' : 'acquired')
      } finally {
        await t.drop()
      }
    })
  }

  // A library may wrap the driver's error, as Drizzle and Prisma do: a locked record must not be told by an error code.
  it('answers a claim in flight while a transaction holds the record, through a client that wraps every error', async () => {
    const t = await table()
    const store = new PostgresIdempotencyStore(
      {
        async query(text, values) {
          try {
            return await pool.query(text, values)
          } catch (error) {
            throw new Error('Failed query', { cause: error })
          }
        },
      },
      { table: t.name },
    )
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await inTransaction(pool, async client => {
        expect(await store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: client })).toBe(true)

        const found = await store.acquire({
          key: lease.key,
          owner: randomUUID(),
          fingerprint: 'f',
          lockTTL: 30 * Second,
        })

        expect(found).toEqual({ state: 'in-flight', fingerprint: 'f' })
      })
    } finally {
      await t.drop()
    }
  })

  // A completion cut at storeTimeout keeps running in the server, and the next heartbeat repeats it: the repeat waits on
  // the first write's row lock, then must find what that write committed.
  it('answers true to the owner repeating a complete that waited on its first write, and keeps that outcome', async () => {
    const t = await table()
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      let repeated: Promise<boolean> | undefined
      await inTransaction(pool, async (client, close) => {
        expect(await t.store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: client })).toBe(true)

        repeated = t.store.complete(lease, new Uint8Array([8]), 60 * Second)
        await blockedOn(t.name)
        await close('COMMIT')
      })

      expect(await repeated).toBe(true)
      const found = await t.store.acquire({ ...lease, owner: randomUUID(), fingerprint: 'f', lockTTL: 30 * Second })
      expect(found.state === 'completed' && [...found.outcome]).toEqual([7])
    } finally {
      await t.drop()
    }
  })

  // The heartbeat stops once a completion is inside the caller's transaction: a transaction open past lockTTL leaves a
  // lapsed lease under the lock, which no live-record read finds.
  it('answers in-flight, never fails, while a transaction holds a completion whose lease has lapsed', async () => {
    const t = await table()
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await elapse(t.name, 31 * Second)
      await inTransaction(pool, async client => {
        expect(await t.store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: client })).toBe(true)

        const found = await t.store.acquire({
          key: lease.key,
          owner: randomUUID(),
          fingerprint: 'f',
          lockTTL: 30 * Second,
        })

        expect(found).toEqual({ state: 'in-flight', fingerprint: 'f' })
      })
    } finally {
      await t.drop()
    }
  })

  // An expired record that prune or a takeover holds is dead: its fingerprint must not refuse a new call as key reuse.
  it("answers a claim on an expired record another transaction holds as in flight under the claim's fingerprint", async () => {
    const t = await table()
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await t.store.complete(lease, new Uint8Array([7]), 60 * Second)
      await elapse(t.name, 61 * Second)
      await inTransaction(pool, async client => {
        await client.query(`SELECT 1 FROM ${t.name} WHERE key = $1 FOR UPDATE`, [lease.key])

        const found = await t.store.acquire({
          key: lease.key,
          owner: randomUUID(),
          fingerprint: 'g',
          lockTTL: 30 * Second,
        })

        expect(found).toEqual({ state: 'in-flight', fingerprint: 'g' })
      })
    } finally {
      await t.drop()
    }
  })

  // Dated when the statement ran, a record whose transaction stayed open past its ttl was already expired when it
  // became visible: the first claim after the commit took the key and ran the payment again.
  it('keeps a completed record for its whole ttl from the commit, however long the transaction stayed open', async () => {
    const t = await table()
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await inTransaction(pool, async (client, close) => {
        expect(await t.store.complete(lease, new Uint8Array([7]), 2 * Second, { transaction: client })).toBe(true)
        // As if the transaction had stayed open 3 s: the date the statement wrote is behind the ttl.
        await client.query(`UPDATE ${t.name} SET expires_at = expires_at - interval '3 seconds' WHERE key = $1`, [
          lease.key,
        ])
        await close('COMMIT')
      })

      const found = await t.store.acquire({
        key: lease.key,
        owner: randomUUID(),
        fingerprint: 'f',
        lockTTL: 30 * Second,
      })

      expect(found.state).toBe('completed')
    } finally {
      await t.drop()
    }
  })

  it('leaves unrelated keys a connection while duplicates of a key held in a transaction are answered', async () => {
    const t = await table()
    const small = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 })
    const store = new PostgresIdempotencyStore(small, { table: t.name })
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await inTransaction(small, async client => {
        expect(await store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: client })).toBe(true)

        const duplicates = await Promise.all(
          Array.from({ length: 5 }, () =>
            store.acquire({ key: lease.key, owner: randomUUID(), fingerprint: 'f', lockTTL: 30 * Second }),
          ),
        )
        const started = performance.now()
        const other = await store.acquire({
          key: newKey(),
          owner: randomUUID(),
          fingerprint: 'f',
          lockTTL: 30 * Second,
        })

        expect(duplicates.map(found => found.state)).toEqual(Array.from({ length: 5 }, () => 'in-flight'))
        expect(other.state).toBe('acquired')
        expect(performance.now() - started).toBeLessThan(1000)
      })
    } finally {
      await small.end()
      await t.drop()
    }
  })

  // Given the pool, the record would commit on a connection of its own while the payment rolled back: a retry would
  // replay a success for a payment that does not exist.
  it('refuses the pool as the transaction, and rolls the record back with the payment on the right client', async () => {
    const t = await table()
    const payments = `${t.name}_pay`
    await pool.query(`CREATE TABLE ${payments} (id text PRIMARY KEY)`)
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await inTransaction(pool, async (client, close) => {
        await client.query(`INSERT INTO ${payments} (id) VALUES ($1)`, [lease.key])
        const refused = await t.store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: pool }).then(
          () => undefined,
          (error: unknown) => (error as { code?: string }).code,
        )

        expect(refused).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
        expect(await t.store.complete(lease, new Uint8Array([7]), 60 * Second, { transaction: client })).toBe(true)
        await close('ROLLBACK')
      })

      const record = await pool.query<{ outcome: Buffer | null }>(`SELECT outcome FROM ${t.name} WHERE key = $1`, [
        lease.key,
      ])
      const rows = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${payments}`)
      expect(record.rows[0]!.outcome).toBe(null)
      expect(rows.rows[0]!.n).toBe(0)
    } finally {
      await pool.query(`DROP TABLE IF EXISTS ${payments}`)
      await t.drop()
    }
  })

  it('refuses the completion of a holder whose lease was taken over while its transaction was open', async () => {
    const t = await table()
    const client = await pool.connect()
    try {
      const first = { key: newKey(), owner: randomUUID() }
      await t.store.acquire({ ...first, fingerprint: 'f', lockTTL: 1 * Second })
      await client.query('BEGIN')
      await elapse(t.name, 2 * Second)
      expect(
        (await t.store.acquire({ key: first.key, owner: randomUUID(), fingerprint: 'f', lockTTL: 30 * Second })).state,
      ).toBe('acquired')

      expect(await t.store.complete(first, new Uint8Array([1]), 60 * Second, { transaction: client })).toBe(false)
      await client.query('ROLLBACK')
    } finally {
      client.release()
      await t.drop()
    }
  })

  // A transaction the caller opened around `run` holds the row until after `run` returns: `run` must not wait on it,
  // and the transaction alone decides whether the outcome stands.
  for (const end of ['COMMIT', 'ROLLBACK'] as const) {
    it(`returns from a run inside a caller transaction without waiting on its row lock, then keeps its ${end}`, async () => {
      const t = await table()
      const storeTimeout = 10 * Second
      const lockTTL = 40 * Second
      const service = new IdempotencyService(t.store, { lockTTL, storeTimeout })
      const storeErrors: unknown[] = []
      service.events.on('store-error', event => storeErrors.push(event))
      const key = newKey()
      const fn = async (client: pg.PoolClient) =>
        service.run<string>(key, async e => {
          await e.complete('charged', { transaction: client })
          return 'charged'
        })
      const client = await pool.connect()
      let open = false
      try {
        await client.query('BEGIN')
        open = true
        const started = performance.now()

        const result = await fn(client)

        expect(performance.now() - started).toBeLessThan(storeTimeout)
        expect(result).toEqual({ value: 'charged', replayed: false })
        await client.query(end)
        open = false
        await elapse(t.name, lockTTL)
        const retry = await service.run<string>(key, async () => 'ran again')
        expect(retry).toEqual(
          end === 'COMMIT' ? { value: 'charged', replayed: true } : { value: 'ran again', replayed: false },
        )
        expect(storeErrors).toEqual([])
      } finally {
        if (open) {
          await client.query('ROLLBACK')
        }
        client.release()
        service.onDestroy()
        await t.drop()
      }
    })
  }

  it('stores the outcome as bytea of the exact length given', async () => {
    const t = await table()
    try {
      const lease = { key: newKey(), owner: randomUUID() }
      const outcome = randomBytes(1234)
      await t.store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
      await t.store.complete(lease, outcome, 60 * Second)

      const row = await pool.query<{ n: number; type: string }>(
        `SELECT octet_length(outcome)::int AS n, pg_typeof(outcome)::text AS type FROM ${t.name} WHERE key = $1`,
        [lease.key],
      )

      expect(row.rows[0]).toEqual({ n: 1234, type: 'bytea' })
    } finally {
      await t.drop()
    }
  })
})
