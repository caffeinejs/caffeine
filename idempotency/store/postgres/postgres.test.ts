import { Second } from '@caffeinejs/std/duration'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { idempotencyStoreContract, type IdempotencyStoreHarness } from '../../testing/testing.js'
import { PostgresIdempotencyStore, type PostgresClient } from './postgres.js'

async function database(): Promise<PGlite> {
  const db = new PGlite()
  for (const statement of PostgresIdempotencyStore.schema()) {
    await db.query(statement)
  }

  return db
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

type Answer = { rows: unknown[] } | Error

/** A client that answers each query with the next scripted answer, in order, and counts the queries it was sent. */
function scripted(...answers: Answer[]): PostgresClient & { readonly sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    async query(text) {
      sent.push(text)
      const answer = answers.shift()
      if (answer === undefined) {
        throw new Error(`no answer scripted for query ${sent.length}`)
      }

      if (answer instanceof Error) {
        throw answer
      }

      return answer
    },
  }
}

const claim = { ...lease('s'), fingerprint: 'fp-mine', lockTTL: 30 * Second }
const none = { rows: [] }
// What the claim answers: the key taken, held by another transaction, or neither.
const taken = { rows: [{ claim: 'taken' }] }
const locked = { rows: [{ claim: 'locked' }] }
const missed = { rows: [{ claim: 'missed' }] }

describe('PostgresIdempotencyStore', { timeout: 60_000 }, () => {
  // One instance for every case that takes a harness: starting PGlite costs seconds. Each harness gets a table of
  // its own and drops it on close, so cases still share nothing.
  let shared: PGlite
  let tables = 0
  beforeAll(async () => {
    shared = new PGlite()
  })
  afterAll(async () => {
    await shared.close()
  })

  async function harness(): Promise<IdempotencyStoreHarness> {
    const table = `idem_${++tables}`
    for (const statement of PostgresIdempotencyStore.schema(table)) {
      await shared.query(statement)
    }

    return {
      store: new PostgresIdempotencyStore(shared, { table }),
      async elapse(d) {
        await shared.query(
          `UPDATE ${table} SET expires_at = expires_at - $1::double precision * interval '1 millisecond'`,
          [d],
        )
      },
      transaction: fn => shared.transaction(fn),
      close: async () => {
        await shared.query(`DROP TABLE ${table}`)
      },
    }
  }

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

  // PostgreSQL cuts an identifier at 63 bytes: a cut index name was the table's own, or another table's index, and
  // IF NOT EXISTS then skipped it without a word.
  for (const [label, schema, tables] of [
    ['a table name of 63 characters', undefined, ['t'.repeat(63)]],
    ['two long tables of one long schema', 's'.repeat(40), [`${'r'.repeat(30)}a`, `${'r'.repeat(30)}b`]],
  ] as const) {
    it(`gives ${label} an index on its expiry`, async () => {
      const db = new PGlite()
      try {
        if (schema !== undefined) {
          await db.query(`CREATE SCHEMA ${schema}`)
        }

        for (const table of [...tables, ...tables]) {
          for (const statement of PostgresIdempotencyStore.schema(
            schema === undefined ? table : `${schema}.${table}`,
          )) {
            await db.query(statement)
          }
        }

        const indexed = await db.query<{ tablename: string }>(
          "SELECT tablename FROM pg_indexes WHERE indexdef LIKE '%(expires_at)' ORDER BY tablename",
        )
        expect(indexed.rows.map(row => row.tablename)).toEqual([...tables])
      } finally {
        await db.close()
      }
    })
  }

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

  it('prunes 1,000 records at most by default, so a full count tells the caller to prune again', async () => {
    const h = await harness()
    try {
      await shared.query(
        `INSERT INTO idem_${tables} (key, fingerprint, expires_at) SELECT n::text, '', clock_timestamp() - interval '1 second' FROM generate_series(1, 1001) n`,
      )

      expect(await (h.store as PostgresIdempotencyStore).prune()).toBe(1_000)
      expect(await (h.store as PostgresIdempotencyStore).prune()).toBe(1)
    } finally {
      await h.close?.()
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

  // TypeORM's `query` resolves `[rows, affected]` for an update.
  it('refuses a transaction whose query does not resolve rows', async () => {
    const store = new PostgresIdempotencyStore(scripted())
    const transaction = { query: async () => [[], 1] }

    expect(await codeOf(() => store.complete(claim, new Uint8Array([1]), Second, { transaction }))).toBe(
      'ERR_IDEMPOTENCY_CONFIGURATION',
    )
  })

  for (const [statement, before, call] of [
    ['a claim', [], store => store.acquire(claim)],
    ['the read of a live record', [missed], store => store.acquire(claim)],
    ['the read of a locked record', [locked], store => store.acquire(claim)],
    ['an extension', [], store => store.extend(claim, Second)],
    ['a completion', [], store => store.complete(claim, new Uint8Array([1]), Second)],
    ['the read of a repeated completion', [none], store => store.complete(claim, new Uint8Array([1]), Second)],
    ['a release', [], store => store.release(claim)],
    ['a prune', [], store => store.prune()],
  ] as [string, Answer[], (store: PostgresIdempotencyStore) => Promise<unknown>][]) {
    it(`refuses a client that resolves no rows array for ${statement}`, async () => {
      for (const answer of [[[], 1], { rows: 1 }, undefined]) {
        const client = scripted(...before)
        const query: unknown = (text: string) => (client.sent.length < before.length ? client.query(text) : answer)
        const store = new PostgresIdempotencyStore({ query } as PostgresClient)

        expect(await codeOf(() => call(store))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
      }
    })
  }

  // `'f'` is truthy: read as a boolean, a duplicate of a completed payment took the key and charged again.
  it('replays a completed record through a client that resolves a boolean as text', async () => {
    const db = new PGlite({ parsers: { 16: String } })
    const store = new PostgresIdempotencyStore(db)
    try {
      for (const statement of PostgresIdempotencyStore.schema()) {
        await db.query(statement)
      }
      const l = lease('text')
      await store.acquire({ ...l, fingerprint: 'f', lockTTL: 30 * Second })
      await store.complete(l, new Uint8Array([7]), 60 * Second)

      expect(await store.acquire({ ...l, owner: 'owner-2', fingerprint: 'f', lockTTL: 30 * Second })).toEqual({
        state: 'completed',
        fingerprint: 'f',
        outcome: new Uint8Array([7]),
      })
    } finally {
      await db.close()
    }
  })

  describe('acquire against a record another transaction holds or changes', () => {
    // A lock is told by the claim's answer: an error is never one, whatever its code.
    it('rethrows a claim error, one with the code of a lock included', async () => {
      const down = Object.assign(new Error('could not obtain lock on row'), { code: '55P03' })

      await expect(new PostgresIdempotencyStore(scripted(down)).acquire(claim)).rejects.toBe(down)
    })

    it('claims again when the locked record is gone by the time it is read', async () => {
      const client = scripted(locked, none, taken)

      expect(await new PostgresIdempotencyStore(client).acquire(claim)).toEqual({ state: 'acquired' })
      expect(client.sent.length).toBe(3)
    })

    it('answers in-flight under the holder fingerprint for a locked lease', async () => {
      const client = scripted(locked, { rows: [{ fingerprint: 'fp-theirs', outcome: null, state: 'live' }] })

      expect(await new PostgresIdempotencyStore(client).acquire(claim)).toEqual({
        state: 'in-flight',
        fingerprint: 'fp-theirs',
      })
    })

    it('answers completed for a locked record that is still live', async () => {
      const client = scripted(locked, {
        rows: [{ fingerprint: 'fp-theirs', outcome: Buffer.from([7]), state: 'live' }],
      })

      expect(await new PostgresIdempotencyStore(client).acquire(claim)).toEqual({
        state: 'completed',
        fingerprint: 'fp-theirs',
        outcome: new Uint8Array([7]),
      })
    })

    // A dead record decides nothing about this call: answering its fingerprint would refuse a fresh claim as reused.
    it('answers in-flight under the caller fingerprint for a locked record that expired', async () => {
      const client = scripted(locked, {
        rows: [{ fingerprint: 'fp-theirs', outcome: Buffer.from([7]), state: 'expired' }],
      })

      expect(await new PostgresIdempotencyStore(client).acquire(claim)).toEqual({
        state: 'in-flight',
        fingerprint: 'fp-mine',
      })
    })

    it('claims again when the record expired between the claim and the read', async () => {
      const client = scripted(missed, none, taken)

      expect(await new PostgresIdempotencyStore(client).acquire(claim)).toEqual({ state: 'acquired' })
      expect(client.sent.length).toBe(3)
    })

    it('gives up after three rounds of a record that keeps changing', async () => {
      const client = scripted(missed, none, missed, none, missed, none)

      await expect(new PostgresIdempotencyStore(client).acquire(claim)).rejects.toThrow(
        'Cannot acquire the idempotency record: it kept changing',
      )
      expect(client.sent.length).toBe(6)
    })
  })
})
