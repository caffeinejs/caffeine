import { describe, expect, it } from 'vitest'

import {
  ErrKafka,
  ErrKafkaAuthentication,
  ErrKafkaGroupConflict,
  ErrKafkaIdempotentAcks,
  ErrKafkaInvalidDuration,
  ErrKafkaInvalidOption,
  ErrKafkaInvalidSize,
  ErrKafkaInvalidTLS,
  ErrKafkaInvalidParameter,
  ErrKafkaInvalidRetryAttempt,
  ErrKafkaInvalidTopicName,
  ErrKafkaTopicProvisioning,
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

describe('errors of the concurrency and retry structure', () => {
  it.each([
    ['ErrKafkaGroupConflict', 'ERR_KAFKA_GROUP_CONFLICT', () => new ErrKafkaGroupConflict('conflict')],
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
  ])('keeps the library error as the cause of %s', (_name, create) => {
    expect(create().cause).toBe(cause)
  })
})
