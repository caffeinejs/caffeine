/**
 * The PostgreSQL lock backend against a real server, through a pool, where statements overlap.
 *
 *   make postgres-up && npx vitest run --config test/e2e/vitest.config.ts distlock/backend/postgres
 */
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import { Hour, Minute, Second } from '@caffeinejs/std/duration'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { distLockBackendContract } from '../../testing/index.js'
import { POSTGRES_URL, postgresUp } from './_tests/server.js'
import { PostgresLockBackend } from './index.js'

const up = await postgresUp()

describe.skipIf(!up)('PostgresLockBackend on PostgreSQL', { timeout: 60_000 }, () => {
  const table = `locks_${randomBytes(6).toString('hex')}`
  let pool: pg.Pool
  let backend: PostgresLockBackend

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 20 })
    backend = new PostgresLockBackend(pool, { table })
    for (const statement of PostgresLockBackend.schema(table)) {
      await pool.query(statement)
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  afterAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS ${table}`)
    await pool.end()
  })

  /** Runs `fn` on a client inside a transaction, committed once `fn` resolves and rolled back when it rejects. */
  async function inTransaction(fn: (client: pg.PoolClient) => Promise<void>): Promise<void> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await fn(client)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  /** Resolves once `query` answers a row; rejects after ten seconds without one. */
  async function answered(query: string, values: unknown[]): Promise<void> {
    const deadline = performance.now() + 10 * Second
    while (performance.now() < deadline) {
      if ((await pool.query(query, values)).rows.length > 0) {
        return
      }

      await sleep(20)
    }

    throw new Error(`no row for: ${query}`)
  }

  /** Resolves once a statement on the lock table waits on a lock. */
  const blocked = (): Promise<void> =>
    answered(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND position($1 in query) > 0`, [table])

  describe('backend contract', () => {
    for (const c of distLockBackendContract(() => ({ backend, elapse: d => sleep(d) }), {
      concurrency: 32,
      ttl: 1 * Second,
    })) {
      it(c.name, () => c.run())
    }
  })

  // An insert draws its token before it waits for the row: kept, that token would be lower than the ones granted
  // meanwhile, and the store would refuse the writes of the newest holder. Raised above them without a new draw, it would
  // be ahead of the sequence, which would hand it out again once the row is cleaned up.
  it("gives a caller that waited on another's insert a greater token than the holders before it", async () => {
    let waiting: ReturnType<PostgresLockBackend['tryAcquire']> | undefined
    let last = 0

    await inTransaction(async client => {
      const inside = new PostgresLockBackend(client, { table })
      const first = await inside.tryAcquire('waited', 1 * Minute)
      waiting = backend.tryAcquire('waited', 1 * Minute)
      await blocked()

      await inside.release(first!)
      const second = await inside.tryAcquire('waited', 1 * Minute)
      last = second!.fencingToken
      await inside.release(second!)
    })

    const granted = (await waiting)!
    expect(granted.fencingToken).toBeGreaterThan(last)

    await backend.release(granted)
    await pool.query(`DELETE FROM ${table} WHERE key = 'waited'`)
    expect((await backend.tryAcquire('waited', 1 * Minute))!.fencingToken).toBeGreaterThan(granted.fencingToken)
  })

  // The holder has been told its lease ran out: an extension that landed afterwards would leave the key taken for a
  // whole further lease with nobody holding it.
  it('refuses an extension that waited on the row until the lease ran out', async () => {
    const lease = await backend.tryAcquire('stalled', 2 * Second)
    let extension: ReturnType<PostgresLockBackend['extend']> | undefined

    await inTransaction(async client => {
      await client.query(`SELECT 1 FROM ${table} WHERE key = 'stalled' FOR UPDATE`)
      extension = backend.extend(lease!, 1 * Minute)
      await blocked()
      await answered(`SELECT 1 FROM ${table} WHERE key = $1 AND expires_at <= clock_timestamp()`, ['stalled'])
    })

    expect(await extension).toBeUndefined()
  })

  // The first extension keeps the lease good, however late its commit lands: told it was lost, the holder of the second
  // would stop work it can go on with.
  it('grants an extension that waited on another of the same lease past its old expiry, and shortens nothing', async () => {
    const lease = await backend.tryAcquire('twice', 2 * Second)
    let second: ReturnType<PostgresLockBackend['extend']> | undefined

    await inTransaction(async client => {
      await new PostgresLockBackend(client, { table }).extend(lease!, 1 * Hour)
      second = backend.extend(lease!, 1 * Minute)
      await blocked()
      await answered(`SELECT 1 FROM ${table} WHERE key = $1 AND expires_at <= clock_timestamp()`, ['twice'])
    })

    expect(await second).toBeDefined()
    const { rows } = await pool.query<{ kept: boolean }>(
      `SELECT expires_at > clock_timestamp() + interval '30 minutes' AS kept FROM ${table} WHERE key = 'twice'`,
    )
    expect(rows).toEqual([{ kept: true }])
  })

  // Until the extension commits, the release finds the row with its old expiry, already past. Skipped for that, the row
  // would stay taken for the whole extended lease with nobody holding it.
  it('frees the key for a release sent past the old expiry while an extension of the lease is still running', async () => {
    const lease = await backend.tryAcquire('extended', 1 * Second)
    let release: ReturnType<PostgresLockBackend['release']> | undefined

    await inTransaction(async client => {
      await new PostgresLockBackend(client, { table }).extend(lease!, 1 * Hour)
      await answered(`SELECT 1 FROM ${table} WHERE key = $1 AND expires_at <= clock_timestamp()`, ['extended'])
      release = backend.release(lease!)
      await blocked()
    })

    expect(await release).toBe(true)
    expect(await backend.tryAcquire('extended', 1 * Minute)).toBeDefined()
  })

  // Replicas whose clocks disagree must still agree on when a key is free.
  for (const [label, skew] of [
    ['ahead', 1 * Hour],
    ['behind', -1 * Hour],
  ] as const) {
    it(`dates a row by the database's clock when the caller's is an hour ${label}`, async () => {
      const before = await pool.query<{ now: string }>('SELECT clock_timestamp()::text AS now')
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + skew })

      expect(await backend.tryAcquire(label, 1 * Minute)).toBeDefined()

      const { rows } = await pool.query<{ early: boolean; late: boolean }>(
        `SELECT expires_at < $2::timestamptz + interval '1 minute' AS early,
           expires_at > clock_timestamp() + interval '1 minute' AS late FROM ${table} WHERE key = $1`,
        [label, before.rows[0].now],
      )
      expect(rows).toEqual([{ early: false, late: false }])
    })
  }
})
