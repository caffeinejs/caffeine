import * as kafka from './index.js'

/**
 * The package entry offers no way to hand the integration other clients: `Kafka()` takes no options, and the builder
 * is published as a type only, so its constructor cannot be reached. Nothing at run time checks it, so
 * `npm run test:typecheck` is the test.
 */

const clients = {}

// @ts-expect-error — the default instance takes no options argument.
kafka.Kafka(k => k, { clients })

// @ts-expect-error — nor does a named instance.
kafka.Kafka('orders', k => k, { clients })

// @ts-expect-error — the builder is a type only.
void kafka.KafkaBuilder

// The start position is published with the entry, so an application can type the value it configures.
const fallbackMode: kafka.KafkaFallbackMode = 'earliest'
void fallbackMode

// @ts-expect-error — only the start positions `@platformatic/kafka` knows are accepted.
const unknownFallbackMode: kafka.KafkaFallbackMode = 'committed'
void unknownFallbackMode
