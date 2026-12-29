import { createApplication, type Feature } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { Day, Millisecond, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { LockLease } from '../../backend.js'
import { DistLock } from '../../distlock.js'
import { ErrDistLockConfiguration } from '../../errors.js'
import { itNamesItsHolders } from '../../holder.testkit.js'
import { DistributedLock } from '../../plugin.js'
import { distLockBackendContract } from '../../testing/index.js'
import { PostgresLockBackend, type PostgresLockClient } from './index.js'

describe('PostgresLockBackend', { timeout: 60_000 }, () => {
  // One instance for every case: starting PGlite costs seconds. Tables keep the cases apart.
  let db: PGlite
  let contractTable: string
  let tables = 0

  beforeAll(async () => {
    db = new PGlite()
    contractTable = await newTable()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  afterAll(async () => {
    await db.close()
  })

  async function create(table: string): Promise<void> {
    for (const statement of PostgresLockBackend.schema(table)) {
      await db.query(statement)
    }
  }

  async function newTable(): Promise<string> {
    const table = `locks_${++tables}`
    await create(table)

    return table
  }

  // Moves every lease of the table `d` closer to its end, in place of waiting on the database's clock.
  async function elapse(table: string, d: Duration): Promise<void> {
    await db.query(`UPDATE ${table} SET expires_at = expires_at - $1::double precision * interval '1 millisecond'`, [d])
  }

  async function acquired(backend: PostgresLockBackend, key: string, ttl: Duration): Promise<LockLease> {
    const lease = await backend.tryAcquire(key, ttl)
    if (lease === undefined) {
      throw new Error(`"${key}" was not granted`)
    }

    return lease
  }

  describe('backend contract', () => {
    const cases = distLockBackendContract(
      () => ({
        backend: new PostgresLockBackend(db, { table: contractTable }),
        elapse: d => elapse(contractTable, d),
      }),
      { ttl: 1 * Minute },
    )

    for (const c of cases) {
      it(c.name, () => c.run())
    }
  })

  describe('holder ids', () => {
    itNamesItsHolders(async options => new PostgresLockBackend(db, { ...options, table: await newTable() }))
  })

  // PostgreSQL folds an unquoted name and cuts one at 63 bytes: the sequence must still be found on a takeover.
  for (const table of ['billing.locks', 'Mixed_Case', 't'.repeat(63)]) {
    it(`creates the table "${table}" twice without failing, and locks on it`, async () => {
      await db.query('CREATE SCHEMA IF NOT EXISTS billing')
      await create(table)
      await create(table)
      const backend = new PostgresLockBackend(db, { table })

      const first = await acquired(backend, 'k', 1 * Minute)
      await backend.release(first)
      const second = await acquired(backend, 'k', 1 * Minute)

      expect(second.fencingToken).toBeGreaterThan(first.fencingToken)
    })
  }

  // The cleanup statement the application schedules names this table.
  it('creates and locks on distlock_locks when no table is given', async () => {
    for (const statement of PostgresLockBackend.schema()) {
      await db.query(statement)
    }

    await acquired(new PostgresLockBackend(db), 'k', 1 * Minute)

    expect((await db.query('SELECT key FROM distlock_locks')).rows).toEqual([{ key: 'k' }])
  })

  // A migration can run again on every deploy, while the other replicas hold locks.
  it('keeps a held key held, and its fencing tokens growing, when the schema runs again', async () => {
    const table = await newTable()
    const backend = new PostgresLockBackend(db, { table })
    const held = await acquired(backend, 'k', 1 * Minute)

    await create(table)

    expect(await backend.tryAcquire('k', 1 * Minute)).toBeUndefined()
    await backend.release(held)
    expect((await acquired(backend, 'k', 1 * Minute)).fencingToken).toBeGreaterThan(held.fencingToken)
  })

  // The table name is the only text of the caller's that reaches SQL. PostgreSQL cuts a name at 63 bytes without an
  // error, so two longer ones that differ only after that would be one table, whose locks exclude each other.
  for (const [label, table] of [
    ['holds more than an identifier', 'x; DROP TABLE y'],
    ['is longer than PostgreSQL keeps', 't'.repeat(64)],
    ['has a schema longer than PostgreSQL keeps', `${'s'.repeat(64)}.locks`],
  ]) {
    it(`refuses a table name that ${label}`, () => {
      const refusal = expect.objectContaining({ code: 'ERR_DIST_LOCK_CONFIGURATION' })

      expect(() => new PostgresLockBackend(db, { table })).toThrow(refusal)
      expect(() => PostgresLockBackend.schema(table)).toThrow(refusal)
    })
  }

  // The answers arrive late, so a deadline counted from the answer instead of from the call lies past the row's.
  it('never reports a lease outliving the row the database holds', async () => {
    const table = await newTable()
    vi.useFakeTimers({ toFake: ['Date'] })
    const slow: PostgresLockClient = {
      async query(text, values) {
        const result = await db.query(text, values)
        vi.setSystemTime(Date.now() + 50 * Millisecond)

        return result
      },
    }
    const backend = new PostgresLockBackend(slow, { table })
    const stored = async (): Promise<number> => {
      const { rows } = await db.query<{ at: number }>(
        `SELECT (extract(epoch FROM expires_at) * 1000)::double precision AS at FROM ${table} WHERE key = 'k'`,
      )

      return rows[0].at
    }

    const lease = await acquired(backend, 'k', 5 * Second)
    expect(lease.expiresAt).toBeLessThanOrEqual(await stored())

    const extended = await backend.extend(lease, 10 * Second)
    expect(extended).toBeGreaterThan(lease.expiresAt)
    expect(extended).toBeLessThanOrEqual(await stored())
  })

  // A restore or a copy can bring the rows along and leave the sequence behind.
  it("keeps a key's fencing tokens growing after the sequence went back", async () => {
    const table = await newTable()
    const backend = new PostgresLockBackend(db, { table })
    let last = 0
    for (let i = 0; i < 3; i++) {
      const lease = await acquired(backend, 'k', 1 * Minute)
      last = lease.fencingToken
      await backend.release(lease)
    }

    await db.query(`ALTER TABLE ${table} ALTER COLUMN fencing_token RESTART WITH 1`)

    expect((await acquired(backend, 'k', 1 * Minute)).fencingToken).toBeGreaterThan(last)
  })

  // `pg` resolves a bigint as text, and other libraries as a BigInt. The service refuses a token that is not a number.
  for (const [label, parse] of [
    ['text', String],
    ['a BigInt', BigInt],
  ] as const) {
    it(`hands out the fencing token as a number through a client that resolves a bigint as ${label}`, async () => {
      const table = await newTable()
      const client: PostgresLockClient = {
        query: (text, values) => db.query(text, values, { parsers: { 20: value => parse(value) } }),
      }

      const lease = await acquired(new PostgresLockBackend(client, { table }), 'k', 1 * Minute)

      expect(lease.fencingToken).toBe(1)
    })
  }

  // The statement the README gives to schedule.
  it('grants a key whose old row was cleaned up with a greater fencing token, and keeps a held key held', async () => {
    const table = await newTable()
    const backend = new PostgresLockBackend(db, { table })
    const old = await acquired(backend, 'old', 1 * Minute)
    await backend.release(old)
    await acquired(backend, 'held', 3 * Day)
    await elapse(table, 2 * Day)

    const deleted = await db.query(`DELETE FROM ${table} WHERE expires_at < now() - interval '1 day' RETURNING key`)

    expect(deleted.rows).toEqual([{ key: 'old' }])
    expect(await backend.tryAcquire('held', 1 * Minute)).toBeUndefined()
    expect((await acquired(backend, 'old', 1 * Minute)).fencingToken).toBeGreaterThan(old.fencingToken)
  })

  describe('start-up', () => {
    const opened: Array<() => Promise<unknown>> = []

    afterEach(async () => {
      for (const close of opened.splice(0)) {
        await close()
      }
    })

    const newApp = (feature: Feature) =>
      createApplication({ container: new CaffeineIoC({ decorators: false }), logger: false }).install(feature)

    // A deploy whose migration did not run is told as it starts, not at its first lock.
    it.each([
      ['the unnamed lock service', undefined],
      ['a named one', 'reports'],
    ])('refuses to start %s when the table is missing', async (_label, name) => {
      const app = newApp(
        DistributedLock(name ?? 'default', d => d.backend(new PostgresLockBackend(db, { table: 'missing_locks' }))),
      )

      const error = await app.bootstrap().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrDistLockConfiguration)
      expect((error as Error).cause).toMatchObject({ code: '42P01' })
    })

    it('refuses to start when the database cannot be reached, and says why', async () => {
      const refused = new Error('connection refused')
      const client: PostgresLockClient = { query: () => Promise.reject(refused) }
      const app = newApp(DistributedLock(d => d.backend(new PostgresLockBackend(client))))

      const error = await app.bootstrap().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrDistLockConfiguration)
      expect((error as Error).cause).toBe(refused)
    })

    // Such as a setting the application left out: only `false` turns the check off.
    it('refuses to start when checkOnStart is given as undefined', async () => {
      const client: PostgresLockClient = { query: () => Promise.reject(new Error('connection refused')) }
      const app = newApp(DistributedLock(d => d.backend(new PostgresLockBackend(client, { checkOnStart: undefined }))))

      await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    })

    it('refuses to start on a table of that name that is not a lock table', async () => {
      await db.query('CREATE TABLE not_locks (id int)')
      const app = newApp(DistributedLock(d => d.backend(new PostgresLockBackend(db, { table: 'not_locks' }))))

      const error = await app.bootstrap().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrDistLockConfiguration)
      expect((error as Error).cause).toMatchObject({ code: '42703' })
    })

    // The table keeps a row for each key ever locked, so a read of its rows would grow with it.
    it('starts and locks when the table is there, having asked once and read no row', async () => {
      const table = await newTable()
      await acquired(new PostgresLockBackend(db, { table }), 'old', 1 * Minute)
      const rowsRead: number[] = []
      const client: PostgresLockClient = {
        query: async (text, values) => {
          const result = await db.query(text, values)
          rowsRead.push(result.rows.length)

          return result
        },
      }
      const app = newApp(DistributedLock(d => d.backend(new PostgresLockBackend(client, { table }))))

      await app.bootstrap()
      opened.push(() => app.close())

      expect(rowsRead).toEqual([0])
      expect((await app.container.get(DistLock).tryAcquire('k'))?.key).toBe('k')
    })

    // An application that has to start while the database is away.
    it('starts without asking the database when checkOnStart is false', async () => {
      let calls = 0
      const client: PostgresLockClient = {
        query: () => {
          calls++

          return Promise.reject(new Error('connection refused'))
        },
      }
      const app = newApp(DistributedLock(d => d.backend(new PostgresLockBackend(client, { checkOnStart: false }))))

      await expect(app.bootstrap()).resolves.toBeUndefined()
      opened.push(() => app.close())

      expect(calls).toBe(0)
    })
  })
})
