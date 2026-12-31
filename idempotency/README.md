# @caffeinejs/idempotency

Idempotent operations for CaffeineJS applications: the first request, service call or function call with a key claims
it, and a later call with that key receives the stored outcome instead of running again. Built for payment flows,
where a retry that charges twice is the failure that matters. What is guaranteed, and where it stops, is under
[Guarantees and their limits](#guarantees-and-their-limits).

```sh
npm install -E @caffeinejs/idempotency
```

Install every `@caffeinejs/*` package at the same exact version:
[Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

| Import                                    | What it holds                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@caffeinejs/idempotency`                 | `Idempotency()`, `IdempotencyService`, `IIdempotencyService`, `IdempotencyContext`, types |
| `@caffeinejs/idempotency/http`            | The `idempotency()` plugin, `@HTTPIdempotent`, `HTTPIdempotencyContext`                   |
| `@caffeinejs/idempotency/aop`             | `@Idempotent` for any service method                                                      |
| `@caffeinejs/idempotency/store/postgres`  | `PostgresIdempotencyStore`, the reference store, for instances to share                   |
| `@caffeinejs/idempotency/store/memory`    | `MemoryIdempotencyStore`, for one process: development and tests                          |
| `@caffeinejs/idempotency/store/encrypted` | `EncryptedIdempotencyStore`, which seals what another store keeps                         |
| `@caffeinejs/idempotency/testing`         | `idempotencyStoreContract`, the checks a custom store must pass                           |

## HTTP

`Idempotency()` installs the service; the `idempotency()` plugin protects every route that declares
`@HTTPIdempotent()`. A store is mandatory, and so is a scope decision: `.scope(ctx => ...)` tells callers apart so
one never receives another's stored response, and `.scope(false)` shares one key namespace on purpose.

```ts
import { Configuration, OnLifecycle, Provides } from '@caffeinejs/di'
import { Controller, createWebApplication, Post, Status } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Idempotency, IdempotencyStore } from '@caffeinejs/idempotency'
import { HTTPIdempotent, idempotency } from '@caffeinejs/idempotency/http'
import { PostgresIdempotencyStore } from '@caffeinejs/idempotency/store/postgres'
import { Pool } from 'pg'

@Configuration()
class IdempotencyConfig {
  @OnLifecycle({ destroy: pool => pool.end() })
  @Provides(Pool)
  pool(): Pool {
    return new Pool({ connectionString: process.env.DATABASE_URL })
  }

  @Provides(IdempotencyStore, [Pool])
  store(pool: Pool): IdempotencyStore {
    return new PostgresIdempotencyStore(pool)
  }
}

@Controller('/payments', [Payments])
class PaymentsController {
  constructor(private readonly payments: Payments) {}

  @HTTPIdempotent()
  @Status(201)
  @Post('/', p => [p.body()])
  async create(body: PaymentRequest): Promise<Payment> {
    return this.payments.charge(body)
  }
}

const app = createWebApplication({ adapter: node() })
  .install(Idempotency(i => i.store(IdempotencyStore)))
  .use(idempotency(i => i.scope(ctx => ctx.user.findFirst('sub')?.value as string | undefined)))
```

`Payments` is the application's own service. `IdempotencyConfig` declares the store and the pool it runs on, and
`i.store(IdempotencyStore)` tells the service to use that store. The store never closes the pool: `destroy` does, when
the application closes. [PostgreSQL](#postgresql) has the table and the timeouts the pool needs.

Scope by the authenticated caller, from a scheme that runs before the plugin, never by a value the caller sets freely
such as a header: the scope is what keeps one caller from receiving another's stored response.

A client sends `Idempotency-Key: <1 to 255 printable ASCII characters>`. The first request runs; a retry with the same
key, listener, method, route, parameters, query and body receives the stored status, body and allowed headers with
`Idempotent-Replayed: true`. On a controller `@HTTPIdempotent()` covers every route whose method is not safe;
`@HTTPIdempotent(false)` on a method leaves it open. A route that declares idempotency and that no `idempotency()`
plugin covers, because the plugin is missing or registered on another router only, fails start-up with
`ERR_ROUTE_REQUIREMENT_UNMET`. Two variants of one route, such as two API versions, never share a key. A key
first used on one listener is refused with 422 on another, even where both serve the same router.

`multipart()` leaves a form unread for the handler, so a `multipart/form-data` request is answered 415 unless the route
says what tells two apart: its own `fingerprint`, such as a digest header its schema requires, or `fingerprint: false`,
which leaves out the body alone.

`key` and `scope` functions are synchronous: one that returns a promise is refused. `fingerprint` may be async: it is
awaited before the key is claimed, and one that rejects fails the request with its own error and runs nothing. It can
read a form that the handler reads again:

```ts
@HTTPIdempotent({
  fingerprint: async ctx => {
    const form = await multipartBody(ctx).formData()
    return ['orderId', 'amount'].map(name => {
      const value = form.get(name)
      if (typeof value !== 'string') {
        throw new ErrHTTPBadRequest(`The field ${name} must be text`)
      }
      return value
    })
  },
})
```

Return every field that tells two requests apart, not the form: a `FormData`, a `Blob` or a `File` is refused. Reading a
form this way buffers it whole, so a handler that streams its files needs a digest header instead.

| Status | `code`                                      | When                                                        |
| ------ | ------------------------------------------- | ----------------------------------------------------------- |
| 400    | `ERR_HTTP_IDEMPOTENCY_KEY_REQUIRED`         | The route requires a key and the request carries none       |
| 400    | `ERR_HTTP_IDEMPOTENCY_KEY_INVALID`          | The key is not 1 to 255 printable ASCII characters          |
| 409    | `ERR_HTTP_IDEMPOTENCY_KEY_IN_FLIGHT`        | A request with the key is still running; see `Retry-After`  |
| 409    | `ERR_HTTP_IDEMPOTENCY_RESPONSE_UNAVAILABLE` | It completed, and its response could not be stored          |
| 415    | `ERR_HTTP_UNSUPPORTED_MEDIA_TYPE`           | A multipart body left unread, and no fingerprint of its own |
| 422    | `ERR_HTTP_IDEMPOTENCY_KEY_REUSED`           | The key was first used for a different request              |
| 503    | `ERR_HTTP_IDEMPOTENCY_UNAVAILABLE`          | The store failed: nothing ran                               |

Each is an RFC 9457 problem sent through the application's error handler.

A failure is stored too: a handler that answered 500 after charging answers 500 again on retry, and does not charge
again. `storeIf` answering `false` releases the key, so a retry runs the handler again: answer it only for a response
given before any effect, such as `storeIf: ctx => ctx.statusCode !== 429`. A request its handler timeout, a forced
close or a client that left cut off is never released, since its handler may still be running or have had its effect: a
retry then gets a 409. `storeIf` is
synchronous: do a lookup in the handler, where the handler timeout bounds it, and read its result in `storeIf`.

Its second argument is the error that failed the request before its response was stored, if any. Throw an error of your
own where the provider was never reached, and release only that one:

```ts
class ProviderUnreachable extends ErrHTTPServiceUnavailable {}

@HTTPIdempotent({ storeIf: (_ctx, error) => !(error instanceof ProviderUnreachable) })
```

Release an error you know, never every error: a handler can fail after it charged, and so can an `onSend` hook.

- The response is captured before every other `onSend` hook and stored after all of them. A replay runs each
  transform once, and `compression()` codes the first response and each replay for its own request, wherever it is
  registered. A response the handler streamed or coded itself cannot be stored: the record completes without it, and
  a retry is answered 409 rather than run again.
- A replay carries `content-type`, `content-language`, `content-location`, `location`, `etag` and `last-modified`,
  plus the names given to `.replayHeaders(...)`. Never `Set-Cookie`.
- A request claims its key, or receives its replay, after every other `onBeforeHandler` hook of the route:
  authentication, guards and the access checks plugins add run on every retry, and a request one refuses claims
  nothing. An access check a later plugin adds at position `'last'` runs after it.
- If an `onSend` hook throws, or `storeIf` throws, the response is not stored: the record completes without it, and a
  retry is answered 409 rather than run again. `storeIf` answering `false` there still releases the key, unless the
  request was cut off.

## Service methods

`@Idempotent` runs a method through the same service. The key, scope and fingerprint are read from the method's
leading arguments; by default every argument but an `AbortSignal` is fingerprinted. The record is scoped by `name`,
which is required: keep it across deployments and class renames, or a retry that reaches the renamed code runs the
operation again.

```ts
import { Injectable } from '@caffeinejs/di'
import { Idempotent } from '@caffeinejs/idempotency/aop'

@Injectable([PaymentProvider])
class Refunds {
  constructor(private readonly provider: PaymentProvider) {}

  @Idempotent({ name: 'refunds.refund', key: (refundID: string) => refundID })
  async refund(refundID: string, amount: number): Promise<Receipt> {
    return this.provider.refund(refundID, amount)
  }
}
```

A second call with the same key resolves the first call's value without running the body; one that came first with
other arguments rejects with `ErrIdempotencyKeyReused`. It sits outside the resilience aspect, so every retry of one
call runs under one lease, and runs the method again before any outcome is stored: send a payment provider the
`keyHash` of `IdempotencyContext.execution`, the same on every attempt, so it deduplicates them: see
[A key for a payment provider](#a-key-for-a-payment-provider). Put it on a listener method to deduplicate messages.

## Programmatic

Inject `IdempotencyService` to run any function through it:

```ts
import { Injectable } from '@caffeinejs/di'
import { IdempotencyService } from '@caffeinejs/idempotency'

@Injectable([IdempotencyService, PaymentProvider])
class Charges {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly provider: PaymentProvider,
  ) {}

  async charge(merchantID: string, orderID: string, amount: number): Promise<Receipt> {
    const { value } = await this.idempotency.run<Receipt>(
      orderID,
      execution => this.provider.charge(orderID, amount, { idempotencyKey: execution.keyHash }),
      { scope: merchantID, fingerprint: { amount } },
    )

    return value
  }
}
```

The result also has `replayed`, which is `true` when `value` is a stored outcome.

`run` rejects with `ErrIdempotencyInFlight` (and its `retryAfter`) while another call with the key runs,
`ErrIdempotentOperationFailed` for a duplicate of a call that threw, `ErrIdempotencyStore` when the store fails at
claim time, and `ErrIdempotencyLeaseLost` when the function ran but another call took the key over before its outcome
was stored. `begin(key, options)` is the lower half: it hands back the execution for the caller to settle.

A call with a `fingerprint` matches only a record stored with the same one; a call without one matches only a record
stored without one.

After `ErrIdempotentOperationFailed`, `ErrIdempotencyOutcomeUnavailable` or `ErrIdempotencyLeaseLost`, the first
operation may have had its effect. Look up what it did by its key before running it again, and use a new key only for
a new operation.

## Completing inside your transaction

Without a transaction, a crash between the effect and the completion lets a retry run the work again. Completing the
record in the transaction that writes the effect makes both commit or roll back together.

`transaction` goes to the store unchanged, and each store says what it accepts. With `PostgresIdempotencyStore` and
`pg`, it is the client that ran `BEGIN`:

```ts
@Controller('/payments', [$i.provide(HTTPIdempotencyContext), Pool])
class PaymentsController {
  constructor(
    private readonly idempotency: Provider<HTTPIdempotencyContext>,
    private readonly pool: Pool,
  ) {}

  @HTTPIdempotent()
  @Status(201)
  @Post('/', p => [p.body()])
  async create(body: PaymentRequest): Promise<Payment> {
    // Read before the first await, and kept: once the request is over, the container no longer resolves it.
    const execution = this.idempotency.get().execution!
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const payment = await insertPayment(client, body)
      await execution.complete(payment, { transaction: client, status: 201 })
      await client.query('COMMIT')
      return payment
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
}
```

With any other library, wrap its transaction as a `PostgresClient`: one `query(text, values)` that runs `text` in the
transaction and resolves `{ rows }`. The placeholders are `$1`, `$2` and so on, the values are strings, numbers and a
`Uint8Array`, and a `bytea` column comes back as a `Uint8Array`. With Prisma:

```ts
import type { PostgresClient } from '@caffeinejs/idempotency/store/postgres'

function prismaTransaction(tx: Prisma.TransactionClient): PostgresClient {
  return { query: async (text, values = []) => ({ rows: await tx.$queryRawUnsafe<unknown[]>(text, ...values) }) }
}

await prisma.$transaction(async tx => {
  const payment = await tx.payment.create({ data })
  await execution.complete(payment, { transaction: prismaTransaction(tx), status: 201 })
})
```

Wrap the object that runs in your transaction, never the client or the pool it came from: the store cannot tell a
wrapped one apart, and the record would survive a rollback.

Roll the transaction back whenever `complete` rejects, whatever the error: it rejects with `ErrIdempotencyLeaseLost`
when the lease was taken over. Pass the client that ran `BEGIN`, never the pool,
which `PostgresIdempotencyStore` refuses. In a request, the body is JSON: the route's response serializer for the
status writes it, so a field its schema leaves out is never stored. A string, bytes, a `Blob`, a stream, a `Response`,
a promise and a content type that is not JSON are refused. Set the response headers on the request's context before
the call: the allowed ones are stored with the body, and a response that goes out under that status sends the same
bytes a retry replays. `status` defaults to the one the route declares, else 200.

In a service method the execution is `IdempotencyContext.execution`, the innermost idempotent call's; in a request it is
`HTTPIdempotencyContext.execution`, the request's own, read before the handler's first `await`. A service that is also
called outside every request takes the execution as a parameter instead of injecting `HTTPIdempotencyContext`. An
application with no context storage cannot inject it either: its handler builds one with `new HTTPIdempotencyContext(ctx)`.

Once the transactional `complete` succeeds, the transaction decides. The value returned, or the response that goes
out, is not stored over it, and a rollback lets the lease lapse so a retry runs the work again. In a request that
holds for the error response after a rollback too. The same holds for a function passed to `run` that throws after a
rollback: the work can run again, so give external calls a [stable key](#a-key-for-a-payment-provider). To refuse
retries instead, call `execution.fail(error, { transaction })` in a new transaction, within `lockTTL` of the first
write. Without a transaction `fail` rejects there, since nothing would be stored.

## A key for a payment provider

A charge at an outside provider is not part of your transaction. Send the provider the execution's `keyHash` as its
idempotency key: it is the same on every retry, so the provider recognizes a repeat. Never send `key`: two callers may
send the same one, and the provider would take the second charge for a repeat of the first.

```ts
@HTTPIdempotent()
@Status(201)
@Post('/', p => [p.body()])
async create(body: PaymentRequest): Promise<Payment> {
  const { keyHash } = this.idempotency.get().execution!
  return this.provider.charge(body, { idempotencyKey: keyHash })
}
```

In a service method it is `IdempotencyContext.execution.keyHash`, and a function passed to `run` receives the execution.
Without a scope, two callers who send the same key get the same hash. It does not name the call: when one key covers two
calls to a provider, or two named instances call the same one, add a name, such as `${keyHash}:refund`.

## Guarantees and their limits

- While a lease is held, no second call with that key runs. A completed record is replayed until `ttl`.
- Exactly once holds for effects committed in the transaction that completes the record: the record and the effect
  commit or roll back together, and a holder whose lease was taken over cannot commit.
- Without a transaction the work may run again when the process dies or is force-closed between its effect and the
  completion, when the work outlives `maxLockHold`, when the store is unreachable for longer than `lockTTL` while a
  duplicate arrives, and when the store cannot take the completion until `maxLockHold`. Guard such effects with a
  unique constraint on the key, as a payments table with `UNIQUE (merchant, idempotency_key)` does.
- A handler that outlives its handler timeout keeps its key: the client gets a 503, and a retry gets a 409 until the
  handler ends. Then a retry gets what the handler returned, or the 503 if it failed. The value is stored as
  `execution.complete(value)` stores it:
  - Only a JSON value is kept. A handler that returns nothing, text or a file, or that answers through the context,
    leaves a 409.
  - The status is the one the route declares, and the content type is the only header. A status set with `ctx.status()`
    is lost: to keep one, such as a 402 for a declined card, call `execution.complete(body, { status: 402 })`.
  - No `onBeforeSerialization` hook runs over it. Keep a private field out with a response schema for the status the
    route declares: with one for another success status only, a retry gets a 409.
  - The handler runs again on a retry when the process ends or the application closes before it finished, or when the
    transaction it completed in rolls back. Give every outside call a timeout: a handler that never ends holds its key
    until `maxLockHold`.
- An effect outside the database, such as a provider charge, commits on its own. Charge under the execution's
  [`keyHash`](#a-key-for-a-payment-provider), and look the charge up before charging again after an unknown outcome;
  the provider must keep its keys at least as long as clients retry.
- A store that fails at claim time fails the call. Nothing runs unprotected.

## Settings

| Setter              | Configuration key | Default       | Meaning                                                        |
| ------------------- | ----------------- | ------------- | -------------------------------------------------------------- |
| `ttl(d)`            | `ttl`             | `24 * Hour`   | How long a completed record is replayed                        |
| `lockTTL(d)`        | `lockTtl`         | `30 * Second` | How long a lease lasts once it stops being renewed             |
| `maxLockHold(d)`    | `maxLockHold`     | `1 * Hour`    | Renewals and completion retries stop this long after the claim |
| `retryAfter(d)`     | `retryAfter`      | `1 * Second`  | The wait a duplicate in flight is told to take                 |
| `storeTimeout(d)`   | `storeTimeout`    | `5 * Second`  | The wait for each store call, below a third of `lockTTL`       |
| `maxOutcomeSize(n)` | `maxOutcomeSize`  | `1 * MiB`     | Larger outcomes are not stored                                 |

A setter beats the same key handed through `.config(...)`. Only `ttl` can also be set on one route, method or call.
Record keys are SHA-256 hashes: neither the key nor the scope reaches the store.

## Named instances

An application can install idempotency several times, each with its own store and settings. At most one goes without a name:

```ts
import { token } from '@caffeinejs/di'
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Idempotency, IdempotencyStore } from '@caffeinejs/idempotency'
import { idempotency } from '@caffeinejs/idempotency/http'
import { Day } from '@caffeinejs/std/duration'

const kPaymentsStore = token<IdempotencyStore>('payments.idempotency-store')

const app = createWebApplication({ adapter: node() })
  .install(Idempotency(i => i.store(IdempotencyStore)))
  .install(Idempotency('payments', i => i.store(kPaymentsStore).ttl(7 * Day)))
  .use(idempotency(i => i.scope(ctx => ctx.user.findFirst('sub')?.value as string | undefined)))
```

Provide both stores as [HTTP](#http) provides `IdempotencyStore`. A route names its instance:

```ts
import { Controller, Post, Status } from '@caffeinejs/http'
import { HTTPIdempotent } from '@caffeinejs/idempotency/http'

@Controller('/payments', [Payments])
class PaymentsController {
  constructor(private readonly payments: Payments) {}

  @HTTPIdempotent({ instance: 'payments' })
  @Status(201)
  @Post('/', p => [p.body()])
  async create(body: PaymentRequest): Promise<Payment> {
    return this.payments.charge(body)
  }
}
```

So does a service method:

```ts
import { Injectable } from '@caffeinejs/di'
import { Idempotent } from '@caffeinejs/idempotency/aop'

@Injectable([PaymentProvider])
class Refunds {
  constructor(private readonly provider: PaymentProvider) {}

  @Idempotent({ instance: 'payments', name: 'refunds.refund', key: (refundID: string) => refundID })
  async refund(refundID: string, amount: number): Promise<Receipt> {
    return this.provider.refund(refundID, amount)
  }
}
```

And a class injects the instance's service:

```ts
import { Injectable } from '@caffeinejs/di'
import { IIdempotencyService } from '@caffeinejs/idempotency'

@Injectable([IIdempotencyService('payments'), PaymentProvider])
class Charges {
  constructor(
    private readonly idempotency: IIdempotencyService,
    private readonly provider: PaymentProvider,
  ) {}

  async charge(orderID: string, amount: number): Promise<Receipt> {
    const { value } = await this.idempotency.run(orderID, () => this.provider.charge(orderID, amount))
    return value
  }
}
```

- `idempotency('payments', ...)` makes that instance the default of the routes it covers. One route still takes one
  plugin.
- Naming an instance that is not installed fails start-up.
- The instance `idempotency()` runs on must be installed too, even when every route names another.
- `IdempotencyContext` serves every instance: it holds the innermost idempotent call's execution.
- Two instances on one store share its records.
- Moving a route or a method to another instance changes its store, so a retry of a call recorded in the old one runs
  again.

A container built with `decorators: false` binds the two contexts by hand. `IdempotencyContext` needs it only when every
instance has a name:

```ts
container.bind(IdempotencyContext, t => t.toSelf([$i.optional(ContextStorage)]).lifetime(Scopes.SINGLETON))
container.bind(HTTPIdempotencyContext, t => t.toSelf([IContext]).lifetime(Scopes.REQUEST))
```

## Encryption at rest

`EncryptedIdempotencyStore` wraps any store and seals each outcome, failures included, with AES-256-GCM, bound to its
record key:

```ts
import { Configuration, Provides } from '@caffeinejs/di'
import { IdempotencyStore } from '@caffeinejs/idempotency'
import { EncryptedIdempotencyStore } from '@caffeinejs/idempotency/store/encrypted'
import { PostgresIdempotencyStore } from '@caffeinejs/idempotency/store/postgres'

@Configuration()
class IdempotencyConfig {
  @Provides(PostgresIdempotencyStore, [Pool])
  records(pool: Pool): PostgresIdempotencyStore {
    return new PostgresIdempotencyStore(pool)
  }

  @Provides(IdempotencyStore, [PostgresIdempotencyStore])
  store(records: PostgresIdempotencyStore): IdempotencyStore {
    return new EncryptedIdempotencyStore(records, [secret, previousSecret])
  }
}
```

The first secret seals and every one opens: to rotate a secret, put the new one first and keep the old one until its
records expire. Each is at least 32 characters or 32 bytes. A record stored in plain text is refused, not trusted. Call
`prune` on the inner store: a scheduled job injects `PostgresIdempotencyStore`, which has a key of its own above.

## PostgreSQL

`PostgresIdempotencyStore` is the reference implementation of `IdempotencyStore`. It imports no driver: it takes a `pg`
pool, or the client of any library wrapped as a `PostgresClient`, and never connects or closes it. Create its table in
a migration:

```ts
for (const statement of PostgresIdempotencyStore.schema('idempotency_records')) {
  await pool.query(statement)
}
```

The schema creates a trigger that dates a completed record from its commit, so a record completed inside a long
transaction is still replayed for its whole `ttl`. A claim never waits on a record another transaction holds: it
answers in flight at once.

`storeTimeout` ends the wait for a statement, not the statement, which keeps its connection. Bound both where the pool is provided:

```ts
@OnLifecycle({ destroy: pool => pool.end() })
@Provides(Pool)
pool(): Pool {
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    // Together below storeTimeout, 5 * Second by default.
    connectionTimeoutMillis: 2 * Second,
    statement_timeout: 2 * Second,
    // Above storeTimeout.
    query_timeout: 10 * Second,
  })
}
```

- `connectionTimeoutMillis` and `statement_timeout` together stay below `storeTimeout`, so PostgreSQL cancels a blocked
  statement and answers before the service gives up on it. Both bound one statement: a claim or a repeated completion
  can run several, and the store starts none once the service gave up.
- `query_timeout` stays above `storeTimeout`: the pool then drops a connection whose server never answers, and the
  next heartbeat settles the record.
- Give the store a pool of its own when the application runs longer statements.

All time is the database's `clock_timestamp()`. Expired records stay until `prune(limit)` deletes them: call it on a
schedule.

## Custom stores

A store implements `IdempotencyStore`. A record is keyed by an opaque string of at most 64 characters, and its outcome is
opaque bytes, returned unchanged.

- `acquire` is atomic. It takes a key that has no record, a lapsed lease or an expired completed record, and answers
  `acquired`. A live lease answers `in-flight` and a live completed record `completed`, each with the fingerprint stored
  first. It may reject with `ErrIdempotencyRecordUnreadable` for a record it cannot read.
- A lease belongs to its owner until another `acquire` takes the key, even once it lapsed. `extend`, `complete` and
  `release` answer `true` when the record is still that owner's lease, and otherwise change nothing and answer `false`, a
  repeated `complete` aside.
- `extend` makes the lease lapse `lockTTL` from now, and `release` removes it. `complete` turns it into a completed record,
  kept for `ttl` from when other callers can see it.
- A `complete` repeated by the owner that already completed the record answers `true` and changes nothing; inside a
  transaction it answers `false`, so the caller rolls back.
- A call given a signal already aborted rejects and changes nothing.

The store decides what a `transaction` is for its database. It receives the one given to `execution.complete`
unchanged, through `EncryptedIdempotencyStore` too, and rejects one it cannot join.

Run the contract in your test runner:

```ts
import { idempotencyStoreContract } from '@caffeinejs/idempotency/testing'

for (const c of idempotencyStoreContract(() => harness())) {
  it(c.name, () => c.run())
}
```

Give the harness a `transaction` when the store joins one: without it, the cases that need a transaction pass and check
nothing.

## License

[MIT](LICENSE)
