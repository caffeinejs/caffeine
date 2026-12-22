---
name: caffeine-distlock
description: >-
  Add a distributed lock to a Caffeine application with @caffeinejs/distlock (DistributedLock feature, DistLock,
  withLock, once, tryAcquire, fencing token, lock.signal, RedisLockBackend). Use when a job, a consumer or a request
  must run on one replica at a time, when a scheduled task runs twice across replicas, or when two instances must not
  update the same row together.
---

# Distributed lock

Use this skill when work must not run on two replicas at once. Lock keys name what they protect (`orders:rebuild`).

## Steps

1. Install the feature with a backend every replica shares: `RedisLockBackend` from
   `@caffeinejs/distlock/backend/redis`, on a `@redis/client` client created with `disableOfflineQueue: true` and an
   `error` listener. Never `MemoryLockBackend` when there is more than one replica: it locks inside one process.
2. Inject `DistLock` (`@Injectable([DistLock])`), or read it with `app.container.get(DistLock)`.
3. Pick the call:
   - `withLock(key, fn)`: one replica at a time; waits up to `wait` (5 s by default), then throws
     `ErrLockNotAcquired`.
   - `tryAcquire(key)`: one attempt; `undefined` when another replica holds the key.
   - `once(key, fn, { ttl })`: at most once per `ttl` window across replicas; `{ executed: false }` when skipped. A
     function that throws gives the key back, so another replica may run it in the same window: pass
     `releaseOnError: false` when a failed run must still close the window.
4. Pass `lock.signal` to the I/O the section does, so the work stops when the lease is lost.
5. Send `lock.fencingToken` with every write the lock protects, and have the store refuse a lower one in the same
   statement: `UPDATE … SET …, fence = $token WHERE id = $id AND fence <= $token`.

## Shape

```ts
import { Injectable } from '@caffeinejs/di'
import { DistributedLock, DistLock } from '@caffeinejs/distlock'
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { Hour } from '@caffeinejs/std/duration'
import { createClient } from '@redis/client'

const client = createClient({ url: process.env.REDIS_URL, disableOfflineQueue: true })
client.on('error', () => {})
client.connect().catch(() => {})

app.install(DistributedLock(d => d.backend(new RedisLockBackend(client))))

@Injectable([DistLock])
class Reports {
  constructor(private readonly locks: DistLock) {}

  daily(): Promise<unknown> {
    return this.locks.once('reports:daily', lock => render({ signal: lock.signal }), { ttl: 23 * Hour })
  }
}
```

## Do not

- Do not treat the lease as the only guard: a replica that pauses past it keeps running. Fence the writes.
- Do not set `backendTimeout` to a third of `ttl` or more: a renewal that times out must leave room for another.
- Do not `release()` inside a `once` action to clean up: that gives the window away and lets another replica run.
- Do not `await client.connect()` at start-up: it does not resolve while Redis is unreachable.

Guide, checklist and reference:
<https://github.com/caffeinejs/caffeine/blob/main/distlock/docs/distributed-locks.md>.
