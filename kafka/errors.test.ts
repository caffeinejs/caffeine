import { describe, expect, it } from 'vitest'

import {
  ErrKafkaGroupConflict,
  ErrKafkaInvalidBackOff,
  ErrKafkaInvalidOption,
  ErrKafkaInvalidParameter,
  ErrKafkaInvalidRetryAttempt,
  ErrKafkaInvalidTopicName,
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
    ['ErrKafkaInvalidBackOff', 'ERR_KAFKA_INVALID_BACK_OFF', () => new ErrKafkaInvalidBackOff('delay', -1)],
    ['ErrKafkaInvalidOption', 'ERR_KAFKA_INVALID_OPTION', () => new ErrKafkaInvalidOption('concurrency', 0)],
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
