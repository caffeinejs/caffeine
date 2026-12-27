# Run work on one replica at a time

This guide starts from the duplicate-run problem and goes through taking a lock, running work once per window,
leader election, renewal, stopping when a lease is lost, fencing a write, and what a lease does not promise. The
[production checklist](./production-checklist.md) and the [reference](./reference.md) follow it.

## The problem

A service runs as several replicas. A job that fires on a timer fires on every one of them, and two replicas that handle
requests for the same row can both update it. Without something they share, each replica does the work as if it were
alone.

A distributed lock is a key in a store every replica reaches. The replica that takes the key does the work, and the
others skip it or wait for it.

## Install

```sh
npm install -E @caffeinejs/distlock @redis/client
```

The backend has no default. `MemoryLockBackend` from `@caffeinejs/distlock/backend/memory` keeps its keys in one
process, so it locks only the code that shares its instance: use it in tests and for a service that runs a single
replica. Replicas need a backend they share, such as Redis:

```ts
import { createApplication } from '@caffeinejs/application'
import { Configuration, OnLifecycle, Provides, token } from '@caffeinejs/di'
import { DistLockBackend, DistributedLock } from '@caffeinejs/distlock'
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import { createClient, type RedisClientType } from '@redis/client'

export const kRedis = token<RedisClientType>(Symbol('redis'))

@Configuration()
class LockConfig {
  @OnLifecycle({ destroy: client => client.close() })
  @Provides(kRedis)
  redis(): RedisClientType {
    const client: RedisClientType = createClient({ url: process.env.REDIS_URL, disableOfflineQueue: true })
    client.on('error', error => console.error('redis', error))
    client.connect().catch(error => console.error('redis connect', error))

    return client
  }

  @Provides(DistLockBackend, [kRedis])
  backend(client: RedisClientType): DistLockBackend {
    return new RedisLockBackend(client)
  }
}

const app = createApplication().install(DistributedLock(d => d.backend(DistLockBackend)))
await app.run()
```

`LockConfig` declares the client and the backend that uses it, and `d.backend(DistLockBackend)` tells the lock service to
use that backend. The backend never connects or closes the client. Three settings matter:

1. `disableOfflineQueue: true` makes a command reject at once while the client is disconnected. Without it the client
   queues the command, and a lock call waits until `backendTimeout` and then fails with `ErrLockBackendTimeout`.
2. The `error` listener is required: the client emits `error` each time the connection fails, and Node.js ends the
   process on an `error` event nobody listens for.
3. The snippet does not await `connect()`. While the server is unreachable `connect()` does not resolve, because the
   client keeps retrying, so an application that awaited it would not start. Until the server answers, a lock call
   rejects at once.

`destroy` closes the client when the application closes. The lock service depends on the client, so it closes first and
releases its keys while the client still works.

For the Bun client, `BunRedisLockBackend`, see [Redis in the package README](../README.md#redis). For replicas that share
a PostgreSQL database, `PostgresLockBackend`, see [PostgreSQL](../README.md#postgresql).

## Inject the service

The feature binds the lock service under `DistLock`, which is both the injection key and the type:

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'

@Injectable([DistLock])
class Reports {
  constructor(private readonly locks: DistLock) {}
}
```

The snippets below call `this.locks`, the `DistLock` injected this way.

A second lock service, on a backend of its own, is installed under a name, beside the unnamed one and before the
application starts, and injected with `IDistLock(name)`:

```ts
import { createApplication } from '@caffeinejs/application'
import { Configuration, Injectable, Provides, token } from '@caffeinejs/di'
import { DistLockBackend, DistributedLock, IDistLock } from '@caffeinejs/distlock'
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import type { RedisClientType } from '@redis/client'

const kReportsBackend = token<DistLockBackend>(Symbol('reports-backend'))

@Configuration()
class ReportsLockConfig {
  @Provides(kReportsBackend, [kRedis])
  backend(client: RedisClientType): DistLockBackend {
    return new RedisLockBackend(client, { prefix: 'reports:' })
  }
}

const app = createApplication()
  .install(DistributedLock(d => d.backend(DistLockBackend)))
  .install(DistributedLock('reports', d => d.backend(kReportsBackend)))

@Injectable([IDistLock('reports')])
class Exports {
  constructor(private readonly locks: IDistLock) {}
}
```

`kRedis` is the client from [Install](#install). Two lock services share locks and fencing tokens when they share a backend, the same Redis store and prefix, or the same PostgreSQL table. The unnamed one
stays under `DistLock`, which is also `IDistLock()`.

## Take a lock

`withLock` takes the key, runs the function and releases the key in a `finally`, on success and on a throw alike. A
release that fails is logged and does not change what the call resolves or rejects with:

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'

@Injectable([DistLock])
class InvoiceExport {
  constructor(private readonly locks: DistLock) {}

  run(): Promise<number> {
    return this.locks.withLock('invoices:export', async () => {
      const response = await fetch('https://billing.example.com/export', { method: 'POST' })
      return response.status
    })
  }
}
```

`acquire` retries until it takes the key, then returns the `Lock` for you to release. It retries for `wait`, 5 seconds
unless you set another, pausing between attempts, and then rejects with `ErrLockNotAcquired` whose `reason` is
`'taken'`. The call can take up to `wait` plus one `backendTimeout`, and one more when the backend grants a key late and
the service hands it back.

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'
import { Second } from '@caffeinejs/std/duration'

@Injectable([DistLock])
class StockReconciler {
  constructor(private readonly locks: DistLock) {}

  async reconcile(): Promise<void> {
    const lock = await this.locks.acquire('stock:reconcile', { wait: 10 * Second })
    try {
      await fetch('https://stock.example.com/reconcile', { method: 'POST' })
    } finally {
      await lock.release()
    }
  }
}
```

A `Lock` is also an async disposable, so `await using` releases it when the scope ends. The same method, shorter:

```ts
async reconcile(): Promise<void> {
  await using lock = await this.locks.acquire('stock:reconcile', { wait: 10 * Second })
  await fetch('https://stock.example.com/reconcile', { method: 'POST' })
}
```

When a lock service releases a key, or loses its lease, it wakes one of the callers waiting for that key on it: the one
that has waited longest, among those in a pause. The others try again after their own pauses. So while a key passes
between callers of one lock service, they are served roughly in the order they came, though a caller that asks at that
moment can still take it first. A key that another replica releases wakes nobody here: each caller tries again after its
own pause, in no set order.

A lock belongs to the call that took it, not to the code running under it. `withLock('stock:reconcile', …)` called
inside `withLock('stock:reconcile', …)` waits for itself: as long as the outer call keeps the key, the inner one cannot
take it, and rejects with `ErrLockNotAcquired` once `wait` runs out. Pass the `Lock` to the code that needs it instead of
taking the key again.

`tryAcquire` makes one attempt and returns `undefined` when another holder has the key:

```ts
async reconcileIfFree(): Promise<void> {
  const lock = await this.locks.tryAcquire('stock:reconcile')
  if (lock === undefined) {
    console.log('another replica is reconciling')
    return
  }

  try {
    await fetch('https://stock.example.com/reconcile', { method: 'POST' })
  } finally {
    await lock.release()
  }
}
```

## Run at most once per window

A job that fires on every replica every minute should run once per minute across all of them, and a replica that comes
up late should not repeat what another did a moment ago. `once` does that: it resolves `{ executed: true, result }` on
the replica that ran the function and `{ executed: false }` on every other caller:

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'
import { Minute } from '@caffeinejs/std/duration'

@Injectable()
class Mailer {
  async send(subject: string): Promise<void> {
    const response = await fetch('https://mail.example.com/send', { method: 'POST', body: subject })
    if (!response.ok) {
      throw new Error(`the mail was not sent: ${response.status}`)
    }
  }
}

@Injectable([DistLock, Mailer])
class DailyDigest {
  constructor(
    private readonly locks: DistLock,
    private readonly mailer: Mailer,
  ) {}

  async run(): Promise<boolean> {
    const { executed } = await this.locks.once('digest:daily', () => this.mailer.send('Daily digest'), {
      ttl: 10 * Minute,
    })

    return executed
  }
}
```

When the function succeeds, `once` does not release the key. What is left of the lease is the window that keeps a later
caller out as well as a concurrent one, and it is measured from the moment the key was taken, not from when the
function finished, so a job on a fixed period does not drift. The window is `ttl`, which falls back to the configured
one.

When the function throws, `once` releases the key by default, so another replica can try inside the window. Pass
`releaseOnError: false` to keep the window after a failure.

Renewal is off for `once`. Pass `renew: true` when the function can outlive `ttl`: the window then ends one `ttl` after
the last renewal rather than after the acquisition. The `Lock` the function receives stops protecting the work when the
function returns: `lock.signal` aborts, and `release()` and `extend()` do nothing from then on. Calling
`lock.release()` inside the function gives the window up.

## Lead for as long as the replica runs

Some work belongs to one replica for as long as that replica lives, such as the one connection a supplier's feed allows.
`lead` takes part in an election for a key: one replica leads, and the others keep trying to take over. The leader holds
the key and renews it:

```ts
import { Injectable, type OnBootstrap, type OnDestroy } from '@caffeinejs/di'
import { DistLock, type Election } from '@caffeinejs/distlock'

@Injectable([DistLock])
class StockFeed implements OnBootstrap, OnDestroy {
  #election: Election | undefined
  #socket: WebSocket | undefined

  constructor(private readonly locks: DistLock) {}

  onBootstrap(): void {
    this.#election = this.locks.lead('stock:feed', {
      onAcquired: () => {
        this.#socket = new WebSocket('wss://stock.example.com/feed')
      },
      onLost: () => this.#socket?.close(),
    })
  }

  async onDestroy(): Promise<void> {
    await this.#election?.stop()
  }
}
```

`lead` returns at once. `onAcquired` runs when this replica becomes the leader, and `onLost` when it stops leading, each
with the lock it leads under. Neither is awaited. When `onAcquired` fails, the failure is logged and the key released, so
another replica can lead, and this one tries again.

`stop()` leaves the election and releases the key, so another replica takes over at its next attempt. Without it, the key
is released when the lock service is disposed. A replica that does not lead stops trying by itself before a running
application destroys its components.

A leader that crashes keeps the key until its lease runs out, and the others try for it about every third of `ttl`. With
the same `ttl` on every replica and a backend that answers quickly, nobody leads for up to about `ttl` plus a third of
it, which is 40 seconds with the default. The time the backend takes to answer an attempt comes on top.

Call `lead` once for each key and share the election: two calls in one process compete like two replicas, and the second
on one lock service logs a warning. Name the key after the role, not after an item such as an order, because it is held
or tried for until the election ends.

To see who leads, listen for `leadershipAcquired` and `leadershipLost` on the lock service's `events`, or record the
metric `distlock.leading` with `instrumentDistLock`: it is 1 while this process leads and 0 while it follows. With
several elections, pass `keyLabel` to tell them apart.

### Run a recurring job on the leader

`election.lock` is the lock this replica leads under, or `undefined` while it does not lead. A timer that reads it runs a
job on one replica:

```ts
import { Injectable, type OnBootstrap, type OnDestroy } from '@caffeinejs/di'
import { DistLock, type Election, type Lock } from '@caffeinejs/distlock'
import { Hour } from '@caffeinejs/std/duration'

@Injectable([DistLock])
class HourlyReport implements OnBootstrap, OnDestroy {
  #election: Election | undefined
  #timer: NodeJS.Timeout | undefined
  #run: Promise<void> | undefined

  constructor(private readonly locks: DistLock) {}

  onBootstrap(): void {
    this.#election = this.locks.lead('reports:hourly')
    this.#timer = setInterval(() => this.#tick(), 1 * Hour)
  }

  async onDestroy(): Promise<void> {
    clearInterval(this.#timer)
    await this.#run
    await this.#election?.stop()
  }

  #tick(): void {
    const lock = this.#election?.lock
    if (lock === undefined || this.#run !== undefined) {
      return
    }

    this.#run = this.#build(lock)
      .catch(error => console.error('hourly report', error))
      .finally(() => {
        this.#run = undefined
      })
  }

  async #build(lock: Lock): Promise<void> {
    await fetch('https://reports.example.com/hourly', { method: 'POST', signal: lock.signal })
  }
}
```

1. A tick is skipped while another replica leads, before the first attempt is answered, and while the last run goes on.
   A skipped tick is not made up for, so write a job that does everything that is due.
2. The lease is still renewed while `onDestroy` waits for the run, for as long as the application's shutdown budget
   allows. To stop the run instead, leave `await this.#run` out: `stop()` then aborts `lock.signal`.
3. A run that ignores `lock.signal` can overlap the next leader's run after a lost lease. Pass the signal on, and
   [fence the writes](#fence-a-write).
4. `lock.signal` lasts as long as the leadership. Remove a listener that a run adds to it when the run ends.

Use [`once`](#run-at-most-once-per-window) instead when each window must run at most once, whichever replica runs it.

## Renewal

`acquire`, `tryAcquire`, `withLock` and `lead` renew the lease in the background for as long as the lock is held, nominally
every third of `ttl`. A holder that is working keeps the key however long the work takes, and a holder that crashes
stops renewing, so `ttl` is how soon another replica takes the key over after a crash. It is not a limit on how long
the work may run.

A background renewal is given the shorter of `backendTimeout` and a third of the lease. One that takes longer is logged
as a backend failure, and the next one goes out at its time, a third of the lease after the last. An answer that comes
late still counts: a grant moves the deadline later, a refusal ends the lease.

An explicit `lock.extend()` is given `backendTimeout`, the wait for the extension before it included. While it waits for
its answer no renewal goes out, so keep `backendTimeout` below a third of `ttl` when the work calls `lock.extend()` on a
lock that renews.

`renew: false` lets the lease run out `ttl` after it was taken or last extended, whatever the holder is doing. Use it
when the work must stop at `ttl`, and call `lock.extend()` to push the deadline out:

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'
import { Minute } from '@caffeinejs/std/duration'

@Injectable([DistLock])
class NightlyImport {
  constructor(private readonly locks: DistLock) {}

  async run(files: string[]): Promise<void> {
    await using lock = await this.locks.acquire('import:nightly', { ttl: 5 * Minute, renew: false })

    for (const file of files) {
      await fetch(`https://import.example.com/${file}`, { method: 'POST', signal: lock.signal })

      // `false` means the lease was already lost.
      if (!(await lock.extend(5 * Minute))) {
        return
      }
    }
  }
}
```

## Stop when the lease is lost

A lease is lost when the backend refuses to extend it because another holder has the key, or when it runs out before a
renewal is confirmed. Pass `lock.signal` to the calls the work makes, and they stop:

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock, ErrLockLost } from '@caffeinejs/distlock'

@Injectable([DistLock])
class RatesRefresh {
  constructor(private readonly locks: DistLock) {}

  async run(): Promise<void> {
    try {
      await this.locks.withLock('rates:refresh', async lock => {
        await fetch('https://rates.example.com/refresh', { method: 'POST', signal: lock.signal })
      })
    } catch (error) {
      if (!(error instanceof ErrLockLost)) {
        throw error
      }

      console.warn(`lost ${error.key}: ${error.reason}`)
    }
  }
}
```

The signal aborts with an `ErrLockLost` whose `reason` is `'taken'` when the backend refused the extension and
`'lapsed'` when the lease ran out. It aborts with the platform's `AbortError` when the lock is released, by its holder or
because the lock service is disposed. A timer notices a lease that runs out, so code that blocks the event loop past
the deadline is told once it yields. Read `lock.lost` to poll instead of listening to the signal.

A loss can also show only at the release. When the work ends before the lock's first renewal, the release is the first call
to learn that the store lost the key. The work is done by then, so `withLock` still returns what its function returned, and
`lock.release()` resolves `false` when you call it yourself. The `lost` event reports it like any other loss.

`withLock` does not stop its function when the lease is lost: the function stops only if the calls it makes take the
signal. To react in one place, listen for the `lost` event where the lock service is installed:

```ts
const app = createApplication().install(
  DistributedLock(d =>
    d.backend(DistLockBackend).on('lost', ({ key, reason, renewal }) => {
      console.warn('lease lost', { key, reason, renewal })
    }),
  ),
)
```

## Fence a write

Stopping the holder is not enough, because a holder can be paused past its lease and write anyway. Make the store refuse
it. Every `Lock` has `fencingToken`, a number that grows with every acquisition of its key. Send it with each write the
lock protects, and have the store compare it and write in one step, refusing a number lower than the last one it
accepted for the data this key protects. Once a newer holder's write has landed, that refuses the writes of a holder
that paused past its lease; one that lands before is accepted.

In SQL the comparison is the `WHERE` clause of the write:

```sql
UPDATE stock SET qty = $1, fence = $2 WHERE sku = $3 AND fence <= $2
```

Zero rows updated means a newer holder wrote first. `Pool` is the application's own PostgreSQL pool, provided by a
`@Configuration` class as the Redis client is in [Install](#install):

```ts
import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'
import { Pool } from 'pg'

@Injectable([DistLock, Pool])
class StockWriter {
  constructor(
    private readonly locks: DistLock,
    private readonly pool: Pool,
  ) {}

  async setQuantity(sku: string, qty: number): Promise<void> {
    await this.locks.withLock(`stock:${sku}`, async lock => {
      const { rowCount } = await this.pool.query(
        'UPDATE stock SET qty = $1, fence = $2 WHERE sku = $3 AND fence <= $2',
        [qty, lock.fencingToken, sku],
      )

      if (rowCount === 0) {
        throw new Error('a newer holder wrote first')
      }
    })
  }
}
```

Fence with `fencingToken`, never with `holderID`: the holder ID is the secret the holder extends and releases the key
with, and it does not grow.

## What a lease does not promise

A lease is a promise made by the lock store, not by the process that holds it. Take a key at 0 seconds with a lease of
30 seconds, and let the holder pause for 40 seconds, because of a stalled garbage collection, a suspended virtual
machine or a network that went quiet. The lease ends at 30 seconds, another replica takes the key and starts writing,
and the paused holder resumes at 40 seconds still believing it holds the lock, and writes too. Renewal does not help,
because a paused process renews nothing. Only a fenced write is refused, and only once the newer holder's write has
landed: a write that lands before it is accepted.

A fencing token is only as good as the counter it comes from. The Redis counter can hand a number out again when the
server that comes back lacks an increment it acknowledged, after a failover to a replica that missed it or a crash
before it reached disk. The PostgreSQL sequence can after a failover to an asynchronous replica, or a copy of the table
that left the sequence behind. `MemoryLockBackend` starts its counter again at 1 in every new instance. The holder computes the
deadline from its own clock when it sends the call and checks it against `Date.now()`, so a jump of its wall clock moves
the deadline. One Redis or PostgreSQL server is not a quorum: a failover to a replica that had not received a key can give the key to
a second holder while the first still believes it holds it.

## Test code that takes a lock

A test that waits for a lease to run out is slow and flaky. `ManualClock` from `@caffeinejs/distlock/testing` moves only
when the test calls `advance`. Build the class under test with a lock service on that clock. This tests `DailyDigest`
from [Run at most once per window](#run-at-most-once-per-window), with a mailer that sends nothing:

```ts
import { newNoopLogger } from '@caffeinejs/application/logger'
import { CaffeineDistLock, DEFAULT_DIST_LOCK_OPTIONS } from '@caffeinejs/distlock'
import { MemoryLockBackend } from '@caffeinejs/distlock/backend/memory'
import { ManualClock } from '@caffeinejs/distlock/testing'
import { Minute } from '@caffeinejs/std/duration'
import { expect } from 'vitest'

const clock = new ManualClock()
const locks = new CaffeineDistLock(
  new MemoryLockBackend({ clock }),
  { ...DEFAULT_DIST_LOCK_OPTIONS, clock },
  newNoopLogger(),
)
const digest = new DailyDigest(locks, { send: async () => {} })

expect(await digest.run()).toBe(true)
expect(await digest.run()).toBe(false) // still inside the window

await clock.advance(10 * Minute)
expect(await digest.run()).toBe(true)
```

The same clock makes a lease run out:

```ts
import { ErrLockLost } from '@caffeinejs/distlock'
import { Second } from '@caffeinejs/std/duration'

const lock = await locks.acquire('k', { ttl: 30 * Second, renew: false })
await clock.advance(30 * Second)

expect(lock.signal.reason).toBeInstanceOf(ErrLockLost)
expect(lock.signal.reason.reason).toBe('lapsed')

await locks.onDestroy()
```

Give the lock service and `MemoryLockBackend` the same clock: a lease stamped on one clock and judged on another runs out
at the wrong time, and nothing reports it. A test that starts the application passes the clock to the builder instead,
`d.clock(clock)`.

A lock that renews stays held for as long as the clock moves. `ManualClock` drives only work that settles without
I/O, such as the memory backend's. A backend that talks to a server keeps its own clock.

## Next

1. [Production checklist](./production-checklist.md): what to set before the replicas share a real backend.
2. [Reference](./reference.md): defaults, configuration, error codes, events, metrics and the backend contract.
