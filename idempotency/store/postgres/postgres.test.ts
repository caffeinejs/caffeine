import { Second } from '@caffeinejs/std/duration'
import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'

import { idempotencyStoreContract, type IdempotencyStoreHarness } from '../../testing/testing.js'
import { PostgresIdempotencyStore } from './postgres.js'

async function database(): Promise<PGlite> {
  const db = new PGlite()
  for (const statement of PostgresIdempotencyStore.schema()) {
    await db.query(statement)
  }

  return db
}

async function harness(): Promise<IdempotencyStoreHarness> {
  const db = await database()
  return {
    store: new PostgresIdempotencyStore(db),
    async elapse(d) {
      await db.query(
        "UPDATE idempotency_records SET expires_at = expires_at - $1::double precision * interval '1 millisecond'",
        [d],
      )
    },
    transaction: fn => db.transaction(fn),
    close: () => db.close(),
  }
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn()
  } catch (error) {
    return (error as { code?: string }).code
  }

  return undefined
}

const lease = (key: string) => ({ key: key.padEnd(64, '0'), owner: 'owner-1' })

describe('PostgresIdempotencyStore', { timeout: 60_000 }, () => {
  describe('store contract', () => {
    for (const c of idempotencyStoreContract(harness)) {
      it(c.name, () => c.run())
    }
  })

  it('creates its table twice without failing', async () => {
    const db = await database()
    try {
      for (const statement of PostgresIdempotencyStore.schema()) {
        await db.query(statement)
      }

      const tables = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'idempotency_records'",
      )
      expect(tables.rows[0]!.n).toBe(1)
    } finally {
      await db.close()
    }
  })

  it('names a schema-qualified table and its index', () => {
    const [table, index] = PostgresIdempotencyStore.schema('billing.idem')

    expect(table).toContain('CREATE TABLE IF NOT EXISTS billing.idem (')
    expect(index).toBe('CREATE INDEX IF NOT EXISTS billing_idem_expires_at_idx ON billing.idem (expires_at)')
  })

  // The trigger that dates a record from its commit has no IF NOT EXISTS: a second migration run must still pass.
  it('creates a schema-qualified table, its index and its trigger twice without failing', async () => {
    const db = new PGlite()
    try {
      await db.query('CREATE SCHEMA billing')
      for (let run = 0; run < 2; run++) {
        for (const statement of PostgresIdempotencyStore.schema('billing.idem')) {
          await db.query(statement)
        }
      }

      const triggers = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'idem_visible' AND tgrelid = 'billing.idem'::regclass",
      )
      expect(triggers.rows[0]!.n).toBe(1)
    } finally {
      await db.close()
    }
  })

  // PostgreSQL folds an unquoted name: looked up as written, the trigger was never found, and a second run failed.
  it('creates a mixed-case table and its trigger twice without failing', async () => {
    const db = new PGlite()
    try {
      for (let run = 0; run < 2; run++) {
        for (const statement of PostgresIdempotencyStore.schema('PaymentReceipts')) {
          await db.query(statement)
        }
      }

      const triggers = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'paymentreceipts'::regclass AND NOT tgisinternal",
      )
      expect(triggers.rows[0]!.n).toBe(1)
    } finally {
      await db.close()
    }
  })

  it("names the store's own client, not a pool, when it is given as the transaction", async () => {
    const db = await database()
    const store = new PostgresIdempotencyStore(db)
    try {
      const l = lease('own')
      await store.acquire({ ...l, fingerprint: '', lockTTL: 30 * Second })

      const message = await store.complete(l, new Uint8Array([1]), Second, { transaction: db }).then(
        () => '',
        (error: Error) => error.message.split('\n')[0],
      )

      expect(message).toBe(
        'Cannot complete the idempotency record in the given transaction: it is the client the store runs its own statements on',
      )
    } finally {
      await db.close()
    }
  })

  it('refuses a table name that is not an identifier', async () => {
    const db = new PGlite()
    try {
      expect(await codeOf(() => new PostgresIdempotencyStore(db, { table: 'x; DROP TABLE y' }))).toBe(
        'ERR_IDEMPOTENCY_CONFIGURATION',
      )
      expect(await codeOf(() => PostgresIdempotencyStore.schema('x; DROP TABLE y'))).toBe(
        'ERR_IDEMPOTENCY_CONFIGURATION',
      )
    } finally {
      await db.close()
    }
  })

  it('prunes exactly the expired records, up to the limit, and resolves their count', async () => {
    const h = await harness()
    const db = h.store as PostgresIdempotencyStore
    try {
      for (const key of ['a', 'b', 'c']) {
        const l = lease(key)
        await h.store.acquire({ ...l, fingerprint: '', lockTTL: 30 * Second })
        await h.store.complete(l, new Uint8Array([1]), key === 'c' ? 1_000 * Second : 60 * Second)
      }
      await h.elapse(61 * Second)

      expect(await db.prune(1)).toBe(1)
      expect(await db.prune()).toBe(1)
      expect(await db.prune()).toBe(0)
      expect((await h.store.acquire({ ...lease('c'), owner: 'owner-2', fingerprint: '', lockTTL: Second })).state).toBe(
        'completed',
      )
    } finally {
      await h.close?.()
    }
  })

  // A pool runs each query on a connection of its own: the record would commit apart from the payment, and a rolled
  // back payment would replay as a success.
  for (const [label, transaction] of [
    ['a pg Pool', (_db: PGlite) => ({ query: async () => ({ rows: [] }), totalCount: 1, idleCount: 1 })],
    ["the store's own client", (db: PGlite) => db],
  ] as const) {
    it(`refuses ${label} as the transaction`, async () => {
      const db = await database()
      const store = new PostgresIdempotencyStore(db)
      try {
        const l = lease('p')
        await store.acquire({ ...l, fingerprint: '', lockTTL: 30 * Second })

        expect(
          await codeOf(() => store.complete(l, new Uint8Array([1]), Second, { transaction: transaction(db) })),
        ).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
        expect((await store.acquire({ ...l, owner: 'owner-2', fingerprint: '', lockTTL: Second })).state).toBe(
          'in-flight',
        )
      } finally {
        await db.close()
      }
    })
  }

  it('refuses a transaction without a query method', async () => {
    const h = await harness()
    try {
      const l = lease('t')
      await h.store.acquire({ ...l, fingerprint: '', lockTTL: 30 * Second })

      expect(await codeOf(() => h.store.complete(l, new Uint8Array([1]), Second, { transaction: {} }))).toBe(
        'ERR_IDEMPOTENCY_CONFIGURATION',
      )
    } finally {
      await h.close?.()
    }
  })
})
