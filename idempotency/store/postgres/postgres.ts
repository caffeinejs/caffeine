import { createHash } from 'node:crypto'

import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from '../../errors.js'
import type {
  IdempotencyAcquireResult,
  IdempotencyClaim,
  IdempotencyCompleteOptions,
  IdempotencyLease,
  IdempotencyStore,
  IdempotencyStoreCallOptions,
} from '../../store.js'

/**
 * What this store calls. A `pg` `Pool`, `Client` or `PoolClient` and a PGlite instance fit as they are.
 *
 * For any other library, wrap its client or its transaction: `query` runs `text`, whose placeholders are `$1`, `$2`
 * and so on, with `values` (strings, numbers and a `Uint8Array`), and resolves the rows, a `bytea` column as a
 * `Uint8Array`.
 */
export interface PostgresClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
}

export interface PostgresIdempotencyStoreOptions {
  /** Default `idempotency_records`. An identifier, optionally schema-qualified: `billing.idempotency`. */
  table?: string
}

const DEFAULT_TABLE = 'idempotency_records'
const IDENTIFIER = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/
const ACQUIRE_ROUNDS = 3
// PostgreSQL cuts a longer identifier, in bytes: a table name is ASCII.
const MAX_IDENTIFIER = 63

/**
 * The reference {@link IdempotencyStore}, on a PostgreSQL table, for every instance of an application to share.
 *
 * The client is the caller's: the store never connects it, closes it or imports a driver. Give it a pool, since
 * heartbeats run beside the request. Time is always the database's `clock_timestamp()`, so the clocks of the instances
 * never need to agree.
 *
 * `storeTimeout` ends the wait for a statement, not the statement, which keeps its connection. Give a `pg` pool a
 * `connectionTimeoutMillis` and a `statement_timeout` that together stay below `storeTimeout`, so a blocked statement is
 * canceled and answered first, each statement on its own when a claim or a repeated completion runs several, and a `query_timeout` above it, so the pool drops a connection whose server never answers.
 *
 * `complete` given a `transaction`, a {@link PostgresClient} that runs in the caller's transaction (the `pg` client
 * that ran `BEGIN`, never the pool), writes on it, so the record commits or rolls back with the effects written in it,
 * and a holder whose lease was taken over cannot commit. One that runs outside it, such as a wrapped pool, cannot be
 * told apart: the record would then outlive a rollback.
 *
 * A completed record is kept for `ttl` from its commit, however long the transaction stayed open: a deferred trigger
 * dates it as the transaction commits. That costs each completion a second update of the row, and a transaction that
 * runs `SET CONSTRAINTS ALL IMMEDIATE` dates it at that statement instead. Commit-time work the transaction queues
 * after `complete`, such as another deferred trigger, runs after the record is dated and before it becomes visible,
 * so its time counts against the `ttl`.
 *
 * A claim never waits on a record another transaction holds: it answers `in-flight` at once, so a slow transaction
 * does not pin a connection per duplicate. It still waits on a claim of the same key that another connection is
 * inserting, one statement long.
 *
 * Create the table once, in a migration, from {@link PostgresIdempotencyStore.schema}. Nothing deletes an expired
 * record on its own: call {@link prune} on a schedule.
 */
export class PostgresIdempotencyStore implements IdempotencyStore {
  readonly #client: PostgresClient
  readonly #sql: ReturnType<typeof statements>

  /** @throws {@link ErrIdempotencyConfiguration} when `table` is not an identifier. */
  constructor(client: PostgresClient, options: PostgresIdempotencyStoreOptions = {}) {
    this.#client = client
    this.#sql = statements(checkedTable(options.table ?? DEFAULT_TABLE))
  }

  /**
   * The statements that create the table, its index, and the trigger that dates a record from its commit, one per
   * element, for a migration. Each can run again.
   */
  static schema(table: string = DEFAULT_TABLE): readonly string[] {
    const t = checkedTable(table)
    // A trigger name is never schema-qualified; the function's is, so it lives beside its table.
    // PostgreSQL folds an unquoted name to lower case: the catalog is searched under the folded one.
    const trigger = `${t.split('.').pop()!.toLowerCase()}_visible`
    return [
      `CREATE TABLE IF NOT EXISTS ${t} (
  key         text             PRIMARY KEY,
  fingerprint text             NOT NULL,
  owner       text,
  outcome     bytea,
  ttl         double precision,
  expires_at  timestamptz      NOT NULL
)`,
      `CREATE INDEX IF NOT EXISTS ${indexName(t)} ON ${t} (expires_at)`,
      `CREATE OR REPLACE FUNCTION ${t}_visible() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ${t} SET expires_at = clock_timestamp() + NEW.ttl * interval '1 millisecond'
    WHERE key = NEW.key AND outcome IS NOT NULL;
  RETURN NULL;
END $$`,
      `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${trigger}' AND tgrelid = '${t}'::regclass) THEN
    CREATE CONSTRAINT TRIGGER ${trigger} AFTER UPDATE OF outcome ON ${t}
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.outcome IS NOT NULL) EXECUTE FUNCTION ${t}_visible();
  END IF;
END $$`,
    ]
  }

  async acquire(claim: IdempotencyClaim, options?: IdempotencyStoreCallOptions): Promise<IdempotencyAcquireResult> {
    // A round finds the key taken by a live record, or takes it; it can miss both only when the record expired
    // between the two statements, and the next round then takes it.
    for (let round = 0; round < ACQUIRE_ROUNDS; round++) {
      throwIfAborted(options)
      const [claimed] = (await rowsOf(this.#client, this.#sql.acquire, [
        claim.key,
        claim.fingerprint,
        claim.owner,
        claim.lockTTL,
      ])) as [{ claim: 'taken' | 'locked' | 'missed' }]
      if (claimed.claim === 'taken') {
        return { state: 'acquired' }
      }

      if (claimed.claim === 'locked') {
        const held = await this.#peek(claim, options)
        if (held === undefined) {
          continue
        }

        return held
      }

      throwIfAborted(options)
      const found = await rowsOf(this.#client, this.#sql.find, [claim.key])
      const row = found[0] as { fingerprint: string; outcome: Uint8Array | null } | undefined
      if (row !== undefined) {
        return foundResult(row)
      }
    }

    throw new Error('Cannot acquire the idempotency record: it kept changing')
  }

  // Another transaction holds the record: a completion not yet committed, a takeover or a prune. `undefined` when the
  // record is gone by now, for the next round to take.
  async #peek(
    claim: IdempotencyClaim,
    options: IdempotencyStoreCallOptions | undefined,
  ): Promise<IdempotencyAcquireResult | undefined> {
    throwIfAborted(options)
    const peeked = await rowsOf(this.#client, this.#sql.peek, [claim.key])
    const row = peeked[0] as { fingerprint: string; outcome: Uint8Array | null; state: 'live' | 'expired' } | undefined
    if (row === undefined) {
      return undefined
    }

    // A lease, lapsed or not, that a transaction holds: its completion may yet commit. An expired record a takeover or
    // a prune holds is dead: it decides nothing about this call.
    if (row.outcome === null || row.state === 'live') {
      return foundResult(row)
    }

    return { state: 'in-flight', fingerprint: claim.fingerprint }
  }

  async extend(lease: IdempotencyLease, lockTTL: Duration, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    throwIfAborted(options)
    const extended = await rowsOf(this.#client, this.#sql.extend, [lease.key, lease.owner, lockTTL])
    return extended.length > 0
  }

  async complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    throwIfAborted(options)
    const client =
      options?.transaction === undefined ? this.#client : transactionClient(options.transaction, this.#client)
    const completed = await rowsOf(client, this.#sql.complete, [lease.key, lease.owner, outcome, ttl])
    if (completed.length > 0) {
      return true
    }

    // Strict inside a transaction: `true` would let a second one commit its effects beside the first's.
    if (options?.transaction !== undefined) {
      return false
    }

    // A statement of its own: its snapshot sees what a first write, still running as the update started, committed.
    throwIfAborted(options)
    const landed = await rowsOf(this.#client, this.#sql.landed, [lease.key, lease.owner])
    return landed.length > 0
  }

  async release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    throwIfAborted(options)
    const released = await rowsOf(this.#client, this.#sql.release, [lease.key, lease.owner])
    return released.length > 0
  }

  /**
   * Deletes up to `limit` expired records, completed ones and lapsed leases alike, and resolves how many. A holder
   * whose lapsed lease was pruned finds it gone, as if it had been taken over.
   */
  async prune(limit = 1000): Promise<number> {
    const pruned = await rowsOf(this.#client, this.#sql.prune, [limit])
    return pruned.length
  }
}

function statements(t: string) {
  const later = (param: string) => `clock_timestamp() + ${param}::double precision * interval '1 millisecond'`
  return {
    // Answers one row. `mine` locks the record, or skips it when another transaction holds it, so a lock is a word in a
    // column: a library may wrap an error, and resolve a boolean as text, where 'f' is truthy.
    acquire: `WITH held AS (SELECT 1 FROM ${t} WHERE key = $1),
mine AS (SELECT 1 FROM ${t} WHERE key = $1 FOR UPDATE SKIP LOCKED),
claimed AS (INSERT INTO ${t} AS r (key, fingerprint, owner, outcome, ttl, expires_at)
SELECT $1::text, $2::text, $3::text, NULL, NULL, ${later('$4')}
WHERE NOT EXISTS (SELECT 1 FROM held) OR EXISTS (SELECT 1 FROM mine)
ON CONFLICT (key) DO UPDATE
  SET fingerprint = EXCLUDED.fingerprint, owner = EXCLUDED.owner, outcome = NULL, ttl = NULL,
    expires_at = EXCLUDED.expires_at
  WHERE r.expires_at <= clock_timestamp()
RETURNING 1)
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM claimed) THEN 'taken'
  WHEN EXISTS (SELECT 1 FROM held) AND NOT EXISTS (SELECT 1 FROM mine) THEN 'locked'
  ELSE 'missed' END AS claim`,
    find: `SELECT fingerprint, outcome FROM ${t} WHERE key = $1 AND expires_at > clock_timestamp()`,
    peek: `SELECT fingerprint, outcome, CASE WHEN expires_at > clock_timestamp() THEN 'live' ELSE 'expired' END AS state FROM ${t} WHERE key = $1`,
    extend: `UPDATE ${t} SET expires_at = ${later('$3')} WHERE key = $1 AND owner = $2 AND outcome IS NULL RETURNING 1`,
    complete: `UPDATE ${t} SET outcome = $3, ttl = $4, expires_at = ${later('$4')} WHERE key = $1 AND owner = $2 AND outcome IS NULL RETURNING 1`,
    landed: `SELECT 1 FROM ${t} WHERE key = $1 AND owner = $2 AND outcome IS NOT NULL`,
    release: `DELETE FROM ${t} WHERE key = $1 AND owner = $2 AND outcome IS NULL RETURNING 1`,
    prune: `DELETE FROM ${t} WHERE key IN (SELECT key FROM ${t} WHERE expires_at <= clock_timestamp() LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING 1`,
  }
}

// A name cut to the limit can be one already taken, the table's own included, and IF NOT EXISTS then skips the index.
function indexName(t: string): string {
  const name = `${t.replace('.', '_')}_expires_at_idx`
  if (name.length <= MAX_IDENTIFIER) {
    return name
  }

  // Folded, as PostgreSQL folds an unquoted name.
  return `idempotency_${createHash('sha256').update(t.toLowerCase()).digest('hex').slice(0, 16)}_expires_at_idx`
}

// The table name is the only text ever put into SQL: everything else is a parameter.
function checkedTable(table: string): string {
  if (typeof table !== 'string' || !IDENTIFIER.test(table)) {
    throw new ErrIdempotencyConfiguration(
      errMessage(`Cannot use "${String(table)}" as the idempotency table: it is not an identifier`)
        .solutions(
          'Name the table with letters, digits and underscores, optionally schema-qualified: billing.idempotency',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  return table
}

function transactionClient(transaction: unknown, own: PostgresClient): PostgresClient {
  if (transaction === own) {
    throw new ErrIdempotencyConfiguration(
      errMessage(
        'Cannot complete the idempotency record in the given transaction: it is the client the store runs its own statements on',
      )
        .solutions('Pass the client that ran BEGIN, such as the PoolClient from pool.connect()')
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  if (isPool(transaction)) {
    throw new ErrIdempotencyConfiguration(
      errMessage(
        'Cannot complete the idempotency record in the given transaction: it is a connection pool, which runs each query on a connection of its own',
      )
        .solutions('Pass the client that ran BEGIN, such as the PoolClient from pool.connect()')
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  if (
    typeof transaction !== 'object' ||
    transaction === null ||
    typeof (transaction as { query?: unknown }).query !== 'function'
  ) {
    throw new ErrIdempotencyConfiguration(
      errMessage('Cannot complete the idempotency record in the given transaction: it has no query method')
        .solutions(
          'Pass an object whose query(text, values) runs in the transaction and resolves to { rows }, such as the pg client that ran BEGIN',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  return transaction as PostgresClient
}

// A `pg` Pool counts its clients; a client inside a transaction does not.
function isPool(value: unknown): boolean {
  const counts = value as { totalCount?: unknown; idleCount?: unknown } | null
  return typeof counts?.totalCount === 'number' && typeof counts.idleCount === 'number'
}

// A live record found for the key: a lease is in flight, an outcome completes it.
function foundResult(row: { fingerprint: string; outcome: Uint8Array | null }): IdempotencyAcquireResult {
  return row.outcome === null
    ? { state: 'in-flight', fingerprint: row.fingerprint }
    : { state: 'completed', fingerprint: row.fingerprint, outcome: new Uint8Array(row.outcome) }
}

// The rows a statement answered: a client that is not `pg`'s may resolve another shape.
async function rowsOf(client: PostgresClient, text: string, values: unknown[]): Promise<unknown[]> {
  const result = await client.query(text, values)
  if (!Array.isArray(result?.rows)) {
    throw new ErrIdempotencyConfiguration(
      errMessage(
        'Cannot read the rows of an idempotency statement: query did not resolve to an object with a rows array',
      )
        .solutions('Wrap the client or the transaction in an object whose query(text, values) resolves to { rows }')
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  return result.rows
}

function throwIfAborted(options: IdempotencyStoreCallOptions | undefined): void {
  if (options?.signal?.aborted) {
    throw options.signal.reason
  }
}
