# Reference

Defaults, configuration, error codes, event and metric names, the Redis key layout, the PostgreSQL table and the backend contract. A
signature is one line here, with its contract beside it. The [guide](./distributed-locks.md) explains how the pieces fit,
and the [production checklist](./production-checklist.md) lists what to set.

## Lock service

`DistLock` is the injection key and the type of the service the `distlock` feature publishes. A lock service installed under a name is injected with `IDistLock(name)`; `IDistLock()` is `DistLock`. `lead` returns at once and throws on an empty key or a `ttl` out of range. Every other call below rejects
with a backend's own error as it came, and with the reason of the caller's `signal` when it aborts while the key is
being taken. `withLock` and `once` also reject with the error their function throws, and a failed release after the
function is logged, not thrown. The `signal` option cancels only the acquisition: once the function runs, it stops only
if it takes a signal of its own or `lock.signal`.

| Call                                                                                      | Resolves with                                                                       | Rejects with                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tryAcquire(key: string, options?: AcquireOptions): Promise<Lock \| undefined>`           | The `Lock`, or `undefined` when the key is held                                     | `ErrDistLockConfiguration` (empty key, or a `ttl` out of range), `ErrLockFencingToken`, `ErrLockBackendTimeout`                                                                  |
| `acquire(key: string, options?: AcquireOptions): Promise<Lock>`                           | The `Lock`, once the key is taken                                                   | `ErrDistLockConfiguration` (empty key, or a `ttl`, `wait` or `retryDelay` out of range), `ErrLockNotAcquired`, `ErrLockFencingToken`, `ErrLockBackendTimeout`                    |
| `withLock<T>(key: string, fn: (lock: Lock) => T \| Promise<T>, options?: AcquireOptions)` | What `fn` returns, after the key is released                                        | The same as `acquire`                                                                                                                                                            |
| `once<T>(key: string, fn: (lock: Lock) => T \| Promise<T>, options?: OnceOptions)`        | `OnceResult<T>`: `{ executed: true, result }` or `{ executed: false }`              | `ErrDistLockConfiguration` (empty key, or a `ttl` out of range), `ErrLockNotAcquired` (only `reason: 'shutdown'`, `wait` of `0`), `ErrLockFencingToken`, `ErrLockBackendTimeout` |
| `lead(key: string, options?: LeadOptions): Election`                                      | Returns an `Election` at once                                                       | Throws `ErrDistLockConfiguration` (empty key, or a `ttl` out of range)                                                                                                           |
| `events: LockEvents`                                                                      | A typed `EventEmitter` of what the service did, see [Observability](#observability) | Not a call                                                                                                                                                                       |

Details that the table does not carry:

1. `tryAcquire` resolves `undefined` also when the backend granted the key only after its lease had run out, in which
   case the service hands the key back, and once the service is disposed. It reads `ttl`, `renew` and `signal` from its
   options and ignores `wait` and `retryDelay`. It takes at most one `backendTimeout`, and one more when the service
   hands a key back.
2. Taking the key, in `acquire` and in `withLock`, takes at most `wait` plus one `backendTimeout`, and one more when the
   backend grants a key the service hands back: one whose lease had run out, with an invalid fencing token, or granted while the service was
   being disposed. The function `withLock` runs, and the release after it, take time beyond that bound. An attempt
   that times out or fails is not retried. When a lock on the same key is released by the service, or loses its lease,
   one waiting caller tries again at once: the one that has waited longest among those in a pause. The others try again
   after their own pauses.
3. `once` does not wait. When the function throws, it releases the key unless `releaseOnError` is `false`, then rethrows.
4. `lead` makes one attempt at once and then one about every third of its `ttl`, for as long as this replica does not
   lead. A failed attempt is logged and tried again. In an application started with `run()`, a replica that does not lead
   stops trying before the components are destroyed, and in any other once the service is disposed. A second `lead` for
   a key on one lock service, while the first was not stopped, logs a warning.

`Election` is one replica's part in a leader election:

| Member                    | Meaning                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lock: Lock \| undefined` | The lock this replica leads under, or `undefined` while it does not lead.                                                                                                                                                                         |
| `stop(): Promise<void>`   | Leaves the election, and releases the key when this replica leads. Waits for the attempt or the release the election has under way, for at most twice `backendTimeout`, but not for a release the holder of `lock` started itself. Never rejects. |

`Lock` is a lease this process currently holds:

| Member                                     | Meaning                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key: string`                              | The key the lock was taken on.                                                                                                                                                                                                                                                                                                                                                    |
| `fencingToken: number`                     | Grows with every acquisition of the key. Send it with each write the lock protects.                                                                                                                                                                                                                                                                                               |
| `holderID: string`                         | The secret this holder extends and releases the key with. It does not grow, so never fence a write with it.                                                                                                                                                                                                                                                                       |
| `leaseID: number`                          | Identifies this lease in every event it produces.                                                                                                                                                                                                                                                                                                                                 |
| `expiresAt: number`                        | Epoch milliseconds the lease is good until, as the backend reported it.                                                                                                                                                                                                                                                                                                           |
| `signal: AbortSignal`                      | Aborts with `ErrLockLost` when the lease is lost, and with the platform's `AbortError` when the lock is released.                                                                                                                                                                                                                                                                 |
| `lost: boolean`                            | Whether the lock no longer protects the work: the lease ran out, the backend refused to extend it, the lock was released, or the `once` function it was handed to ended.                                                                                                                                                                                                          |
| `extend(ttl?: Duration): Promise<boolean>` | Extends the lease to at least `ttl` from now, or by the duration it has when `ttl` is omitted. `false` means the lock was already lost. Rejects with `ErrLockBackendTimeout`, and with `ErrDistLockConfiguration` for a `ttl` out of range.                                                                                                                                       |
| `release(): Promise<boolean>`              | Releases the key while this holder still has it. `true` when this call freed the key, `false` when the lease had been lost, the lock was released already, or its `once` function has ended. Releasing twice is harmless. Rejects with `ErrLockBackendTimeout`, unless `signal` had already aborted with `ErrLockLost`: a release that fails then is logged and resolves `false`. |
| `[Symbol.asyncDispose](): Promise<void>`   | Calls `release()`, for `await using`.                                                                                                                                                                                                                                                                                                                                             |

`CaffeineDistLock` is the class behind the `DistLock` key. Construct one directly to use the package without an
application. Its `options` are the defaults a call falls back to, and `newNoopLogger()` keeps it silent:

```ts
import { newNoopLogger } from '@caffeinejs/application/logger'
import { CaffeineDistLock, DEFAULT_DIST_LOCK_OPTIONS } from '@caffeinejs/distlock'
import { MemoryLockBackend } from '@caffeinejs/distlock/backend/memory'

const locks = new CaffeineDistLock(new MemoryLockBackend(), DEFAULT_DIST_LOCK_OPTIONS, newNoopLogger())

await locks.withLock('orders:rebuild', () => 'done')
await locks.onDestroy()
```

Its constructor is `(backend: DistLockBackend, options: DistLockOptions, log: Logger)`, and `backend`, `options` and `log`
are read-only members.

`onDestroy()` is what the container calls when it is disposed. It grants nothing from then on, wakes the callers still
waiting for a key, and releases the locks held from `tryAcquire`, `acquire`, `withLock` and `lead`, whose signals abort.
It does not wait for work still running under one. A `once` window stays standing: it is no longer renewed, and a
function still running under it is told when its lease runs out. It waits for the releases it sends, for the extensions
on the wire that have not timed out, and for the hand-backs on the wire, for at most twice `backendTimeout`. It does not
wait for a release a holder had already sent, nor for an extension of a `once` window that does not renew. A release
that fails is logged, and its key is left to its lease. Once it resolves, the service writes to the store only to hand
back a key granted to an attempt still on the wire, and for a `once` function still running, whose own `extend()` and
`release()` go out, and so does the release that follows when it throws.

## Options

`AcquireOptions` is what `tryAcquire`, `acquire` and `withLock` take. Each member falls back to the value the feature
was configured with.

| Member       | Default                          | Meaning                                                                                                                                                                                            |
| ------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`        | The configured `ttl`, 30 seconds | How long the lease is good without a renewal: how soon another replica can take the key after this process stops renewing it.                                                                      |
| `wait`       | The configured `wait`, 5 seconds | How long `acquire` keeps retrying before it gives up. `0` makes it a single attempt, and a negative one is refused: write a wait computed from a deadline as `Math.max(0, deadline - Date.now())`. |
| `retryDelay` | The configured value, 100 ms     | The pause before the second attempt, before jitter. It doubles after each attempt that finds the key held, up to 1 second, and a longer `retryDelay` is the pause throughout.                      |
| `renew`      | `true`                           | Renews the lease in the background every third of `ttl`. `false` lets the lease run out `ttl` after it was taken or last extended.                                                                 |
| `signal`     | None                             | Aborts taking the key: the call rejects with whatever the signal aborted with. It does not stop a `withLock` function already running.                                                             |

`OnceOptions` is what `once` takes:

| Member           | Default                          | Meaning                                                                                                                            |
| ---------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`            | The configured `ttl`, 30 seconds | The window the key stays taken for, measured from the moment it was acquired, not from when the function finished.                 |
| `renew`          | `false`                          | Renews the lease while the function runs. The window then ends one `ttl` after the last renewal rather than after the acquisition. |
| `releaseOnError` | `true`                           | Whether a throwing function gives the key back, letting another caller retry inside the window.                                    |
| `signal`         | None                             | Aborts taking the key: the call rejects with whatever the signal aborted with. It does not stop the function once it runs.         |

`LeadOptions` is what `lead` takes:

| Member       | Default                          | Meaning                                                                                                                                                                    |
| ------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`        | The configured `ttl`, 30 seconds | How long the lease is good without a renewal: how soon another replica can lead after this one stops renewing. A replica that does not lead tries about every third of it. |
| `onAcquired` | None                             | Called with the lock when this replica becomes the leader. Not awaited. A failure is logged and releases the lock.                                                         |
| `onLost`     | None                             | Called with the lock when this replica stops leading. Not awaited, so a slow one can still run when `onAcquired` is called again. A failure is logged.                     |

## Configuration

`DistributedLock(configure?)`, or `DistributedLock(name, configure)` for a second lock service, is the feature factory. Its callback receives a `DistLockBuilder` and a kit that holds the
application's resolved `config`, as in `DistributedLock((d, { config }) => d.backend(...))`. Every setting is set on the
builder, and a setter written in code beats the configuration tree, which beats the default. Installing with a value outside its range, or without a
backend, throws `ErrDistLockConfiguration`.

A named lock service is bound under `IDistLock(name)` alone, and the errors installing it name it. The name `'default'` is the unnamed lock service, so installing both throws `ErrFeatureAlreadyInstalled`. A backend given as a key that nothing binds fails `bootstrap()` with `ErrUnresolvableDependencies` from `@caffeinejs/di`.

| Method                                                                 | Default                                    | Allowed                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------- |
| `backend(backend: DistLockBackend \| InjectionToken<DistLockBackend>)` | None: a backend is required                | An instance, or a key to resolve it from the container                                |
| `ttl(ttl: Duration)`                                                   | 30 seconds                                 | Above `0`, and finite                                                                 |
| `wait(wait: Duration)`                                                 | 5 seconds                                  | `0` or more, and finite                                                               |
| `retryDelay(delay: Duration)`                                          | 100 milliseconds                           | From `0` to `MAX_TIMER_DELAY`, 2,147,483,647 milliseconds                             |
| `retryJitter(fraction: number)`                                        | `0.5`                                      | From `0` to `1`                                                                       |
| `backendTimeout(timeout: Duration)`                                    | 5 seconds                                  | Above `0` and at most `MAX_TIMER_DELAY`                                               |
| `clock(clock: LockClock)`                                              | The runtime's `Date.now()` and timers      | Any `LockClock`. In a test, a `ManualClock`                                           |
| `logger(logger: Logger \| false)`                                      | The application logger's child, `distlock` | A logger, or `false` for none                                                         |
| `on(event, listener)`                                                  | None                                       | Any key of `LockEventMap`. Each call adds one more listener, before any lock is taken |
| `config(config: Partial<DistLockConfig>)`                              | None                                       | A node of the configuration tree, read once                                           |

`DEFAULT_DIST_LOCK_OPTIONS` holds the defaults, and `DistLockOptions` is the resolved shape. `retryJitter` is the
fraction of each pause added to it at random. `clock` defaults to the runtime's, and in a test the same clock goes to
`MemoryLockBackend`. A `LockClock` of your own returns a handle other than `undefined` from `setTimeout`, and lets that
timer keep the process alive only when `options.ref` is `true`.

`backendTimeout` is the longest the service waits on one backend call: an attempt, an extension or a release. A
background renewal is given the shorter of `backendTimeout` and a third of the lease. One that takes longer is logged as
a backend failure, and the next one goes out at its time, a third of the lease after the last. An answer that comes late
still counts: a grant moves the deadline later, a refusal ends the lease. An explicit `lock.extend()` is given
`backendTimeout`, the wait for the extension before it included, and no renewal goes out while it waits for its answer.
So keep `backendTimeout` below a third of `ttl` when the work calls `lock.extend()` on a lock that renews.

The logger writes a record for each lock operation. Routine records are at `debug`, and `trace` for an attempt that found
the key held. A `warn` is written for each timed-out acquisition, each backend failure, each key granted after its lease
ran out, each lost lease, each `once` function that outlived its lease, each election callback that fails and each
second election for a key.

### Configuration tree

`config(...)` takes a node of the application's configuration tree. A duration is text there, such as `'30s'` or
`'1h30m'`, and a bare number such as `30000` fails validation at `bootstrap()`. The keys are `ttl`, `wait`,
`retryDelay`, `retryJitter` (a number from `0` to `1`) and `backendTimeout`. Every one is optional, and the backend is
not a key: it stays on the builder.

The package exports no schema, so the application writes this block itself:

```ts
import { createApplication, newConfiguration } from '@caffeinejs/application'
import { EnvConfigSource } from '@caffeinejs/application/config/env'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { DistLockBackend, DistributedLock } from '@caffeinejs/distlock'

const schema = $t.Object(
  {
    distlock: $t.Object(
      {
        ttl: $t.Optional($t.Duration()),
        wait: $t.Optional($t.Duration()),
        retryDelay: $t.Optional($t.Duration()),
        retryJitter: $t.Optional($t.Number({ minimum: 0, maximum: 1 })),
        backendTimeout: $t.Optional($t.Duration()),
      },
      { default: {} },
    ),
  },
  { default: {} },
)

type AppConfig = InferSchema<typeof schema>

const conf = newConfiguration(schema).source(new EnvConfigSource()).build()

const app = createApplication({ config: conf.config }).install(
  DistributedLock<AppConfig>((d, { config }) => d.backend(DistLockBackend).config(config.distlock)),
)
```

`DistLockBackend` is provided as in the guide's [Install](./distributed-locks.md#install).

## Backends

| Backend                                                                                     | Entry point                             | Keys live in                                         |
| ------------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------- |
| `new MemoryLockBackend(options?: MemoryLockBackendOptions)`                                 | `@caffeinejs/distlock/backend/memory`   | One process, one instance                            |
| `new RedisLockBackend(client: RedisLockClient, options?: RedisLockBackendOptions)`          | `@caffeinejs/distlock/backend/redis`    | One Redis or Valkey server                           |
| `new BunRedisLockBackend(client: RedisClient, options?: RedisLockBackendOptions)`           | `@caffeinejs/distlock/backend/redisbun` | One Redis or Valkey server, through Bun's own client |
| `new PostgresLockBackend(client: PostgresLockClient, options?: PostgresLockBackendOptions)` | `@caffeinejs/distlock/backend/postgres` | One table of a PostgreSQL database                   |

`MemoryLockBackend` draws its fencing tokens from one counter per instance, which starts again at 1 in a new one. A
store that kept the last token of an earlier process refuses the writes of the next while its numbers are lower. Its
read-only `size` counts the keys it stores: those held, and those whose lease ran out that it has not dropped yet. It
drops a lapsed key when that key is asked for, and every lapsed key once every 1000 `tryAcquire` calls.
`MemoryLockBackendOptions` has two members: `clock`, where the backend reads the time, the runtime's by default, and
[`holderName`](#holder-id).

`RedisLockClient` is `Pick<RedisClientType, 'eval'>`: a client from `createClient()` in `@redis/client`, or in `redis`
which re-exports it, satisfies it. `BunRedisLockBackend` takes a `RedisClient` from `bun`, built with
`{ enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 }`. With either client, the client is the caller's: it is expected
connected, and the backend never connects, closes or reconnects it. Provide it with a `destroy` callback, as in the
guide's [Install](./distributed-locks.md#install), and it closes after the lock service. Both backends use the same keys
and scripts, so instances on Node.js and on Bun exclude each other.

`RedisLockBackendOptions` has two members, `prefix` and [`holderName`](#holder-id). `prefix` is put in front of every key
as given: no separator is added. It defaults to `'locks:'`, and `''` puts nothing in front. Both Redis entry points export
the type.

| Key               | Holds                                                   | Example           |
| ----------------- | ------------------------------------------------------- | ----------------- |
| `<prefix>k:<key>` | The [holder ID](#holder-id) of one lock, with an expiry | `locks:k:order:1` |
| `<prefix>f`       | The fencing counter, one for every key                  | `locks:f`         |

Backends with different prefixes share neither locks nor fencing tokens, unless one prefix begins with the other, as
`locks:` and `locks:k:` do. A new prefix starts its counter at 1. On a Redis Cluster the prefix needs a hash tag, such as
`{locks}:`: the counter and every lock are then in one slot, which one shard serves.

`PostgresLockClient` is any object with `query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>`: a `pg`
`Pool` and a PGlite instance satisfy it. The client is the caller's, never connected or closed by the backend. Provide it
with a `destroy` callback, and it closes after the lock service.

`PostgresLockBackendOptions` has three members, `table`, `checkOnStart` and [`holderName`](#holder-id). `table` is an
identifier of at most 63 characters, optionally schema-qualified, and defaults to `'distlock_locks'`.
`PostgresLockBackend.schema(table?: string): readonly string[]` returns the statements that create the table, each of
which can run again. The constructor and `schema` throw `ErrDistLockConfiguration` for a name that is not an identifier.

`checkOnStart` is `true` by default: an application that installs `DistributedLock` reads the table once as it starts,
before the components that inject the lock service bootstrap, and start-up fails with `ErrDistLockConfiguration` when the
read fails. The read takes as long as the client lets it, and `backendTimeout` does not bound it. With `false` the
application starts, and each lock call fails until the table can be used.

| Column          | Type          | Holds                                                              |
| --------------- | ------------- | ------------------------------------------------------------------ |
| `key`           | `text`        | The lock's key. Primary key                                        |
| `holder_id`     | `text`        | The [holder ID](#holder-id), `NULL` once released                  |
| `fencing_token` | `bigint`      | The last fencing token of the key, from one sequence for the table |
| `expires_at`    | `timestamptz` | When the lease runs out, on the database's clock                   |

A row stays after its key is released. [Old rows](../README.md#old-rows) has the statement that deletes them.

### Holder ID

What a backend of this package keeps for a held key is its holder ID, `<name>:<random part>`. Read the key in Redis or the
row in PostgreSQL to see who took it:

```text
api-7f9c:41:3f76bac3-0d5e-4c1b-9a55-0f6f3c1f2b7a
```

It says who took the key, not that the replica is still alive. In Redis the ID is gone once the key is released or its
lease runs out. In PostgreSQL a row whose lease ran out keeps its ID until the key is released or taken again, or the row
is deleted, so read `expires_at` with it. The format is for people to read and may change, so parse nothing from it.

The name is the host name and the process ID, read once when the backend is created. The host name is cut to 63
characters, and each of its characters other than an ASCII letter, a digit, `.`, `_` and `-` becomes `-`.

`holderName: () => string` replaces the name. Every backend of this package takes it:

```ts
const backend = new RedisLockBackend(client, { holderName: () => 'billing' })
```

| What `holderName` does                                                         | Result                                                                                                                                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Returns a character other than an ASCII letter, a digit, `.`, `_`, `-` and `:` | It becomes `-`.                                                                                                                       |
| Returns more than 100 characters                                               | The name is cut to 100.                                                                                                               |
| Returns `''`                                                                   | The ID is the random part alone.                                                                                                      |
| Returns the same name for every lock                                           | Safe: the random part keeps the locks apart.                                                                                          |
| Throws                                                                         | The call that asked for the lock rejects with that error and takes no key. It is logged as a backend failure, and `lead` tries again. |

The function runs in the async context of the call that asks for the lock, so it can return the name of the job or the
request from an `AsyncLocalStorage`. It can run for every attempt.

Everybody who can read the store sees the name, so put no personal data in it. A backend of your own makes its own holder
IDs.

### The store contract

A backend implements `DistLockBackend`, a service-provider interface that is deliberately single-shot: waiting,
retrying, backoff and jitter live in the lock service, so a backend is only ever asked to make one attempt.

| Method                                                                                          | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease \| undefined>` | One attempt, no waiting: the lease, or `undefined` when the key is held. It draws the fencing token in the same atomic step that takes the key. `signal` aborts when the caller gives up or `backendTimeout` passes. Two keys that differ in any character, such as case, a space or Unicode form, are two keys, for keys of up to 500 characters. A `ttl` can be weeks, more milliseconds than a signed 32-bit number holds.                                                                                                                                                         |
| `extend(lease: LockLease, ttl: Duration): Promise<number \| undefined>`                         | Sets the key's validity to at least `ttl` from now, only while the stored holder ID matches, and never shortens it. Resolves the new deadline, in the terms of `LockLease.expiresAt` and never earlier than the one passed in. `undefined` means the lease was lost. It is compare-and-expire, never a write that could put a lapsed or released key back. A call can arrive while an earlier one for the same lease is unanswered, and they can land in any order. `lease.expiresAt` can then be older than what is stored: the stored validity is what an extension never shortens. |
| `release(lease: LockLease): Promise<boolean>`                                                   | Releases the key only while the lease's holder ID still matches. Resolves `true` when this call freed the key, and `false` when the lease had run out, the key was gone or another holder has it. The lock service reports a holder that is told `false` as a lost lease.                                                                                                                                                                                                                                                                                                             |
| `checkOnStart?(): Promise<void>`                                                                | Optional. Checks that the store can be used. It is called once as an application starts, before the components that inject the lock service bootstrap, and start-up fails with what it rejects with. `backendTimeout` does not bound it.                                                                                                                                                                                                                                                                                                                                              |

`LockLease` is what a backend hands out:

| Field          | Meaning                                                                                                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`          | The key the lease is on.                                                                                                                                                                                                                        |
| `holderID`     | Identifies the holder. `extend` and `release` must do nothing unless the stored holder ID still matches.                                                                                                                                        |
| `fencingToken` | A whole number of at least 1, greater than every one this backend handed out for the key before, however the key was freed. It keeps growing for as long as the backend's store keeps its state, and a backend documents what loses that state. |
| `expiresAt`    | Epoch milliseconds after which the holder must treat the lease as gone. The backend computes it: one that spends real time acquiring subtracts what it spent and its clock-drift budget. The holder compares it against its own clock.          |

The service refuses a grant whose token is not a positive safe integer with `ErrLockFencingToken`, after it tries to
hand the key back, and hands back a grant whose `expiresAt` had already passed, counting it as an attempt that found the
key held.

To use a backend of your own, provide it under the `DistLockBackend` key and pass the key to the builder. A backend bound
with a transient lifetime is refused at start-up with the container's `ErrScopeMismatch`.

```ts
import { createApplication } from '@caffeinejs/application'
import { Configuration, Provides } from '@caffeinejs/di'
import { DistLockBackend, DistributedLock } from '@caffeinejs/distlock'

// `MyBackend` is your implementation of `DistLockBackend`.
@Configuration()
class LockConfig {
  @Provides(DistLockBackend)
  backend(): DistLockBackend {
    return new MyBackend()
  }
}

const app = createApplication().install(DistributedLock(d => d.backend(DistLockBackend)))
```

`distLockBackendContract` from `@caffeinejs/distlock/testing` returns the checks every backend must pass, as
`{ name, run }` cases for the test runner to register. It takes a harness: a function returning the backend and
`elapse(d)`, which lets `d` pass on the clock the backend's leases run out by, such as a `ManualClock`'s `advance` or a
real wait. A harness that opens a connection shares it across cases and closes it in the test's own `afterAll`.
Each case uses keys no other case uses, so a shared store needs no clean-up between cases.
`concurrency` is how many callers each race case starts at once, 16 by default. `ttl` is the short lease the cases let
run out, 100 milliseconds by default: a backend whose store keeps a lease for at least a second passes that.

```ts
import { distLockBackendContract } from '@caffeinejs/distlock/testing'
import { Second } from '@caffeinejs/std/duration'
import { describe, it } from 'vitest'

// `MyBackend`, `client` and `wait` are yours: `wait(d)` sleeps for `d`.
const cases = distLockBackendContract(() => ({ backend: new MyBackend(client), elapse: d => wait(d) }), {
  ttl: 1 * Second,
})

describe('MyBackend', () => {
  for (const c of cases) {
    it(c.name, () => c.run())
  }
})
```

## Errors

Every class extends `ErrDistLock`, which carries `code: string`.

| Class                      | `code`                        | Fields                                                            | Thrown when                                                                                                                                                                                                                                                                                             |
| -------------------------- | ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ErrDistLockConfiguration` | `ERR_DIST_LOCK_CONFIGURATION` | `cause`                                                           | The feature is installed without a backend or with a setting out of range; a call passes an empty key or a `ttl`, `wait` or `retryDelay` out of range; `PostgresLockBackend` is given a table name that is not an identifier, or cannot read its table at start-up; `cause` is then the client's error. |
| `ErrLockNotAcquired`       | `ERR_LOCK_NOT_ACQUIRED`       | `key`, `wait`, `reason: 'taken' \| 'shutdown'`                    | `taken`: `acquire` or `withLock` spent its whole `wait` budget without taking the key. `shutdown`: the lock service is disposed and grants no more locks. `wait` is the budget the call had, not the time it spent, and `0` from `once`.                                                                |
| `ErrLockFencingToken`      | `ERR_LOCK_FENCING_TOKEN`      | `cause`                                                           | A backend grants a key with a fencing token that is not a positive safe integer. `cause` is the failure of handing the key back, when there was one.                                                                                                                                                    |
| `ErrLockLost`              | `ERR_LOCK_LOST`               | `key`, `fencingToken`, `reason: 'taken' \| 'lapsed'`              | Not thrown by the service's own calls: it is what `Lock.signal` aborts with when the lease is lost, and reaches a caller when the work rethrows the signal's reason. `taken`: the backend refused to extend it. `lapsed`: it ran out with no renewal confirmed.                                         |
| `ErrLockBackendTimeout`    | `ERR_LOCK_BACKEND_TIMEOUT`    | `key`, `operation: 'acquire' \| 'extend' \| 'release'`, `timeout` | A backend call takes longer than `backendTimeout`, or a background renewal longer than a third of the lease when that is shorter; `timeout` is the limit that passed. For an extension that includes the wait for the one before it, so it may have been sent only as it timed out, or never.           |

A call that timed out may still take effect: a key granted after the timeout is handed back, or left to its lease once
the service is disposed, and an extension that answers late is applied. `LockBackendOperation` is the type of
`operation`.

## Observability

`DistLock.events` is a typed `EventEmitter` that re-emits what the service published on its
`node:diagnostics_channel` channels, keeping only that service's own events. An event subscribes to its channel when
its first listener arrives and unsubscribes when its last one leaves, so an event nobody listens to costs the lock
nothing. Listeners run synchronously, and the event for a call reaches them before the caller's `await` resumes. A
listener that throws or rejects is logged once per event on the service's logger and never reaches the lock. One that
throws stops the listeners after it for that one event. There is no `error` event. Every payload is shared with the
service's other subscribers, so read it and never write to it.

| Event                | Payload                     | Channel                                   | Emitted                                                             |
| -------------------- | --------------------------- | ----------------------------------------- | ------------------------------------------------------------------- |
| `acquire`            | `AcquireContext`            | `caffeinejs:distlock:acquire`             | When an acquisition settles; tracing channel                        |
| `withLock`           | `WithLockContext`           | `caffeinejs:distlock:with-lock`           | When a `withLock` call settles; tracing channel                     |
| `once`               | `OnceContext`               | `caffeinejs:distlock:once`                | When a `once` call settles; tracing channel                         |
| `extend`             | `ExtendContext`             | `caffeinejs:distlock:extend`              | When an extension, background or explicit, settles; tracing channel |
| `release`            | `ReleaseContext`            | `caffeinejs:distlock:release`             | When a release settles; tracing channel                             |
| `contended`          | `ContendedMessage`          | `caffeinejs:distlock:contended`           | Each attempt that finds the key held, except one of `lead`          |
| `lost`               | `LostMessage`               | `caffeinejs:distlock:lost`                | A lease this process believed it held is gone                       |
| `leadershipAcquired` | `LeadershipAcquiredMessage` | `caffeinejs:distlock:leadership-acquired` | This replica became the leader, before `onAcquired` runs            |
| `leadershipLost`     | `LeadershipLostMessage`     | `caffeinejs:distlock:leadership-lost`     | This replica stopped leading, before `onLost` runs                  |

Both leadership payloads carry the `leaseID` and the `fencingToken`. The `reason` on `leadershipLost` is `'taken'` or
`'lapsed'` when the lease was lost, as in `LostReason`, and `'released'` when this replica gives the lock up: its holder
released it, `Election.stop` was called, `onAcquired` failed or the lock service is disposed. The release only starts
then, so the key may not be free yet, and a loss the release finds is reported as a `lost` event.

`DIST_LOCK_CHANNELS`, `LockEventMap` and the payload types are exported from `@caffeinejs/distlock/observability`. A
tracing channel publishes `start`, `end`, `asyncStart` and `asyncEnd` around one context object, and `error` before
`asyncEnd` when the call rejects. Subscribe with `tracingChannel(name)`. The event is emitted at `asyncEnd`, the one
sub-event every call reaches, and by then the context carries its outcome. `held` on a `WithLockContext` runs from the key
being taken to the function returning or throwing, also when the lock was released before that.

| Union            | Values                                                      | Meaning                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AcquireMode`    | `'try'`, `'wait'`, `'once'`, `'lead'`                       | Which call the acquisition came from. `try` is `tryAcquire`, `wait` is `acquire` or `withLock`, `once` is the one inside `once`, and `lead` is one attempt of `lead`.   |
| `AcquireOutcome` | `'acquired'`, `'held'`, `'timeout'`, `'aborted'`, `'error'` | `held` is a single attempt that found the key taken. `timeout` is `acquire` spending its whole `wait`. `aborted` is the caller's signal, or the service being disposed. |
| `ExtendOutcome`  | `'extended'`, `'lost'`, `'error'`                           | `lost` means the backend no longer holds the key under this lease's holder ID.                                                                                          |
| `LostReason`     | `'taken'`, `'lapsed'`                                       | `taken`: the backend refused to extend the lease, or no longer had the key for this holder at the release. `lapsed`: it ran out with no renewal confirmed.              |
| `OnceOutcome`    | `'executed'`, `'skipped'`, `'failed'`                       | `failed` is any rejection: the function threw, or the acquisition itself did.                                                                                           |

### OpenTelemetry

`instrumentDistLock(options?: DistLockInstrumentationOptions): () => void` from `@caffeinejs/distlock/observability/otel`
records spans and metrics for the lock services of the process, and returns the function that stops it. It needs no
reference to a lock service and no application, and calling it twice records everything twice.
`@opentelemetry/api` is an optional peer.

```ts
import { instrumentDistLock } from '@caffeinejs/distlock/observability/otel'

const stop = instrumentDistLock({ keyLabel: key => key.split(':')[0] })
```

| Option           | Default                           | Meaning                                                                                                                                  |
| ---------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `tracerProvider` | `trace.getTracerProvider()`       | The provider spans are recorded with.                                                                                                    |
| `meterProvider`  | `metrics.getMeterProvider()`      | The provider metrics are recorded with.                                                                                                  |
| `tracing`        | `true`                            | Records spans.                                                                                                                           |
| `metrics`        | `true`                            | Records metrics.                                                                                                                         |
| `keyLabel`       | None                              | Maps a lock key to a bounded label, recorded as `distlock.key.label` on spans and metrics. Return `undefined` to leave a key unlabelled. |
| `service`        | Every lock service in the process | Instruments only this lock service.                                                                                                      |

Metrics never carry the key itself, because it is chosen per call and may be unbounded. Spans carry it as
`distlock.key`. The instrumentation scope is `@caffeinejs/distlock`.

A failure to record is reported to OpenTelemetry's diagnostics logger and never reaches the lock.

| Span                                   | Notes                                                                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `distlock.withLock`, `distlock.once`   | Children of whatever span was active when the call was made.                                                                                 |
| `distlock.acquire`, `distlock.release` | Children of the `distlock.withLock` or `distlock.once` span they ran inside, otherwise of the span active when the call was made.            |
| `distlock.extend`                      | An explicit `extend()` is a child of the active span. A background renewal is a root span linked to the span active when the lock was taken. |

A timeout, a backend failure, a lost lease and a function that outran its lease set the span status to `ERROR`; an
aborted acquisition does not.

| Metric                      | Kind            | Unit         | Attributes                            |
| --------------------------- | --------------- | ------------ | ------------------------------------- |
| `distlock.acquire.duration` | Histogram       | `s`          | `distlock.outcome`, `distlock.mode`   |
| `distlock.acquire.attempts` | Histogram       | `{attempt}`  | `distlock.outcome`, `distlock.mode`   |
| `distlock.hold.duration`    | Histogram       | `s`          | `distlock.lapsed`                     |
| `distlock.contended`        | Counter         | `{attempt}`  | None                                  |
| `distlock.lease.lost`       | Counter         | `{lease}`    | `distlock.reason`, `distlock.renewal` |
| `distlock.backend.errors`   | Counter         | `{error}`    | `distlock.operation`                  |
| `distlock.once`             | Counter         | `{call}`     | `distlock.outcome`, `distlock.lapsed` |
| `distlock.leading`          | Up-down counter | `{election}` | None                                  |

`distlock.hold.duration` runs from the key being taken to its release. `distlock.lapsed` says whether the lease was lost
by then: a lock released in time did not lapse.

Every metric also carries `distlock.key.label` when `keyLabel` returns one. `distlock.acquire.attempts` and
`distlock.contended` count attempts. For `acquire` and `withLock` their pause grows the longer a key stays held, so fewer
of them are made per second the longer a caller waits. `distlock.acquire.duration` measures the wait itself: alert on it
for the mode `wait`.

A replica that takes part in an election with `lead` and does not lead makes an attempt about every third of its `ttl`,
for as long as it follows. Each is an acquisition of its own with the mode `lead`; one that finds the key held has the
outcome `held` and does not count in `distlock.contended`.

For one election, `distlock.leading` is 1 while this process leads and 0 otherwise, from its first attempt on. Added up
over the replicas it is 0 when nobody leads, but a leader that crashed keeps its 1 until the metrics store drops its
series. `keyLabel` tells several elections apart.
