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
        .solutions('Pass a topic to @KafkaListener, for example @KafkaListener({ topics: "orders" })')
        .reference('@caffeinejs/kafka', ErrKafkaMissingTopic)
        .build(),
      'ERR_KAFKA_MISSING_TOPIC',
    )
    this.name = 'ErrKafkaMissingTopic'
  }
}

/** Thrown when neither a listener nor its instance sets a group id. */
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

/** Thrown by `KafkaListenerContainer.pause` and `resume` when no listener of the instance consumes in the group. */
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
 * Thrown by a batch listener to name the record that failed, by its position in the array received. Every record before
 * it counts as handled, so a listener that handles records in parallel must throw any other error instead.
 *
 * @example
 * ```ts
 * for (const [index, message] of messages.entries()) {
 *   try {
 *     await this.orders.save(message.value)
 *   } catch (err) {
 *     throw new ErrKafkaBatchRecord(index, err)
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

/** Thrown when an option is out of its range, or does not apply where it is set. */
export class ErrKafkaInvalidOption extends ErrKafka {
  constructor(option: string, value: number | boolean | string, rule: string, ...solutions: string[]) {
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
 * Passed to the recoverer when a record's key, value or headers cannot be deserialized; such a record is never retried.
 * The record's `value` then holds bytes, and {@link key} holds those of a key that failed.
 */
export class ErrKafkaDeserialization extends ErrKafka {
  constructor(
    topic: string,
    /** The part that could not be deserialized; `header` when the `read` of the header mapper threw. */
    readonly part: 'key' | 'value' | 'header',
    /** The key's bytes when the key failed; `null` or `undefined` for a record with no key. */
    readonly key: Buffer | null | undefined,
    options: { cause: unknown },
  ) {
    super(
      errMessage(`Cannot deserialize the ${part === 'header' ? 'headers' : part} of a record from topic "${topic}"`)
        .solutions(
          part === 'header'
            ? 'Have the read of k.headerMapper(...) return as they are the headers it does not know'
            : 'Set deserializers on the @KafkaListener that reads the topic to ones that read its records',
        )
        .reference('@caffeinejs/kafka', ErrKafkaDeserialization)
        .build(),
      'ERR_KAFKA_DESERIALIZATION',
      options,
    )
    this.name = 'ErrKafkaDeserialization'
  }
}

/**
 * Passed to the recoverer when a record's value does not match the listener's schema, or the schema threw; such a
 * record is never retried. The message of an issue can quote the value.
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

/**
 * Thrown at start when Kafka would refuse the name of a retry or dead-letter topic, or when two source topics or groups
 * would share a retry topic.
 */
export class ErrKafkaInvalidTopicName extends ErrKafka {
  constructor(message: string) {
    super(message, 'ERR_KAFKA_INVALID_TOPIC_NAME')
    this.name = 'ErrKafkaInvalidTopicName'
  }
}

/** Thrown when a duration option is out of its range, or out of order with another timeout. */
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

/** Thrown when a size option is out of its range. */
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

/** Thrown when the TLS settings are ambiguous, a file they name cannot be read, or the key cannot be loaded. */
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
 * Thrown at start when the broker refuses the SASL handshake or the credentials, or a function given to `k.sasl(...)`
 * throws or rejects.
 */
export class ErrKafkaAuthentication extends ErrKafka {
  constructor(mechanism: string, options: ErrorOptions) {
    super(
      errMessage(
        `Cannot authenticate to Kafka with SASL "${mechanism}": the broker refused the handshake or the credentials, or a function given to k.sasl(...) failed`,
      )
        .solutions(
          'Set the username and password, or the token, the broker accepts for this client with k.sasl(...) or "sasl" in the configuration',
          "Set sasl.mechanism to one the broker's listener enables",
          'Read the cause when k.sasl(...) was given a function: it holds what the function threw',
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
 * cannot be read.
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
 * Thrown when a send fails, and what destroys a stream of `KafkaProducer.asStream()` whose batch fails. `records` holds
 * the records as given, some of which may have been written even so.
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
  constructor(groupID: string) {
    super(
      errMessage(`Cannot consume Kafka group "${groupID}": the message stream ended while the container was running`)
        .reference('@caffeinejs/kafka', ErrKafkaStreamEnded)
        .build(),
      'ERR_KAFKA_STREAM_ENDED',
    )
    this.name = 'ErrKafkaStreamEnded'
  }
}

/** Thrown when the integration is used without a broker address. */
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

/** Thrown at start when a schema registry and the instance's own serializers or deserializers set the same part. */
export class ErrKafkaSchemaRegistryConflict extends ErrKafka {
  constructor(option: 'serializers' | 'deserializers', part: 'key' | 'value') {
    const solutions = [`Remove ${part} from k.${option}(...)`]
    if (option === 'deserializers') {
      solutions.push('Set deserializers on the @KafkaListener that reads a topic without schemas')
    }
    super(
      errMessage(`Cannot use a schema registry: ${option}.${part} is also set on the instance`)
        .solutions(...solutions)
        .reference('@caffeinejs/kafka', ErrKafkaSchemaRegistryConflict)
        .build(),
      'ERR_KAFKA_SCHEMA_REGISTRY_CONFLICT',
    )
    this.name = 'ErrKafkaSchemaRegistryConflict'
  }
}

/**
 * A schema could not be read from the schema registry, or could not be compiled. It is the `cause` of the
 * {@link ErrKafkaSend} of a record sent with that schema, and on a consumer the `error` event carries it.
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

/** A consumed key or value is not in the schema registry's wire format: a zero byte, then the schema id in 4 bytes. */
export class ErrKafkaSchemaFormat extends ErrKafka {
  constructor(part: 'key' | 'value') {
    const example = part === 'key' ? '{ key: stringDeserializer }' : '{ value: jsonDeserializer }'
    super(
      errMessage(`Cannot deserialize the ${part}: it is not in the schema registry wire format`)
        .solutions(`Set deserializers on the @KafkaListener that reads a topic without schemas, such as ${example}`)
        .reference('@caffeinejs/kafka', ErrKafkaSchemaFormat)
        .build(),
      'ERR_KAFKA_SCHEMA_FORMAT',
    )
    this.name = 'ErrKafkaSchemaFormat'
  }
}
