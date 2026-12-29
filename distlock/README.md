# @caffeinejs/distlock

Distributed locks for CaffeineJS applications. The backends are their own imports:
`@caffeinejs/distlock/backend/memory` for a single process, and `@caffeinejs/distlock/backend/redis`,
`@caffeinejs/distlock/backend/redisbun` or `@caffeinejs/distlock/backend/postgres` for several.
OpenTelemetry instruments are under `@caffeinejs/distlock/observability/otel`.
`@caffeinejs/distlock/testing` holds a clock tests drive by hand and the contract a backend proves itself with.

```sh
npm install -E @caffeinejs/distlock
```

Documentation: [guide](https://github.com/caffeinejs/caffeine/blob/main/distlock/docs/distributed-locks.md),
[production checklist](https://github.com/caffeinejs/caffeine/blob/main/distlock/docs/production-checklist.md),
[reference](https://github.com/caffeinejs/caffeine/blob/main/distlock/docs/reference.md).

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Redis

`RedisLockBackend` runs on a client from `@redis/client`, an optional peer:

```ts
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { createClient } from '@redis/client'

const client = createClient({ url: process.env.REDIS_URL, disableOfflineQueue: true })
client.on('error', () => {})
client.connect().catch(() => {})

const backend = new RedisLockBackend(client)
```

Listen for `error`: the client emits it each time the connection fails, and Node.js ends the process on an `error` event
nobody listens for.

`BunRedisLockBackend` runs on the client built into Bun. TypeScript needs `@types/bun`, an optional peer:

```ts
import { BunRedisLockBackend } from '@caffeinejs/distlock/backend/redisbun'
import { RedisClient } from 'bun'

const client = new RedisClient(process.env.REDIS_URL, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
client.connect().catch(() => {})

const backend = new BunRedisLockBackend(client)
```

Set `maxRetries`. By default Bun's client stops reconnecting after 20 attempts, about half a minute: from then on every
lock call fails, even once the server is back, until something calls `connect()` again.

With either client:

- Turn the offline queue off, as above. By default the client queues commands while the server is away, so a lock call
  waits until `backendTimeout` (5 seconds by default) and then fails with `ErrLockBackendTimeout`, instead of failing
  at once.
- Do not wait for `connect()`: it does not return while the server is down, so an application that awaits it does not
  start. Until the server answers, a lock call fails at once.
- Both backends use the same keys and scripts, so instances on Node.js and on Bun exclude each other.

### Keys and fencing tokens

Every lock has `fencingToken`, a number that grows with each acquisition of a key. Send it with each write the lock
protects, and have the store compare it and write in one step, refusing a number lower than the last one it accepted
for the data this key protects. Once a newer holder's write has landed, that refuses the writes of a holder that paused
past its lease; one that lands before is accepted.

A lock is kept at `<prefix>k:<key>`, and one counter for every key at `<prefix>f`. The prefix is `locks:` by default, so
`locks:k:order:1` and `locks:f`. Both backends take it as an option:

```ts
const backend = new RedisLockBackend(client, { prefix: 'billing:locks:' })
```

`BunRedisLockBackend` takes the same option.

What the server needs for the counter to hold:

- Persistence. `appendonly yes` with `appendfsync always` is the only setting under which a crash loses no increment.
  With `everysec`, or with RDB alone, a crash can bring the counter back lower, and it then hands out numbers already in
  use. Without persistence it starts again at 1.
- `maxmemory-policy noeviction`. Any other policy may drop a lock key, and an `allkeys-*` one the counter.
- A failover to a replica that missed an increment repeats a number.

On a Redis Cluster, give the prefix a hash tag, such as `{locks}:`. Without one an acquisition fails with `CROSSSLOT`
whenever its lock and the counter hash to different slots, which is nearly always. With one, the counter and every lock
are in one slot, so one shard serves all locks.

Two backends whose prefixes begin one with the other, such as `locks:` and `locks:k:`, can collide: choose prefixes that
do not.

A new prefix starts its counter at 1, and a lock held under the old prefix does not exclude one taken under the new.
Stop every instance that uses the old prefix and wait for their locks to be released, then copy the counter,
`SET <new prefix>f <value of the old one>`, and start the instances on the new prefix. Never set a counter that is
already in use to a lower value.

## PostgreSQL

`PostgresLockBackend` keeps one row per key in a table. It imports no driver: it takes a `pg` pool, or the client of
any library wrapped as a `PostgresLockClient`, and never connects or closes it.

```ts
import { PostgresLockBackend } from '@caffeinejs/distlock/backend/postgres'
import pg from 'pg'

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 2_000,
  statement_timeout: 2_000,
  query_timeout: 8_000,
})
pool.on('error', () => {})

const backend = new PostgresLockBackend(pool)
```

Listen for `error`: the pool emits it when an idle connection fails, and Node.js ends the process on an `error` event
nobody listens for.

Create the table in a migration that runs once, before any replica starts:

```ts
for (const statement of PostgresLockBackend.schema()) {
  await pool.query(statement)
}
```

The table is `distlock_locks` by default. Another name, optionally schema-qualified, goes to both:
`PostgresLockBackend.schema('billing.locks')` and `new PostgresLockBackend(pool, { table: 'billing.locks' })`. A name
that is not an identifier of at most 63 characters is refused with `ErrDistLockConfiguration`. In a table created another
way, `fencing_token` must own its sequence, as a `GENERATED BY DEFAULT AS IDENTITY` or a `serial` column does.

An application reads the table once as it starts. When it cannot, because the table is missing or the database is away,
start-up fails with `ErrDistLockConfiguration`, whose `cause` is the client's error. An application that has to start
while the database is away turns the check off, and its lock calls fail until the database is back:

```ts
const backend = new PostgresLockBackend(pool, { checkOnStart: false })
```

What the backend needs:

- A pool of its own. A lock renews in the background, and a renewal that finds every connection busy with the work under
  the locks loses the lock.
- Three timeouts. `backendTimeout` (5 seconds by default) ends the wait for a statement, not the statement. Keep
  `connectionTimeoutMillis` and `statement_timeout` together below it, and `query_timeout` above it and well below the
  lease: a statement that is never answered keeps its connection until then, and each renewal that is not answered takes
  one more from the pool.
- A client outside any transaction, under `READ COMMITTED`, PostgreSQL's default. Other replicas see a lock only once its
  statement commits.
- When a role other than the table's owner takes the locks: `SELECT`, `INSERT` and `UPDATE` on the table, `USAGE` on its
  sequence, `distlock_locks_fencing_token_seq`, and `USAGE` on the schema when it is not `public`.

Build keys from valid text without NUL characters, and keep them short: PostgreSQL refuses a key that holds a NUL or is
too large for the index, a few kilobytes, and two keys that differ only in a malformed character can be one key.

An attempt on a held key still writes to the database: it locks the row and draws a number from the sequence. Raise
`retryDelay` for a key many callers wait for.

### Another library

Wrap its client in an object whose `query(text, values)` runs `text`, with `$1` to `$3` as placeholders for strings and
numbers, and resolves to `{ rows }`, each row an object. For postgres.js:

```ts
import { PostgresLockBackend, type PostgresLockClient } from '@caffeinejs/distlock/backend/postgres'
import postgres from 'postgres'

const sql = postgres(process.env.DATABASE_URL!)
const client: PostgresLockClient = {
  query: async (text, values = []) => ({ rows: await sql.unsafe(text, values as string[]) }),
}

const backend = new PostgresLockBackend(client)
```

### Old rows

A key keeps its row after its release, so a later holder never gets a lower fencing token. `once` with a key per item,
such as `webhook:<id>`, therefore adds a row per item. Schedule a statement that deletes the rows that expired a day ago
or more:

```sql
DELETE FROM distlock_locks WHERE expires_at < now() - interval '1 day'
```

It never touches a key that is held. The role that runs it needs `SELECT` and `DELETE` on the table.

### Fencing tokens

Every key draws its `fencingToken` from the table's one sequence, so the numbers have gaps. What can hand one out again:

- A failover to an asynchronous replica that missed the last commits. It can also give a held key to a second holder.
- A restore or a copy, such as logical replication, that brings the rows along and leaves the sequence behind. Before any
  replica takes a lock on the new database, set its sequence to at least the last value of the old one:
  `SELECT setval('distlock_locks_fencing_token_seq', <last value>)`.

## License

[MIT](LICENSE)
