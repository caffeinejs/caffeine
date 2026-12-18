import type { SchemaIssue } from '@caffeinejs/application/schema'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { KafkaOutboundMessage, KafkaProducerAcks } from './config.js'

/** Base error for the Kafka integration. */
export class ErrKafka extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrKafka'
    this.code = code
  }
}

/** Thrown when a `@KafkaListener` method is declared without a topic to subscribe to. */
export class ErrKafkaMissingTopic extends ErrKafka {
  constructor(handler: string) {
    super(
      errMessage(`Cannot register Kafka listener "${handler}": no topic declared`)
        .solutions('Pass a topic to @KafkaListener, for example @KafkaListener({ topic: "orders" })')
        .reference('@caffeinejs/kafka', ErrKafkaMissingTopic)
        .build(),
      'ERR_KAFKA_MISSING_TOPIC',
    )
    this.name = 'ErrKafkaMissingTopic'
  }
}

/**
 * Thrown when no group id can be resolved for a listener (no per-listener group and no default). Where the group id
 * is set depends on how the listener was declared, so the solutions come from the throw site.
 */
export class ErrKafkaMissingGroupID extends ErrKafka {
  constructor(handler: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot register Kafka listener "${handler}": no group id resolved`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaMissingGroupID)
        .build(),
      'ERR_KAFKA_MISSING_GROUP_ID',
    )
    this.name = 'ErrKafkaMissingGroupID'
  }
}

/**
 * Thrown at start when the callback of a `@KafkaListener`, `@KafkaRetry` or `@KafkaDeadLetter` throws. `cause` is
 * what it threw.
 */
export class ErrKafkaListenerConfiguration extends ErrKafka {
  constructor(listener: string, cause: unknown) {
    super(
      errMessage(`Cannot configure Kafka listener "${listener}": the callback of one of its decorators threw`)
        .reference('@caffeinejs/kafka', ErrKafkaListenerConfiguration)
        .build(),
      'ERR_KAFKA_LISTENER_CONFIGURATION',
      { cause },
    )
    this.name = 'ErrKafkaListenerConfiguration'
  }
}

/** Thrown at start-up when a handler is transient, by its own `@Lifetime` or by the container's default scope. */
export class ErrKafkaInvalidHandlerLifetime extends ErrKafka {
  constructor(handler: string) {
    super(
      errMessage(`Cannot start Kafka handler "${handler}": its lifetime is transient`)
        .solutions(
          'Give the handler a lifetime: @Lifetime(Scopes.SINGLETON)',
          'Or, for an object per delivery, use @Lifetime(Scopes.REQUEST) and open a request scope in k.wrap(...)',
        )
        .reference('@caffeinejs/kafka', ErrKafkaInvalidHandlerLifetime)
        .build(),
      'ERR_KAFKA_INVALID_HANDLER_LIFETIME',
    )
    this.name = 'ErrKafkaInvalidHandlerLifetime'
  }
}

/** Thrown when a handler names a kafka instance that was never configured. */
export class ErrKafkaUnknownInstance extends ErrKafka {
  constructor(handler: string, instance: string, configured: string[]) {
    const fixes = [`Declare the instance with .install(Kafka("${instance}", k => k.brokers(...)))`]
    if (configured.length > 0) {
      const names = configured.map(name => `"${name}"`).join(', ')
      fixes.push(`Or reassign the handler with @KafkaHandler({ instance: "..." }) to a configured instance: ${names}`)
    }
    super(
      errMessage(`Cannot start Kafka handler "${handler}": no integration named "${instance}" is configured`)
        .solutions(...fixes)
        .reference('@caffeinejs/kafka', ErrKafkaUnknownInstance)
        .build(),
      'ERR_KAFKA_UNKNOWN_INSTANCE',
    )
    this.name = 'ErrKafkaUnknownInstance'
  }
}

/**
 * Thrown by `KafkaListenerContainer.pause` and `resume` when no listener of the instance consumes in the group. Which
 * groups it has depends on the instance, so the solutions come from the throw site.
 */
export class ErrKafkaUnknownGroup extends ErrKafka {
  constructor(groupID: string, instance: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot find Kafka group "${groupID}": no listener of instance "${instance}" consumes in it`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaUnknownGroup)
        .build(),
      'ERR_KAFKA_UNKNOWN_GROUP',
    )
    this.name = 'ErrKafkaUnknownGroup'
  }
}

/** Passed to the recoverer when a handler kept calling `ctx.nack()` until the retry budget was exhausted. */
export class ErrKafkaNackExhausted extends ErrKafka {
  constructor(topic: string, attempts: number) {
    super(
      errMessage(`Cannot redeliver message from topic "${topic}": nack retries exhausted after ${attempts} attempts`)
        .reference('@caffeinejs/kafka', ErrKafkaNackExhausted)
        .build(),
      'ERR_KAFKA_NACK_EXHAUSTED',
    )
    this.name = 'ErrKafkaNackExhausted'
  }
}

/**
 * Thrown by a batch listener to name the record that failed. `index` is its position in the array this call received.
 *
 * Every record before it must be fully handled, because the engine commits them, under `manual` too, without an
 * `ack()`. A listener that handles records in parallel throws any other error instead. Retry classification, the
 * recoverer and the dead-letter headers see `cause`.
 *
 * @example
 * ```ts
 * @KafkaListener({ topic: 'orders', batch: true })
 * async onOrders(messages: KafkaMessage<Order>[]) {
 *   for (const [index, message] of messages.entries()) {
 *     try {
 *       await this.orders.save(message.value)
 *     } catch (err) {
 *       throw new ErrKafkaBatchRecord(index, err)
 *     }
 *   }
 * }
 * ```
 */
export class ErrKafkaBatchRecord extends ErrKafka {
  readonly index: number

  constructor(index: number, cause: unknown) {
    super(
      errMessage(`Cannot handle the Kafka batch record at index ${index}`)
        .reference('@caffeinejs/kafka', ErrKafkaBatchRecord)
        .build(),
      'ERR_KAFKA_BATCH_RECORD',
      { cause },
    )
    this.name = 'ErrKafkaBatchRecord'
    this.index = index
  }
}

/**
 * Thrown at start when listeners sharing a group id disagree on `autocommit`, `concurrency` or `maxBuffered`, or set
 * `autocommit` outside `ackMode: 'auto'`, or when a batch listener shares a topic with another listener of its group or
 * reads one of the group's retry topics. Kafka commits per group, so one listener's setting would change another's
 * delivery.
 */
export class ErrKafkaGroupConflict extends ErrKafka {
  constructor(message: string) {
    super(message, 'ERR_KAFKA_GROUP_CONFLICT')
    this.name = 'ErrKafkaGroupConflict'
  }
}

/** Thrown when a numeric option is out of its range. The rule and the solutions come from the throw site. */
export class ErrKafkaInvalidOption extends ErrKafka {
  constructor(option: string, value: number, rule: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot configure Kafka ${option}: ${value} ${rule}`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaInvalidOption)
        .build(),
      'ERR_KAFKA_INVALID_OPTION',
    )
    this.name = 'ErrKafkaInvalidOption'
  }
}

/**
 * Passed to the recoverer when a record read from a retry topic has a missing or malformed `x-retry-attempt` header,
 * so the listener never ran for it.
 */
export class ErrKafkaInvalidRetryAttempt extends ErrKafka {
  constructor(topic: string, value: string | undefined) {
    const detail = value === undefined ? 'is missing' : `"${value}" is not a positive integer`
    super(
      errMessage(`Cannot retry a record from topic "${topic}": its x-retry-attempt header ${detail}`)
        .solutions('Publish to a retry topic only through its retry strategy, which writes the header')
        .reference('@caffeinejs/kafka', ErrKafkaInvalidRetryAttempt)
        .build(),
      'ERR_KAFKA_INVALID_RETRY_ATTEMPT',
    )
    this.name = 'ErrKafkaInvalidRetryAttempt'
  }
}

// The longest path an error quotes: a record's keys are the producer's, so the line stays bounded.
const MAX_PATH = 128

/**
 * Passed to the recoverer when a record's key or value cannot be deserialized, so the listener never ran for it. It is
 * never retried. The record's `value` then holds the value's bytes as the broker sent them. When the key failed, the
 * record's `key` is `undefined` and {@link key} holds its bytes. `cause` is what the deserializer threw.
 *
 * The bytes are copies the engine took before the deserializer ran when the listener's group has a recoverer, a
 * dead-letter topic or a retry topic. Otherwise they are the buffers the deserializer received.
 */
export class ErrKafkaDeserialization extends ErrKafka {
  constructor(
    topic: string,
    /** The part that could not be deserialized. The value is not tried once the key failed. */
    readonly part: 'key' | 'value',
    /** The key's bytes when the key failed; `null` or `undefined` for a record with no key. */
    readonly key: Buffer | null | undefined,
    options: { cause: unknown },
  ) {
    super(
      errMessage(`Cannot deserialize the ${part} of a record from topic "${topic}"`)
        .solutions('Set deserializers on the @KafkaListener that reads the topic to ones that read its records')
        .reference('@caffeinejs/kafka', ErrKafkaDeserialization)
        .build(),
      'ERR_KAFKA_DESERIALIZATION',
      options,
    )
    this.name = 'ErrKafkaDeserialization'
  }
}

/**
 * Passed to the recoverer when a record's value does not match the `schema.value` of its `@KafkaListener`, or the
 * schema threw, so the listener never ran for it. It is never retried. `issues` lists what the schema refused, empty
 * when it threw; the thrown error is then the `cause`. An issue's message comes from the schema's library and can quote
 * the value; the error's own message never does.
 */
export class ErrKafkaInvalidValue extends ErrKafka {
  constructor(
    topic: string,
    listener: string,
    readonly issues: readonly SchemaIssue[],
    options?: { cause: unknown },
  ) {
    super(
      errMessage(
        `Cannot handle a record from topic "${topic}" in listener "${listener}": ${invalidValue(issues, options !== undefined)}`,
      )
        .solutions(
          'Produce values that schema.value on the @KafkaListener accepts',
          'Or change schema.value to accept them',
        )
        .reference('@caffeinejs/kafka', ErrKafkaInvalidValue)
        .build(),
      'ERR_KAFKA_INVALID_VALUE',
      options,
    )
    this.name = 'ErrKafkaInvalidValue'
  }
}

// What the schema found and where, without its library's message.
function invalidValue(issues: readonly SchemaIssue[], threw: boolean): string {
  if (threw) {
    return 'its schema threw'
  }
  const [first] = issues
  const path = first === undefined || first.path.length <= MAX_PATH ? first?.path : `${first.path.slice(0, MAX_PATH)}…`
  const where = path === undefined || path === '' ? '' : `, the first at "${path}"`
  return `its value does not match the schema: ${issues.length} ${issues.length === 1 ? 'error' : 'errors'}${where}`
}

/** Thrown at start when a retry or dead-letter topic name is not one Kafka accepts, or two groups map to one retry topic. */
export class ErrKafkaInvalidTopicName extends ErrKafka {
  constructor(message: string) {
    super(message, 'ERR_KAFKA_INVALID_TOPIC_NAME')
    this.name = 'ErrKafkaInvalidTopicName'
  }
}

/**
 * Thrown when a duration option is out of its range, or out of order with another timeout. The rule and the solutions
 * come from the throw site.
 */
export class ErrKafkaInvalidDuration extends ErrKafka {
  constructor(option: string, value: Duration, rule: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot configure Kafka ${option}: ${value}ms ${rule}`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaInvalidDuration)
        .build(),
      'ERR_KAFKA_INVALID_DURATION',
    )
    this.name = 'ErrKafkaInvalidDuration'
  }
}

/** Thrown when a size option is out of its range. The rule and the solutions come from the throw site. */
export class ErrKafkaInvalidSize extends ErrKafka {
  constructor(option: string, value: ByteSize, rule: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot configure Kafka ${option}: ${value} bytes ${rule}`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaInvalidSize)
        .build(),
      'ERR_KAFKA_INVALID_SIZE',
    )
    this.name = 'ErrKafkaInvalidSize'
  }
}

/**
 * Thrown when the TLS settings are ambiguous, a file they name cannot be read, or the key cannot be loaded. The
 * solutions come from the throw site.
 */
export class ErrKafkaInvalidTLS extends ErrKafka {
  constructor(detail: string, options: ErrorOptions | undefined, ...solutions: string[]) {
    super(
      errMessage(`Cannot configure Kafka tls: ${detail}`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaInvalidTLS)
        .build(),
      'ERR_KAFKA_INVALID_TLS',
      options,
    )
    this.name = 'ErrKafkaInvalidTLS'
  }
}

/** Thrown at start when the producer is idempotent and `acks` is not `all`, which idempotence requires. */
export class ErrKafkaIdempotentAcks extends ErrKafka {
  constructor(acks: KafkaProducerAcks) {
    super(
      errMessage(`Cannot configure Kafka producer acks "${acks}": the idempotent producer requires acks "all"`)
        .solutions(`Set producer idempotent to false to use acks "${acks}"`, 'Or remove acks to keep the default "all"')
        .reference('@caffeinejs/kafka', ErrKafkaIdempotentAcks)
        .build(),
      'ERR_KAFKA_IDEMPOTENT_ACKS',
    )
    this.name = 'ErrKafkaIdempotentAcks'
  }
}

/**
 * Thrown at start when the broker refuses the SASL handshake or the credentials. The cause is the library's error. The
 * message never carries the username or the password.
 */
export class ErrKafkaAuthentication extends ErrKafka {
  constructor(mechanism: string, options: ErrorOptions) {
    super(
      errMessage(
        `Cannot authenticate to Kafka with SASL "${mechanism}": the broker refused the handshake or the credentials`,
      )
        .solutions(
          'Set the username and password the broker holds for this client with k.sasl(...) or "sasl" in the configuration',
          "Set sasl.mechanism to one the broker's listener enables",
        )
        .reference('@caffeinejs/kafka', ErrKafkaAuthentication)
        .build(),
      'ERR_KAFKA_AUTHENTICATION',
      options,
    )
    this.name = 'ErrKafkaAuthentication'
  }
}

/**
 * Thrown at start when a retry or dead-letter topic cannot be created, or the partition count of its source topic
 * cannot be read. A topic that already exists is not an error. The cause is the library's error.
 */
export class ErrKafkaTopicProvisioning extends ErrKafka {
  constructor(operation: 'create' | 'describe', topic: string, reason: string, options: ErrorOptions) {
    const message =
      operation === 'create'
        ? errMessage(`Cannot create Kafka topic "${topic}": ${reason}`).solutions(
            "Grant the client's principal the Create operation on the topic or the cluster",
            'Or create the topic yourself and set topicProvisioning({ autoCreate: false })',
          )
        : errMessage(`Cannot read the partition count of Kafka topic "${topic}": ${reason}`).solutions(
            "Grant the client's principal the Describe operation on the topic",
            'Or set topicProvisioning({ partitions: 3 }) so no partition count is read',
          )
    super(
      message.reference('@caffeinejs/kafka', ErrKafkaTopicProvisioning).build(),
      'ERR_KAFKA_TOPIC_PROVISIONING',
      options,
    )
    this.name = 'ErrKafkaTopicProvisioning'
  }
}

// A topic as a message prints it: quoted, with every character that could start a new line in a log escaped.
function quotedTopic(topic: string): string {
  return JSON.stringify(topic).replace(
    /[\u0085\u2028\u2029]/g,
    char => String.raw`\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/**
 * Thrown by `KafkaTemplate.send`, `sendMessage` and `sendBatch`, and so by `KafkaContext.send`, when a send fails.
 * `records` are the records as given, before serialization; the cause is the error the send failed with.
 *
 * A record of a batch may have been written even so: the producer sends each partition leader's records in its own
 * request. `records` is not enumerable, so a logger that serializes the error leaves the record values out.
 */
export class ErrKafkaSend extends ErrKafka {
  declare readonly records: readonly KafkaOutboundMessage[]

  constructor(records: readonly KafkaOutboundMessage[], reason: string, options: ErrorOptions) {
    const topics = [...new Set(records.map(record => record.topic))]
    const count = records.length === 1 ? '1 record' : `${records.length} records`
    const where = `${topics.length === 1 ? 'topic' : 'topics'} ${topics.map(quotedTopic).join(', ')}`
    super(
      errMessage(`Cannot send ${count} to Kafka ${where}: ${reason}`)
        .reference('@caffeinejs/kafka', ErrKafkaSend)
        .build(),
      'ERR_KAFKA_SEND',
      options,
    )
    this.name = 'ErrKafkaSend'
    Object.defineProperty(this, 'records', { value: records })
  }
}

/** Thrown at start when a `@KafkaListener` method declares a parameter whose type is not a Kafka parameter. */
export class ErrKafkaInvalidParameter extends ErrKafka {
  constructor(type: string) {
    super(
      errMessage(`Cannot inject a Kafka listener parameter: "${type}" is not a Kafka parameter type`)
        .solutions('Declare the listener parameters with @KafkaParams, such as @KafkaParams(k => [k.value()])')
        .reference('@caffeinejs/kafka', ErrKafkaInvalidParameter)
        .build(),
      'ERR_KAFKA_INVALID_PARAMETER',
    )
    this.name = 'ErrKafkaInvalidParameter'
  }
}

/** Carried by the container's `error` event when a consumer's message stream ends while the container runs. */
export class ErrKafkaStreamEnded extends ErrKafka {
  constructor(groupId: string) {
    super(
      errMessage(`Cannot consume Kafka group "${groupId}": the message stream ended while the container was running`)
        .reference('@caffeinejs/kafka', ErrKafkaStreamEnded)
        .build(),
      'ERR_KAFKA_STREAM_ENDED',
    )
    this.name = 'ErrKafkaStreamEnded'
  }
}

/** Thrown when the integration is used without a broker address. The solutions come from the throw site. */
export class ErrKafkaMissingBrokers extends ErrKafka {
  constructor(...solutions: string[]) {
    super(
      errMessage('Cannot start Kafka integration: no brokers configured')
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaMissingBrokers)
        .build(),
      'ERR_KAFKA_MISSING_BROKERS',
    )
    this.name = 'ErrKafkaMissingBrokers'
  }
}

/** Thrown at start when a schema registry is set together with a value serializer or deserializer of the instance. */
export class ErrKafkaSchemaRegistryConflict extends ErrKafka {
  constructor(option: 'serializers' | 'deserializers') {
    const solutions = [`Remove value from k.${option}(...)`]
    if (option === 'deserializers') {
      solutions.push('Set deserializers on the @KafkaListener that reads a topic without schemas')
    }
    super(
      errMessage(`Cannot use a schema registry: ${option}.value is also set on the instance`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaSchemaRegistryConflict)
        .build(),
      'ERR_KAFKA_SCHEMA_REGISTRY_CONFLICT',
    )
    this.name = 'ErrKafkaSchemaRegistryConflict'
  }
}

/**
 * A schema could not be read from the schema registry, or could not be compiled. The cause is the error of
 * `@platformatic/kafka`, or what a callback of the registry object threw. There is none for a schema type that
 * `@platformatic/kafka` does not know.
 *
 * The message gives the registry's HTTP status when it refused the schema, and never the cause's own text:
 * `errorDetail('debug')` logs the cause too.
 *
 * It is the cause of the {@link ErrKafkaSend} of a record sent with that schema. On a consumer it fails the message
 * stream, and the container's `error` event carries it.
 */
export class ErrKafkaSchemaFetch extends ErrKafka {
  readonly schemaID: number

  constructor(schemaID: number, options: { cause: unknown }) {
    super(
      errMessage(`Cannot read schema ${schemaID} from the schema registry: ${schemaFailure(options.cause)}`)
        .reference('@caffeinejs/kafka', ErrKafkaSchemaFetch)
        .build(),
      'ERR_KAFKA_SCHEMA_FETCH',
      options,
    )
    this.name = 'ErrKafkaSchemaFetch'
    this.schemaID = schemaID
  }
}

// Why a schema could not be read: the HTTP status of the last attempt, or a fixed text. The rest of a cause's message
// can hold what a callback of the application or an unexpected answer said.
function schemaFailure(cause: unknown): string {
  if (cause === undefined) {
    return '@platformatic/kafka does not know its type'
  }
  const attempts = (cause as { errors?: unknown } | null)?.errors
  const last = (Array.isArray(attempts) ? attempts.at(-1) : cause) as { message?: unknown } | null | undefined
  const status = /\[HTTP (\d{3})\]/.exec(String(last?.message))?.[1]
  return status === undefined
    ? 'it could not be fetched or compiled, see the cause'
    : `the registry answered HTTP ${status}`
}

/** A consumed value is not in the schema registry's wire format: a zero byte, then the schema id in 4 bytes. */
export class ErrKafkaSchemaFormat extends ErrKafka {
  constructor() {
    super(
      errMessage('Cannot deserialize the value: it is not in the schema registry wire format')
        .solutions(
          'Set deserializers on the @KafkaListener that reads a topic without schemas, such as { value: jsonDeserializer }',
        )
        .reference('@caffeinejs/kafka', ErrKafkaSchemaFormat)
        .build(),
      'ERR_KAFKA_SCHEMA_FORMAT',
    )
    this.name = 'ErrKafkaSchemaFormat'
  }
}
