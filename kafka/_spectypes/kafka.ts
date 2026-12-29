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

const reauthentication = {
  reauthFraction: $t.Optional($t.Number()),
  reauthLeadTime: $t.Optional($t.Duration()),
  lazyReauthentication: $t.Optional($t.Boolean()),
}

/**
 * The schema of one kafka instance's configuration block, satisfying {@link KafkaConfig}. Hand the node to
 * `Kafka((k, { config }) => k.config(...))`.
 *
 * It covers every member of {@link KafkaConfig}. Durations are written as text, such as `500ms` or `2s`, and sizes
 * as text such as `16kb` or `1mb`. The SASL `password` and `token`, the TLS `key` and its `passphrase` are secrets:
 * anything that shows the configuration, such as the devtools, masks them.
 *
 * Nothing is defaulted here: the feature owns its defaults. `brokers` is a `$t.List` so
 * `KAFKA__DEFAULT__BROKERS=a:9092,b:9092` works as well as a JSON array, and it stays optional so a missing broker
 * list fails as `ErrKafkaMissingBrokers`, which says what to do, rather than as a generic "required property"
 * complaint.
 */
export const KafkaConfigSchema = $t.Object({
  brokers: $t.Optional($t.List($t.String())),
  clientId: $t.Optional($t.String()),
  sasl: $t.Optional(
    $t.Union([
      $t.Object({
        mechanism: $t.UnionEnum(['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512']),
        username: $t.String(),
        password: $t.Secret($t.String()),
        ...reauthentication,
      }),
      $t.Object({
        mechanism: $t.Literal('OAUTHBEARER'),
        token: $t.Secret($t.String()),
        oauthBearerExtensions: $t.Optional($t.Record($t.String(), $t.String())),
        ...reauthentication,
      }),
    ]),
  ),
  tls: $t.Optional(
    $t.Union([
      $t.Boolean(),
      $t.Object({
        ca: $t.Optional($t.String()),
        caFile: $t.Optional($t.String()),
        cert: $t.Optional($t.String()),
        certFile: $t.Optional($t.String()),
        key: $t.Optional($t.Secret($t.String())),
        keyFile: $t.Optional($t.String()),
        passphrase: $t.Optional($t.Secret($t.String())),
      }),
    ]),
  ),
  tlsServerName: $t.Optional($t.Union([$t.Boolean(), $t.String()])),
  producer: $t.Optional(
    $t.Object({
      acks: $t.Optional($t.UnionEnum(['all', 'leader', 'none'])),
      idempotent: $t.Optional($t.Boolean()),
      compression: $t.Optional($t.UnionEnum(['none', 'gzip', 'snappy', 'lz4', 'zstd'])),
      linger: $t.Optional($t.Duration()),
      maxBatchSize: $t.Optional($t.Bytes()),
      // The number first: text from the environment converts through the first member that takes it, so `1` stays 1.
      retries: $t.Optional($t.Union([$t.Number(), $t.Boolean()])),
      retryDelay: $t.Optional($t.Duration()),
      sendTimeout: $t.Optional($t.Duration()),
      autocreateTopics: $t.Optional($t.Boolean()),
      repeatOnStaleMetadata: $t.Optional($t.Boolean()),
      maxBufferedMessages: $t.Optional($t.Number()),
      maxBufferedSize: $t.Optional($t.Bytes()),
      orderedSends: $t.Optional($t.Boolean()),
    }),
  ),
  consumer: $t.Optional(
    $t.Object({
      sessionTimeout: $t.Optional($t.Duration()),
      rebalanceTimeout: $t.Optional($t.Duration()),
      heartbeatInterval: $t.Optional($t.Duration()),
      fetchMinSize: $t.Optional($t.Bytes()),
      fetchMaxSize: $t.Optional($t.Bytes()),
      fetchMaxPartitionSize: $t.Optional($t.Bytes()),
      fetchMaxWait: $t.Optional($t.Duration()),
      clientRack: $t.Optional($t.String()),
      checkCrcs: $t.Optional($t.Boolean()),
      autocreateTopics: $t.Optional($t.Boolean()),
      fetchErrorBackoff: $t.Optional($t.Duration()),
      recoverFetchErrors: $t.Optional($t.Boolean()),
      isolationLevel: $t.Optional($t.UnionEnum(['read_committed', 'read_uncommitted'])),
      highWaterMark: $t.Optional($t.Number()),
      commitLinger: $t.Optional($t.Duration()),
      keepPositionsOnRebalance: $t.Optional($t.Boolean()),
      waitForPendingCommitsOnRebalance: $t.Optional($t.Boolean()),
      heartbeatStallTimeout: $t.Optional($t.Duration()),
      leaveGroupTimeout: $t.Optional($t.Duration()),
      groupProtocol: $t.Optional($t.UnionEnum(['classic', 'consumer'])),
      groupRemoteAssignor: $t.Optional($t.String()),
      groupInstanceId: $t.Optional($t.String()),
      groupLostRejoinDelay: $t.Optional($t.Duration()),
      protocols: $t.Optional(
        $t.Array($t.Object({ name: $t.String(), version: $t.Number(), metadata: $t.Optional($t.String()) })),
      ),
    }),
  ),
  client: $t.Optional(
    $t.Object({
      timeout: $t.Optional($t.Duration()),
      connectTimeout: $t.Optional($t.Duration()),
      requestTimeout: $t.Optional($t.Duration()),
      maxInflights: $t.Optional($t.Number()),
      maxResponseSize: $t.Optional($t.Bytes()),
      keepAlive: $t.Optional(
        $t.Object({
          initialDelay: $t.Optional($t.Duration()),
          interval: $t.Optional($t.Duration()),
          count: $t.Optional($t.Number()),
        }),
      ),
      connectionsMaxIdle: $t.Optional($t.Duration()),
      handleBackPressure: $t.Optional($t.Boolean()),
      metadataMaxAge: $t.Optional($t.Duration()),
      knownBrokersMaxAge: $t.Optional($t.Duration()),
      maxAbsentKnownBrokers: $t.Optional($t.Number()),
      maxRetryErrors: $t.Optional($t.Number()),
      // The number first: text from the environment converts through the first member that takes it, so `1` stays 1.
      retries: $t.Optional($t.Union([$t.Number(), $t.Boolean()])),
      retryDelay: $t.Optional($t.Duration()),
      strict: $t.Optional($t.Boolean()),
    }),
  ),
  groupId: $t.Optional($t.String()),
  ackMode: $t.Optional($t.UnionEnum(['auto', 'record', 'manual'])),
  drainTimeout: $t.Optional($t.Duration()),
  fallbackMode: $t.Optional($t.UnionEnum(['earliest', 'latest', 'duration', 'fail'])),
  fallbackDuration: $t.Optional($t.Duration()),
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
  errorDetail: $t.Optional($t.UnionEnum(['minimal', 'message', 'debug'])),
  lagInterval: $t.Optional($t.Duration()),
})

type _Satisfies = SchemaSatisfies<KafkaConfig, InferConfig<typeof KafkaConfigSchema>>
