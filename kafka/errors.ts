import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { KafkaProducerAcks } from './config.js'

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

/** Thrown when a handler is tagged for a kafka instance that was never configured. */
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
 * Thrown at start when listeners sharing a group id disagree on `autocommit`, `concurrency` or `maxBuffered`, or set
 * `autocommit` outside `ackMode: 'auto'`. Kafka commits per group, so one listener's setting would change another's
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
