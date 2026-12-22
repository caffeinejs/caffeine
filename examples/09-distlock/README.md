# Distributed lock

Two replicas of one application share Redis locks. Both run in this process, each with its own Redis client and its own
application, as two processes on two machines would. The example runs three things, one after the other:

1. **A job on a timer, run once per window.** Each replica calls `once('reports:hourly', …)` every second, four times.
   One replica runs the report and the other skips it. The key stays taken for 1.5 seconds, so the next tick skips on
   both replicas and the one after finds it free.
2. **A section one replica at a time.** Both replicas take `withLock('stock:sku-1', …)` five times each and take one
   from a stock of 10. The stock ends at 0, and the writes never overlap.
3. **A paused holder.** Replica `a` takes `stock:sku-2`, a stock of 10, for one second without renewal and reads it.
   Then it goes quiet, as a process paused
   past its lease would. Its signal aborts with an `ErrLockLost` whose `reason` is `lapsed`. Replica `b` takes the key
   and writes with a higher fencing token, and then `a` writes with the token it still holds. The store refuses that
   write because its token is lower than the last one it accepted.

The store is an in-memory `FencedStore` that stands in for a database's
`UPDATE … WHERE fence <= $token`. Fencing is the part that holds when a lease does not: the lock alone cannot stop a
holder that paused.

## Run it

From the repository root, with Docker running:

```sh
make example:distlock
```

It starts Redis in Docker, builds the packages and runs `index.ts`. To use a Redis you already run, set `REDIS_URL`
(default `redis://localhost:6379`) and, once the packages are built (`npm run build`), run:

```sh
REDIS_URL=redis://localhost:6379 npm start -w @caffeinejs/example-distlock
```

Stop the Redis the make target started with:

```sh
make redis-down
```

## Typical output

`[a|b]` is whichever replica won the key: it varies from run to run, and a skip is on the other one. `<n>` and `<m>`
are fencing tokens. They keep growing across runs, because the counter `locks:f` stays in Redis.

```text
--- once: a job on a timer ---
[a|b] tick 1: ran the report
[b|a] tick 1: skipped
[a] tick 2: skipped
[b] tick 2: skipped
[a|b] tick 3: ran the report
[b|a] tick 3: skipped
[a] tick 4: skipped
[b] tick 4: skipped
--- withLock: one replica at a time ---
stock:sku-1 = 0
--- a paused holder: the store refuses its stale write ---
[a] lease lost: lapsed
[b] wrote with token <n>: true
[a] wrote with token <m>: false (refused)
```

Within a tick the two lines can come in either order, and a tick's lines can arrive after the next tick's when Redis
answers slowly. The lock service also logs a `warn` when the lease of `a` runs out in the third part; the application
sets that logger by default, so those lines are not listed above.
