# @caffeinejs/distlock

Distributed locks for CaffeineJS applications. The backends are their own imports:
`@caffeinejs/distlock/backend/memory` for a single process, and `@caffeinejs/distlock/backend/redis` or
`@caffeinejs/distlock/backend/redisbun` for several.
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

## License

[MIT](LICENSE)
