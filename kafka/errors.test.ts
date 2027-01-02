import { UserError } from '@platformatic/kafka'
import { describe, expect, it } from 'vitest'

import {
  ErrKafka,
  ErrKafkaAuthentication,
  ErrKafkaBatchRecord,
  ErrKafkaDeserialization,
  ErrKafkaIdempotentAcks,
  ErrKafkaInvalidDuration,
  ErrKafkaInvalidOption,
  ErrKafkaInvalidSize,
  ErrKafkaInvalidTLS,
  ErrKafkaInvalidParameter,
  ErrKafkaInvalidRetryAttempt,
  ErrKafkaInvalidTopicName,
  ErrKafkaInvalidValue,
  ErrKafkaInvalidHandlerLifetime,
  ErrKafkaListenerConfiguration,
  ErrKafkaSchemaFetch,
  ErrKafkaSchemaFormat,
  ErrKafkaSchemaRegistryConflict,
  ErrKafkaSend,
  ErrKafkaTopicProvisioning,
  ErrKafkaUnknownGroup,
  ErrKafkaUnknownInstance,
} from './errors.js'

describe('ErrKafkaUnknownInstance', () => {
  it('offers the configured instances to reassign the handler to', () => {
    const err = new ErrKafkaUnknownInstance('Orders.on', 'ghost', ['default', 'orders'])

    expect(err.message).toContain('.install(Kafka("ghost", k => k.brokers(...)))')
    expect(err.message).toContain('to a configured instance: "default", "orders"')
  })

  it('offers no reassignment when no instance is configured', () => {
    // There is nowhere to reassign the handler to, so declaring the instance is the only fix.
    const err = new ErrKafkaUnknownInstance('Orders.on', 'ghost', [])

    expect(err.message).toContain('.install(Kafka("ghost", k => k.brokers(...)))')
    expect(err.message).not.toContain('reassign')
  })
})

describe('ErrKafkaUnknownGroup', () => {
  it('carries its code and name', () => {
    const err = new ErrKafkaUnknownGroup('orders', 'default', 'Pass the group id of one of its listeners: "billing"')

    expect(err.code).toBe('ERR_KAFKA_UNKNOWN_GROUP')
    expect(err.name).toBe('ErrKafkaUnknownGroup')
  })
})

describe('ErrKafkaInvalidHandlerLifetime', () => {
  it('carries its code and name', () => {
    const err = new ErrKafkaInvalidHandlerLifetime('OrdersConsumer')

    expect(err.code).toBe('ERR_KAFKA_INVALID_HANDLER_LIFETIME')
    expect(err.name).toBe('ErrKafkaInvalidHandlerLifetime')
  })
})

describe('ErrKafkaBatchRecord', () => {
  it('names the record that failed and keeps the listener error as its cause', () => {
    const cause = new Error('listener failure')
    const err = new ErrKafkaBatchRecord(2, cause)

    expect(err).toBeInstanceOf(ErrKafka)
    expect(err.name).toBe('ErrKafkaBatchRecord')
    expect(err.code).toBe('ERR_KAFKA_BATCH_RECORD')
    expect(err.index).toBe(2)
    expect(err.cause).toBe(cause)
  })
})

describe('ErrKafkaDeserialization', () => {
  it('carries its code and name, the failed part, the key bytes and the cause', () => {
    const key = Buffer.from('K')
    const cause = new Error('decoder failure')
    const err = new ErrKafkaDeserialization('orders', 'key', key, { cause })

    expect(err).toBeInstanceOf(ErrKafka)
    expect(err.name).toBe('ErrKafkaDeserialization')
    expect(err.code).toBe('ERR_KAFKA_DESERIALIZATION')
    expect(err.part).toBe('key')
    expect(err.key).toBe(key)
    expect(err.cause).toBe(cause)
  })

  it('names the headers as the failed part, with no key bytes', () => {
    const cause = new Error('mapper failure')
    const err = new ErrKafkaDeserialization('orders', 'header', undefined, { cause })

    expect(err.part).toBe('header')
    expect(err.key).toBe(undefined)
    expect(err.cause).toBe(cause)
  })
})

describe('ErrKafkaInvalidValue', () => {
  it('carries its code and name, the issues and the cause', () => {
    const issues = [{ path: 'qty', message: 'no' }]
    const cause = new Error('schema down')
    const refused = new ErrKafkaInvalidValue('orders', 'onOrder', issues)
    const thrown = new ErrKafkaInvalidValue('orders', 'onOrder', [], { cause })

    expect(refused).toBeInstanceOf(ErrKafka)
    expect(refused.name).toBe('ErrKafkaInvalidValue')
    expect(refused.code).toBe('ERR_KAFKA_INVALID_VALUE')
    expect(refused.issues).toBe(issues)
    expect(refused.cause).toBe(undefined)
    expect(thrown.cause).toBe(cause)
  })

  it('never quotes an issue message, nor a later issue, and cuts the path after 128 characters', () => {
    const err = new ErrKafkaInvalidValue('orders', 'onOrder', [
      { path: `${'a.'.repeat(64)}Z`, message: 'secret-token' },
      { path: 'second.path', message: 'other' },
    ])

    expect(err.message).not.toContain('secret-token')
    expect(err.message).not.toContain('Z')
    expect(err.message).not.toContain('second.path')
  })

  it('tells a refusal without issues from a schema that threw', () => {
    const refused = new ErrKafkaInvalidValue('orders', 'onOrder', [])
    const thrown = new ErrKafkaInvalidValue('orders', 'onOrder', [], { cause: new Error('schema down') })

    expect(refused.message).not.toBe(thrown.message)
  })
})

describe('ErrKafkaListenerConfiguration', () => {
  it('names the error and keeps what the callback threw as its cause', () => {
    const cause = new Error('callback failure')
    const err = new ErrKafkaListenerConfiguration('Orders.onOrder', cause)

    expect(err).toBeInstanceOf(ErrKafka)
    expect(err.name).toBe('ErrKafkaListenerConfiguration')
    expect(err.code).toBe('ERR_KAFKA_LISTENER_CONFIGURATION')
    expect(err.cause).toBe(cause)
  })
})

describe('errors of the concurrency and retry structure', () => {
  it.each([
    [
      'ErrKafkaInvalidDuration',
      'ERR_KAFKA_INVALID_DURATION',
      () => new ErrKafkaInvalidDuration('retry.backoff.delay', -1, 'is not a duration from 0ms to 2147483647ms'),
    ],
    [
      'ErrKafkaInvalidOption',
      'ERR_KAFKA_INVALID_OPTION',
      () => new ErrKafkaInvalidOption('concurrency', 0, 'is not a positive integer'),
    ],
    [
      'ErrKafkaInvalidRetryAttempt',
      'ERR_KAFKA_INVALID_RETRY_ATTEMPT',
      () => new ErrKafkaInvalidRetryAttempt('orders-g-retry-0', undefined),
    ],
    ['ErrKafkaInvalidTopicName', 'ERR_KAFKA_INVALID_TOPIC_NAME', () => new ErrKafkaInvalidTopicName('bad topic')],
    ['ErrKafkaInvalidParameter', 'ERR_KAFKA_INVALID_PARAMETER', () => new ErrKafkaInvalidParameter('http:body')],
  ])('names %s and codes it %s', (name, code, create) => {
    const err = create()

    expect(err.name).toBe(name)
    expect(err.code).toBe(code)
  })
})

describe('errors of the connection and producer options', () => {
  const cause = new Error('library failure')

  it.each([
    [
      'ErrKafkaInvalidSize',
      'ERR_KAFKA_INVALID_SIZE',
      () => new ErrKafkaInvalidSize('producer.maxBatchSize', 0, 'is not a size from 1 byte to 2147483647 bytes'),
    ],
    [
      'ErrKafkaInvalidTLS',
      'ERR_KAFKA_INVALID_TLS',
      () => new ErrKafkaInvalidTLS('"ca" and "caFile" are both set', undefined),
    ],
    ['ErrKafkaIdempotentAcks', 'ERR_KAFKA_IDEMPOTENT_ACKS', () => new ErrKafkaIdempotentAcks('leader')],
    ['ErrKafkaAuthentication', 'ERR_KAFKA_AUTHENTICATION', () => new ErrKafkaAuthentication('PLAIN', { cause })],
    [
      'ErrKafkaTopicProvisioning',
      'ERR_KAFKA_TOPIC_PROVISIONING',
      () => new ErrKafkaTopicProvisioning('create', 't', 'TOPIC_AUTHORIZATION_FAILED', { cause }),
    ],
    ['ErrKafkaSend', 'ERR_KAFKA_SEND', () => new ErrKafkaSend([{ topic: 't', value: 1 }], 'boom', { cause })],
    [
      'ErrKafkaSchemaRegistryConflict',
      'ERR_KAFKA_SCHEMA_REGISTRY_CONFLICT',
      () => new ErrKafkaSchemaRegistryConflict('serializers', 'value'),
    ],
    ['ErrKafkaSchemaFetch', 'ERR_KAFKA_SCHEMA_FETCH', () => new ErrKafkaSchemaFetch(42, { cause })],
    ['ErrKafkaSchemaFormat', 'ERR_KAFKA_SCHEMA_FORMAT', () => new ErrKafkaSchemaFormat('value')],
  ])('names %s and codes it %s', (name, code, create) => {
    const err = create()

    expect(err).toBeInstanceOf(ErrKafka)
    expect(err.name).toBe(name)
    expect(err.code).toBe(code)
  })

  it.each([
    ['ErrKafkaAuthentication', () => new ErrKafkaAuthentication('SCRAM-SHA-256', { cause })],
    ['ErrKafkaTopicProvisioning', () => new ErrKafkaTopicProvisioning('describe', 't', 'NETWORK', { cause })],
    ['ErrKafkaInvalidTLS', () => new ErrKafkaInvalidTLS('cannot read caFile "/x"', { cause })],
    ['ErrKafkaSend', () => new ErrKafkaSend([{ topic: 't', value: 1 }], 'boom', { cause })],
    ['ErrKafkaSchemaFetch', () => new ErrKafkaSchemaFetch(42, { cause })],
  ])('keeps the library error as the cause of %s', (_name, create) => {
    expect(create().cause).toBe(cause)
  })

  it('ErrKafkaSchemaFetch names the schema id it could not read', () => {
    expect(new ErrKafkaSchemaFetch(42, { cause }).schemaID).toBe(42)
  })

  // `headers()` of the registry object is the application's own, and a proxy's answer can end up in a parse error.
  it.each([
    ['a plain error', new Error('token=secret-token was refused')],
    ['an error class of the library', new UserError('token=secret-token was refused')],
    ['an HTTP status with more text', new UserError('[HTTP 401] token=secret-token was refused')],
    [
      'the last of several attempts',
      new AggregateError([new Error('first'), new UserError('token=secret-token was refused')], 'failed'),
    ],
  ])('ErrKafkaSchemaFetch keeps the text of its cause out of its message: %s', (_name, refused) => {
    const err = new ErrKafkaSchemaFetch(42, { cause: refused })

    expect(err.message).not.toContain('secret-token')
    expect(err.cause).toBe(refused)
  })

  it('ErrKafkaSchemaFetch gives the HTTP status of the last attempt', () => {
    const attempts = [new UserError('Failed to fetch a schema: [HTTP 503]'), new UserError('Failed: [HTTP 401]')]

    expect(new ErrKafkaSchemaFetch(42, { cause: new AggregateError(attempts, 'failed') }).message).toContain('HTTP 401')
  })

  // A topic can come from outside the application: a line break in it must not forge a second line in a log.
  it.each([
    ['LF', '\n', '"a\\nforged"'],
    ['CR', '\r', '"a\\rforged"'],
    ['NEL', '\u0085', '"a\\u0085forged"'],
    ['LS', '\u2028', '"a\\u2028forged"'],
    ['PS', '\u2029', '"a\\u2029forged"'],
  ])('ErrKafkaSend escapes a %s line break in a topic name', (_name, lineBreak, escaped) => {
    const err = new ErrKafkaSend([{ topic: `a${lineBreak}forged`, value: 1 }], 'down', { cause })

    expect(err.message).not.toContain(`a${lineBreak}forged`)
    expect(err.message).toContain(escaped)
  })

  it('ErrKafkaSend keeps its records, out of its message and its serialized properties', () => {
    const records = [
      { topic: 'a', value: 'secret-value', headers: { h: 'secret-header' } },
      { topic: 'b', value: 2 },
    ]
    const err = new ErrKafkaSend(records, 'down', { cause })

    expect(err.records).toBe(records)
    expect(Object.keys(err)).not.toContain('records')
    expect(JSON.stringify(Object.fromEntries(Object.entries(err)))).not.toContain('secret-value')
    expect(err.message).not.toContain('secret-value')
    expect(err.message).not.toContain('secret-header')
  })
})
