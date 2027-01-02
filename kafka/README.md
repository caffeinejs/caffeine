# @caffeinejs/kafka

Consume and produce [Kafka](https://kafka.apache.org) records in a CaffeineJS application: listeners built by the
container, commits, retries, dead letters and one producer for each instance. It runs on
[`@platformatic/kafka`](https://github.com/platformatic/kafka), which it installs.

## Install

```sh
npm install -E @caffeinejs/kafka
```

For traces and lag metrics, install `@opentelemetry/api` and `@platformatic/kafka-opentelemetry` too.

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Quick start

```ts
import { createApplication } from '@caffeinejs/application'
import { Kafka, KafkaHandler, KafkaListener, type KafkaMessage } from '@caffeinejs/kafka'

@KafkaHandler()
export class OrdersConsumer {
  @KafkaListener({ topics: 'orders', groupID: 'orders-service' })
  onOrder(message: KafkaMessage<{ id: string }>) {
    console.log(message.value.id)
  }
}

const app = createApplication().install(Kafka(k => k.brokers('localhost:9092').deadLetter()))
await app.run()
```

Consumers start in `run()`. An application that only calls `bootstrap()` consumes nothing.

Create the topic `orders-orders-service.DLT` for this example: see [Dead letters](#dead-letters). Without `deadLetter()`
or a recoverer, a record that fails is logged and skipped.

## Configure an instance

`Kafka(k => …)` installs the default instance and `Kafka('orders', k => …)` a named one. `k.config(...)` takes the
settings from a node of the application's configuration, or from an object:

```ts
Kafka((k, { config }) => k.config(config.kafka).groupID('orders-service'))
```

- A builder method wins over the block. One that takes an object, such as `consumer(...)`, replaces the block's whole
  value: spread it to keep it.
- Serializers, the header mapper, the retry strategy, error classification, the recoverer, dead-letter options and hooks
  are set on the builder only.
- `sasl`, `tls` and `client` apply to the producer, every consumer and the admin client. A configuration block takes only
  PEM text, PEM files and the passphrase for `tls`; Node's other TLS options go through `k.tls(...)`.
- `client.retries: true` retries without end, so start-up can wait without end for brokers it cannot reach.
- `client.strict` also refuses, at start-up, a client or group id that is empty or holds whitespace, and a `keepAlive`
  duration above 0 and under 1 second.

What to inject:

| Key                                       | What                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| `KafkaProducer`, `IKafkaProducer('name')` | The producer                                                             |
| `KafkaAdmin`, `IKafkaAdmin('name')`       | The `@platformatic/kafka` admin client. The application closes it        |
| `KafkaListenerContainer`                  | What runs the listeners: `status()`, `on(...)`, `pause()` and `resume()` |
| `IKafkaListenerContainer('name')`         | The same for a named instance                                            |

### Authentication

`sasl` takes a user name and a password with `PLAIN`, `SCRAM-SHA-256` or `SCRAM-SHA-512`, or a token with
`OAUTHBEARER`. `PLAIN` and `OAUTHBEARER` send the secret as it is, so set `tls` with them.

```ts
k.sasl({ mechanism: 'OAUTHBEARER', token: () => tokens.current() })
```

- `k.sasl(...)` also takes `username`, `password` and `token` as functions, which can be async. The built-in exchange
  calls them every time a connection authenticates, within `client.connectTimeout` when it opens. A token from a
  configuration block is fixed: use a function for one that expires.
- When the broker limits a session's lifetime, a connection authenticates again at `reauthFraction` of it, or
  `reauthLeadTime` before its end, whichever comes first. A lead time as long as the session, or longer, is ignored.
  With `lazyReauthentication: true`, it waits for the connection's next request.
- `authenticate`, on `k.sasl(...)` only, runs the exchange in place of the built-in one. `GSSAPI` has no built-in one, so
  it needs it. When it throws or rejects, the connection fails and the request that opened it is not retried.

## Decorators

| Decorator                                | On     | What                                                                   |
| ---------------------------------------- | ------ | ---------------------------------------------------------------------- |
| `@KafkaHandler(dependencies?, options?)` | class  | Registers the class. `instance` names the Kafka instance it reads from |
| `@KafkaListener(options)`                | method | The topics, the group and the consumer of the method                   |
| `@KafkaParams(k => [...])`               | method | What the method receives, one pick per argument                        |
| `@KafkaRetry(policyOrStrategy)`          | method | Its retry, over the instance's                                         |
| `@KafkaDeadLetter(options?)`             | method | Its dead-letter topic, over the instance's `deadLetter`                |

```ts
import { KafkaContext, KafkaHandler, KafkaListener, KafkaParams, KafkaRetry, retryTopics } from '@caffeinejs/kafka'
import { Second } from '@caffeinejs/std/duration'

@KafkaHandler([OrderRepository], { instance: 'orders' })
export class OrdersConsumer {
  constructor(private readonly orders: OrderRepository) {}

  @KafkaListener({ topics: 'orders', groupID: 'orders-service' })
  @KafkaParams(k => [k.value(), k.header('trace'), k.context()])
  @KafkaRetry(retryTopics({ attempts: 4, backoff: { type: 'fixed', delay: 5 * Second } }))
  async onOrder(order: Order, trace: string | undefined, ctx: KafkaContext) {
    await this.orders.save(order, trace, ctx.attempt)
  }
}
```

`@KafkaListener`, `@KafkaRetry` and `@KafkaDeadLetter` also take a function that reads the application's configuration.
Name the configuration's type. The function runs once, at start-up, so a later reload does not change the listener:

```ts
@KafkaListener<AppConfig>((options, { config }) => {
  options.topics = config.topics.orders
})
```

A handler with a transient lifetime fails start-up. For an object per delivery, give it `Scopes.REQUEST` and open a request
scope around each delivery:

```ts
import { Keys } from '@caffeinejs/di'

const app = createApplication()
app.install(
  Kafka(k =>
    k
      .brokers('localhost:9092')
      .wrap((_event, fn) => app.container.get(Keys.kRequestScopeManager).run(fn) as ReturnType<typeof fn>),
  ),
)
```

Without it the application starts and every record fails with `ErrOutOfScope`. Kafka does not wait for the scope to end, and
a failure of its `onDestroy` is not reported: do in the listener what must finish before the commit.

## Consumers

Each listener has a consumer of its own. Listeners of one group split the partitions of a topic they share, and one left
without a partition receives nothing.

### Order and concurrency

Partitions are handled in parallel, and the records of one partition in order. With `concurrency` above 1, records with
the same key stay in order. A record without a key waits for every earlier record of its partition and holds back the later
ones. A record that leaves for a retry topic no longer holds back later records of its key.

`maxBuffered` counts the records read and not started, and those finished while an earlier record of their partition still
runs. Past it the consumer stops reading all its partitions.

### Batches

`batch: 50` hands the method up to 50 records of one partition, and `batch: true` up to 100. A call receives what was
already read, without waiting for more, and one batch of a partition runs at a time.

- When the method throws, the whole batch is retried. After the last attempt every record of it goes to recovery, those
  already handled included.
- When it throws `ErrKafkaBatchRecord`, the records before the one it names count as handled. Under `record` and
  `manual` they are committed, without an `ack()`; under `auto` the failed call commits nothing. Retries start at the named record, and only that one goes to recovery: the method is then called with the
  records after it. The recoverer and the error classification see the error's `cause`.
- `batch` needs blocking retry and `concurrency` 1, and cannot exceed `maxBuffered`. Otherwise start-up fails with
  `ErrKafkaInvalidOption`.

### Check a value

`schema: { value }` takes a `$t` schema or a [Standard Schema](https://standardschema.dev):

```ts
import { $t } from '@caffeinejs/application/schema'

@KafkaListener({ topics: 'orders', schema: { value: $t.Object({ id: $t.String() }) } })
```

- The listener receives the schema's output, with its defaults and conversions.
- A `$t` schema changes the value it checks, also when it refuses it, so a recoverer and `onFailure` see the changed value.
  A dead-letter topic receives the bytes the broker sent.
- A refused value goes to recovery as `ErrKafkaInvalidValue`, without a retry. In a batch, only that record leaves the
  batch.
- A tombstone, a record without a value, is refused unless the schema accepts `undefined`. `tombstones: true` hands it to
  the listener unchecked.
- `send()` does not check values.

### Where a group starts

`fallbackMode` decides for a partition without a committed offset, or whose offset is out of range:

| Mode       | Starts at                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `earliest` | The first record                                                                                |
| `latest`   | The end. Records that arrive before the consumer is in position are skipped                     |
| `duration` | The first record not older than `fallbackDuration`, or the end when there is none               |
| `fail`     | Nowhere: the consumer fails, and fails again each time it reopens, until an offset is committed |

A failed consumer that reopens before its first commit takes its position again. `latest` then skips the records it had
read and not committed, and `duration` those that grew too old. The consumers of retry topics always use `earliest`.

### Group membership

- With `groupProtocol: 'consumer'` the broker sets the session timeout and the heartbeat interval. `sessionTimeout` and
  `heartbeatInterval` are checked at start-up and otherwise unused. Unused too are `protocols`, `groupLostRejoinDelay`,
  `partitionAssigner`, `partitionAssignerTopicsSelector`, `protocolsMetadata` and `assignmentUserData`.
- `{ name: 'cooperative-sticky', version: 3 }` in `protocols` moves only the partitions that change owner.
- Give each running process its own `groupInstanceId`, the same after a restart, such as the name of a StatefulSet pod.
  Listeners that share a group each set their own, or start-up fails. Two instances that share a group on one cluster need
  different ids too, which nothing checks.
- A stopped consumer with a `groupInstanceId` keeps its partitions until its session expires, and nobody reads them
  meanwhile. When the topics of a listener change, give it a new id.
- With `groupInstanceId` and the `consumer` protocol, a process that died keeps its id until its session expires. Until
  then, start-up under the same id fails.

### Rebalances

`waitForPendingCommitsOnRebalance` waits for up to `rebalanceTimeout`. A record that is not committed makes each rebalance
wait that long: one a `manual` listener never acknowledges, one in a long backoff, or one of a paused group. A smaller
`highWaterMark` and `maxBuffered` leave fewer records to wait for. Under the `classic` protocol, a `rebalanceTimeout` well
above `sessionTimeout` can have the group drop the consumer while it waits, and its records may then be handled again.

### Pause and resume

`KafkaListenerContainer.pause(groupID)` stops a group in this process, its retry topics included, and holds after a
consumer reopens. It can be called before `run()`.

- Records already started finish, with their retries. Several records may start together, so a listener that pauses its own
  group may still be called for the others.
- Pausing changes neither `status()` nor readiness.
- With `fallbackMode: 'latest'`, a partition that has no committed offset when its consumer starts again skips what
  arrived during the pause.

## Commits and delivery

| `ackMode`          | Commits a record                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `record` (default) | Once its listener succeeded, or recovery took it                                                         |
| `manual`           | Once `ctx.ack()` was called and the listener settled, or recovery took it                                |
| `auto`             | When `@platformatic/kafka` autocommits, which can be before it is handled: a crash then loses the record |

- A record can be handled twice, so make listeners safe to repeat.
- A consumer that starts again reads from the committed offset of each partition. A partition without one starts where
  [`fallbackMode`](#where-a-group-starts) says: `latest` and `duration` can then skip records that were never handled.
- A commit covers every earlier record of its partition. Under `record` and `manual` it waits until those have settled, but
  not for their `ack()`: acknowledging a later record also commits an earlier one that was never acknowledged.
- `ctx.ack()` after the listener has returned still commits. `message.commit()` commits at once, past records of the
  partition that may still be running: use `ctx.ack()`, which does so only under `auto`.
- Under `auto`, a listener's `autocommit` is `true` (each fetch as it arrives), a duration of at least
  `100 * Millisecond`, or `false`, where only `ctx.ack()` commits. The consumers of its
  retry topics always autocommit under `auto`. Setting `autocommit` under another mode fails start-up.
- `commitLinger` groups commits. A stop waits for the ones it holds, and a consumer starts no record while 1024 of its
  commits wait.

`app.close()` stops reading, then waits up to `drainTimeout` for the running records and their commits. When the
application's `shutdownTimeout` leaves less, it waits less, and keeps 2 seconds of it to close. Under
`record` and `manual`, the records still running then are not committed.

## Retries

A record gets one attempt unless a retry policy is set. `attempts` counts every call, the first included.

| Set                         | What happens to a failed record                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `k.retry(policy)`           | It is retried in place, and the records of its partition that must follow it wait                       |
| `k.retryTopics(policy)`     | It goes to `${topic}-${groupID}-retry-N`, a topic for each retry with a consumer and a group of its own |
| `k.retryStrategy(strategy)` | What your `RetryStrategy` does                                                                          |

```ts
import { Second } from '@caffeinejs/std/duration'

Kafka(k =>
  k
    .brokers('localhost:9092')
    .retryTopics({ attempts: 4, backoff: { type: 'exponential', delay: 1 * Second, max: 30 * Second } })
    .notRetryable(ErrInvalidOrder)
    .deadLetter(),
)
```

- `notRetryable`, `retryable` and `classifier` choose the errors worth a retry. A `classifier` replaces the other two.
- `ctx.nack(delay?)` asks for another attempt without an error. It counts as an attempt, and after the last one the record
  goes to recovery with `ErrKafkaNackExhausted`.
- Listeners of one group on one topic share the default retry topics, so one may retry a record another failed. Name them
  apart with `topicNamer`, and their dead-letter topics with `deadLetterNamer`.
- A strategy of your own forwards a record with the `x-retry-attempt` and `x-retry-not-before` headers of `RetryHeaders`.
  The second one sets how long the record waits: the `delay` of a `RetryTopic` does not.

Start-up creates the retry topics, and the dead-letter topic of `retryTopics` when `deadLetter` publishes to it. Both
take their partition count from `topicProvisioning.partitions`, or from the source topic when it is unset. The `partitions`
option of `retryTopics` wins over both, for the retry topics only. Turn this off with
`topicProvisioning({ autoCreate: false })`.

### Dead letters

Recovery takes a record that ran out of attempts, one whose error is not retryable, and one refused before the listener
ran: `ErrKafkaDeserialization`, `ErrKafkaInvalidValue` or `ErrKafkaInvalidRetryAttempt`. It is one of:

1. `k.recoverer(fn)`, which wins over the dead-letter settings, those of `@KafkaDeadLetter` included.
2. `k.deadLetter()` or `@KafkaDeadLetter()`, which publish the record to `${topic}-${groupID}.DLT`, or to the topic you
   name.
3. Neither: the record is logged, and skipped.

Create the dead-letter topic yourself with blocking retry, or when you name it with `topic`. While it is missing the publish
fails, unless `producer.autocreateTopics` has the broker create it.

A dead letter keeps the key, the value and the headers as the broker sent them, trace headers and any secret in them
included; of a repeated header name, it keeps the last value. The `headers` option writes over them, and so do the
package's own:

| Header                                                          | Holds                                              |
| --------------------------------------------------------------- | -------------------------------------------------- |
| `x-exception-class`, `x-exception-message`                      | The error's name and message                       |
| `x-original-topic`, `x-original-partition`, `x-original-offset` | Where the record was first consumed                |
| `x-original-timestamp`                                          | Its first timestamp, in epoch milliseconds         |
| `x-attempts`                                                    | The attempt that failed, 0 when no listener ran    |
| `x-exception-stacktrace`                                        | The stack, with `deadLetter({ stackTrace: true })` |

When recovery itself fails under `record` or `manual`, the record stays uncommitted: the consumer closes, reopens after a
backoff and starts from the committed offset. When the partition has none, `fallbackMode` decides, and `latest` and
`duration` can skip the record. Under `auto` the record may already be committed, and is then not read again.

`maxRecoveryFailures` limits how often recovery of one record may fail: the record is then skipped, and lost. A partition the
consumer loses starts the count over.

## Producers

```ts
import { Injectable } from '@caffeinejs/di'
import { KafkaProducer } from '@caffeinejs/kafka'

@Injectable([KafkaProducer])
export class Checkout {
  constructor(private readonly kafka: KafkaProducer) {}

  async complete(order: Order) {
    await this.kafka.send('orders', order, { key: order.id, headers: { source: 'checkout' } })
  }
}
```

- `send`, `sendMessage` and `sendBatch` resolve with `offsets`, one entry for each partition written: the offset of the
  first record there. Under `acks: 'none'` there are none.
- A failed send rejects with `ErrKafkaSend`. Some of its `records` may have been written; the `cause` is the library's error.
- The default JSON serializer sends a `null` value as a tombstone, a record without a value, which makes a compacted topic
  delete its key. A listener gets `undefined` for it.
- A record that names no `partition` goes to the one the Java client picks for its key. Without a key, records take the
  partitions in turn.
- Retry and dead-letter forwards use a second producer, with the same `maxBufferedMessages` and `maxBufferedSize`. A
  forward they refuse counts as a failed recovery.
- `producer()` is the library's producer. Transactions are not supported yet.

`asStream()` is a `Writable` that sends in batches:

```ts
import { pipeline } from 'node:stream/promises'

await pipeline(orders, kafka.asStream({ batchSize: 500 }))
```

Its sends run in the async context the stream was opened in, not in that of each write. Open a stream that several requests
share outside all of them, or every record carries the trace and the baggage of the request that opened it.

### Headers

A header is sent as text or bytes, and read as bytes. A header mapper changes that for all the headers of a record at
once, so that it can also add, drop and rename them:

```ts
interface Tenant {
  id: string
}

Kafka(k =>
  k.brokers('localhost:9092').headerMapper<Tenant | Buffer>({
    read: headers =>
      new Map(
        [...headers].map(([name, bytes]) => [
          name,
          name === 'tenant' && bytes !== undefined ? (JSON.parse(bytes.toString()) as Tenant) : bytes,
        ]),
      ),
    write: headers =>
      new Map(
        [...headers].map(([name, value]) => [
          name,
          value === undefined || typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value),
        ]),
      ),
  }),
)
```

- `read` gets every header of a record, whoever wrote it, on a retry topic the package's own too: return the ones you do
  not know as they are. When it throws, the record goes to recovery with `ErrKafkaDeserialization`.
- A dead letter keeps the headers `read` threw on. When it throws on them again, a listener of that topic on the same
  instance never gets the record: read the topic through a [named instance](#configure-an-instance) without the mapper.
- `write` gets text and bytes as well as your own type: `ctx.send` and a `KafkaProducer` without a type argument send
  those. Retry and dead-letter forwards do not go through it, nor does `producer()`.
- Inject `KafkaProducer<Tenant | string>` to send headers of your type and text, and type a record as
  `KafkaMessage<Order, Tenant | Buffer>`.
- `k.header('tenant')` gives what `read` returned, bytes as text. `k.headerBytes('tenant')` and `headerEntries` keep the
  bytes, which the recoverer, the dead-letter options and `k.onFailure` get too.
- An application that uses Spring Kafka names the type of each header in another one, `spring_json_header_types`. Use it
  in `read`, and add it in `write` for a listener there that needs the types.

### Schema registry

```ts
import { ConfluentSchemaRegistry, jsonDeserializer } from '@platformatic/kafka'

Kafka(k => k.brokers('localhost:9092').schemaRegistry(new ConfluentSchemaRegistry({ url: 'http://localhost:8081' })))

await kafka.send('orders', order, { metadata: { schemas: { value: 42 } } })
```

- A value sent without a schema id is written as JSON, and a `null` value as a tombstone. Headers never go through the
  registry.
- A listener of a topic without schemas sets `deserializers: { value: jsonDeserializer }`. In any other, a value that was not
  written with a schema, or whose schema the registry does not know, goes to recovery as `ErrKafkaDeserialization`.
- Any other failure to read a schema, such as a registry that is down, closes the consumer, which reopens after a backoff.
  More `retries` on the registry object ride out a longer outage.
- Protobuf needs `protobufTypeMapper` on the registry object, and cannot read a type that a schema imports. The mapper
  gets `key` or `value` as its second argument.
- A JSON schema that repeats the `$id` of another version, or that Ajv's strict mode refuses, does not compile: set
  `addUsedSchema: false` or `strict: false` in `jsonAjvOptions`. With `strict: false` a `format` is checked only when you
  pass `formats`.
- A key or a value whose Avro schema is only `bytes` is written as Confluent's Java serializer writes it. A plain
  `@platformatic/kafka` client reads and writes it differently, and neither side reports an error.

A send can name a schema for the key too. Listeners read keys as text, unless the instance says `keys: true`:

```ts
interface OrderKey {
  tenant: string
  id: number
}

Kafka(k => k.brokers('localhost:9092').schemaRegistry(registry, { keys: true }))

@KafkaHandler([KafkaProducer])
export class Invoicing {
  constructor(private readonly kafka: KafkaProducer<KafkaHeaderValue, OrderKey>) {}

  @KafkaListener({ topics: 'orders', groupID: 'invoicing' })
  async onOrder({ key, value }: KafkaMessage<Order, Buffer, OrderKey>) {
    await this.kafka.send('invoices', value, { key, metadata: { schemas: { key: 7, value: 43 } } })
  }
}
```

- With `keys: true`, a record whose key was not written with a schema goes to recovery, as one with such a value does. A
  record without a key does not. A listener of a topic with text keys sets `deserializers: { key: stringDeserializer }`.
- A send with a key that is not text fails when it names no key schema, unless `serializers` sets your own for keys. A key
  you read has to name its schema again when you send it on, in a recoverer too: the id is in the record's
  `metadata.schemas.key`.
- Only a listener names the type of its key. A recoverer, the dead-letter options, `wrap` and `onFailure`, and the records
  of `ErrKafkaSend`, still type it as text: cast it there.
- The schema id is part of the key's bytes, and so is the order of a JSON key's properties. The same key sent with
  another id, or as text, can go to another partition, and a tombstone for one does not delete the other.
- A plain `@platformatic/kafka` consumer reads a key written with a schema as text.

## Observability

- `k.onFailure(fn)` hears every failure of a record or a batch, with its `stage`, `attempt` and original error.
  `k.onSendError(fn)` hears every failed send but the retry and dead-letter forwards.
- `KafkaListenerContainer.on(event, fn)` hears the events of `@platformatic/kafka` under their own names, and `error` when a
  consumer fails.
- `k.errorDetail(...)` sets how much of an error the log lines keep. An error's message can quote a record.
  `minimal` keeps the error's `name` and `code`, and the message only of `ErrKafkaSend`, `ErrKafkaNackExhausted` and
  `ErrKafkaStreamEnded`. Keep record data out of the `name` and `code` of your own errors.
- `k.health()` adds the instance to the readiness check: up while `running` or `rebalancing`.

`status()` returns:

| Status                        | Meaning                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `idle`, `starting`, `stopped` | The consumers have not started, are joining their groups, or were stopped |
| `running`                     | Every consumer works                                                      |
| `rebalancing`                 | A group is rebalancing                                                    |
| `disconnected`                | A consumer lost a broker for longer than `disconnectGrace`                |
| `failed`                      | A consumer failed or lost its group, and is reopening or joining again    |

With `recoverFetchErrors` the status does not change while a consumer recovers: listen to `fetchError`.

### Traces and lag

```ts
import { observeLag, traceDelivery } from '@caffeinejs/kafka/otel'
import { Second } from '@caffeinejs/std/duration'
import { registerInstrumentations } from '@opentelemetry/instrumentation'
import { KafkaInstrumentation } from '@platformatic/kafka-opentelemetry'

registerInstrumentations({ instrumentations: [new KafkaInstrumentation()] })
const stopLag = observeLag()

Kafka(k =>
  k
    .brokers('localhost:9092')
    .lagInterval(30 * Second)
    .wrap(traceDelivery),
)
```

- `traceDelivery` needs a registered context manager. Each record has a process span, a child of its send span. A batch runs
  in the span of its first record, with the baggage of none.
- The spans carry record keys and error messages. The `producedKeySerializer` and `consumedKeySerializer` options of
  `KafkaInstrumentation` replace the keys. The first gets a `Buffer` for a forwarded record. Unset, it shows a key that is
  an object as `[object Object]`. A process span has the key only when it is text.
- `kafka.consumer.lag` keeps the last value of a consumer that failed or was stopped.

An instance has one `wrap`. Put your own context inside `traceDelivery`:

```ts
const origin = new AsyncLocalStorage<string>()

k.wrap((event, fn) => traceDelivery(event, () => origin.run(event.topic, fn)))
```

`wrap` must call `fn` before it awaits anything. The listener, its retries, its sends and recovery run inside the context.

## License

[MIT](LICENSE)
