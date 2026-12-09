import type { InferConfig, SchemaSatisfies } from '@caffeinejs/application/config'
import { $t } from '@caffeinejs/application/schema'

import type { KafkaConfig } from '../config.js'

const backoffSchema = $t.Union([
  $t.Object({ type: $t.Literal('fixed'), delay: $t.Duration() }),
  $t.Object({
    type: $t.Literal('exponential'),
    delay: $t.Duration(),
    multiplier: $t.Optional($t.Number()),
    max: $t.Optional($t.Duration()),
  }),
])

/**
 * The schema of one kafka instance's configuration block, satisfying {@link KafkaConfig}. Hand the node to
 * `Kafka((k, { config }) => k.config(...))`.
 *
 * It covers every member of {@link KafkaConfig}. The backoff `delay` and `max` are durations written as text, such
 * as `500ms` or `2s`.
 *
 * Nothing is defaulted here: the feature owns its defaults. `brokers` is a `$t.List` so
 * `KAFKA__DEFAULT__BROKERS=a:9092,b:9092` works as well as a JSON array, and it stays optional so a missing broker
 * list fails as `ErrKafkaMissingBrokers`, which says what to do, rather than as a generic "required property"
 * complaint.
 */
export const KafkaConfigSchema = $t.Object({
  brokers: $t.Optional($t.List($t.String())),
  clientId: $t.Optional($t.String()),
  groupId: $t.Optional($t.String()),
  ackMode: $t.Optional($t.UnionEnum(['auto', 'record', 'manual'])),
  drainTimeout: $t.Optional($t.Duration()),
  fallbackMode: $t.Optional($t.UnionEnum(['earliest', 'latest', 'fail'])),
  retry: $t.Optional($t.Object({ attempts: $t.Number(), backoff: $t.Optional(backoffSchema) })),
  topicProvisioning: $t.Optional(
    $t.Object({
      autoCreate: $t.Optional($t.Boolean()),
      partitions: $t.Optional($t.Number()),
      replicas: $t.Optional($t.Number()),
    }),
  ),
  deadLetter: $t.Optional($t.Boolean()),
  maxRecoveryFailures: $t.Optional($t.Number()),
  concurrency: $t.Optional($t.Number()),
  maxBuffered: $t.Optional($t.Number()),
})

type _Satisfies = SchemaSatisfies<KafkaConfig, InferConfig<typeof KafkaConfigSchema>>
