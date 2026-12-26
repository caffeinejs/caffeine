# Production checklist

What to set and verify before replicas of a service share locks in production. The [guide](./distributed-locks.md)
explains each concept, and the [reference](./reference.md) holds the defaults and names.

1. Use a backend every replica shares, never `MemoryLockBackend`: it locks only within one process.
   See [Install](./distributed-locks.md#install).
2. On Redis, keep the fencing counter across a crash with the append-only file and `appendfsync always`. Redis fsyncs every write
   then, while the default `everysec` can lose up to one second of writes on a crash.
   See [Keys and fencing tokens](../README.md#keys-and-fencing-tokens).
3. On Redis, set `maxmemory-policy noeviction`, so a server at its memory limit answers writes with an out-of-memory error instead
   of evicting a lock key or the counter. See [Keys and fencing tokens](../README.md#keys-and-fencing-tokens).
4. On a Redis Cluster, give the prefix a hash tag such as `{locks}:`, and never use a prefix that begins with another
   backend's prefix. See [Backends](./reference.md#backends).
5. Build the Redis client with `disableOfflineQueue: true` and attach an `error` listener, so a lock call rejects at
   once while the server is away. See [Redis in the README](../README.md#redis).
6. On Bun, build the client with `maxRetries: 2 ** 31 - 1` as well as `enableOfflineQueue: false`: by default it stops
   reconnecting after 20 attempts and every lock call then fails until something calls its `connect()`.
   See [Redis in the README](../README.md#redis).
7. Do not await the Redis client's `connect()` at start-up: it does not resolve while the server is unreachable, so an application that
   awaits it does not start. See [Redis in the README](../README.md#redis).
8. Set `ttl` longer than the pause the work must survive: it is how soon another replica takes a key over after a crash.
   See [Renewal](./distributed-locks.md#renewal).
9. When the work calls `lock.extend()` on a lock that renews, keep `backendTimeout` below `ttl / 3`: no renewal goes out
   while that call waits for its answer. See [Configuration](./reference.md#configuration).
10. Leave renewal on unless the work must stop at `ttl`. See [Renewal](./distributed-locks.md#renewal).
11. Fence every protected write with `lock.fencingToken`: a lease alone does not stop a paused holder.
    See [Fence a write](./distributed-locks.md#fence-a-write).
12. Pass `lock.signal` to the work, so it stops when the lease is lost.
    See [Stop when the lease is lost](./distributed-locks.md#stop-when-the-lease-is-lost).
13. Listen for the `lost` event, or alert on the `distlock.lease.lost` counter, to learn that a holder outlived its lease,
    or that its key was already gone when it released it. See [Observability](./reference.md#observability).
14. Pass `keyLabel` to `instrumentDistLock` to split metrics by a bounded label: they never carry the key itself, which
    may be unbounded. See [Observability](./reference.md#observability).
15. Avoid step changes to a holder's wall clock: the holder checks the lease deadline against its own `Date.now()`, so
    a jump moves it. See [What a lease does not promise](./distributed-locks.md#what-a-lease-does-not-promise).
16. Provide the backend's client or pool with a `destroy` callback, so it closes after the lock service. Closing the
    application then releases the locks held from `acquire`, `tryAcquire`, `withLock` and `lead`, and leaves a `once` window
    standing. See [Install](./distributed-locks.md#install) and [Lock service](./reference.md#lock-service).
17. Stop the timers and consumers that take locks before the application closes: work still running under a
    lock is not waited for, and another replica can take its key. A component can wait for its own work in `onDestroy`. See [Lock service](./reference.md#lock-service).
18. Handle `ErrLockNotAcquired` with `reason: 'shutdown'` where requests take locks, for example by answering 503.
    See [Errors](./reference.md#errors).
19. On PostgreSQL, give the backend a pool of its own, so a renewal never waits for a connection the work under the lock
    holds. See [PostgreSQL in the README](../README.md#postgresql).
20. On PostgreSQL, set `connectionTimeoutMillis` and `statement_timeout` that together stay below `backendTimeout`, and
    a `query_timeout` above it and well below `ttl`: a statement that is never answered keeps its connection until then,
    and each renewal that is not answered takes one more from the pool. Attach an `error` listener to the pool.
    See [PostgreSQL in the README](../README.md#postgresql).
21. On PostgreSQL, schedule the `DELETE` of old rows: a released key keeps its row, and `once` with a key per item adds
    one per item. See [Old rows](../README.md#old-rows).
22. On PostgreSQL, after a restore or a copy to a new database, set the table's sequence to at least its last value on the
    old one before any replica takes a lock. See [Fencing tokens](../README.md#fencing-tokens).
