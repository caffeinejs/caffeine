import { checkPartitions, type TopicSpec } from '../config.js'
import type { RetryTopic } from '../retry/retry.js'
import type { KafkaRuntime } from '../runtime.js'

/** The retry and dead-letter topics one listener's strategy declares, each with its source topic. */
export interface DeclaredTopics {
  /** Retry topics (delay tiers) one listener's strategy declares, keyed by retry-topic name, with their source. */
  retryTopics: Map<string, { spec: RetryTopic; source: string }>
  /**
   * Dead-letter topics the built-in recoverer publishes to under one listener's strategy, keyed by DLT name → its
   * source topic (for provisioning).
   */
  deadLetterTopics: Map<string, string>
}

/**
 * Asks the admin client to create the retry and dead-letter topics the listeners declare, unless provisioning is
 * turned off or the client factory has no admin client.
 *
 * A topic's partition count comes from the strategy, then the instance's `topicProvisioning.partitions`, then the
 * source topic's partition count, then `1`. Only the sources a topic inherits from are read. A failure rejects, with
 * the admin client closed.
 *
 * @throws ErrKafkaInvalidOption when a strategy's retry topic asks for a partition count no topic can have.
 */
export async function provisionTopics(runtime: KafkaRuntime, declared: Iterable<DeclaredTopics>): Promise<void> {
  const provisioning = runtime.config.topicProvisioning
  if (!provisioning.autoCreate) {
    return
  }

  const wanted = wantedTopics(declared)
  if (wanted.size === 0) {
    return
  }
  const inherit = inheritingSources(wanted, provisioning.partitions)
  const admin = runtime.clients.createAdmin?.(runtime.config, runtime.name)
  if (admin === undefined) {
    return
  }
  try {
    const counts =
      inherit.size === 0 ? new Map<string, number>() : ((await admin.partitionCounts?.([...inherit])) ?? new Map())
    const specs: TopicSpec[] = [...wanted].map(([topic, { source, explicit }]) => ({
      topic,
      partitions: explicit ?? provisioning.partitions ?? counts.get(source) ?? 1,
      replicas: provisioning.replicas,
    }))
    await admin.createTopics(specs)
  } catch (error) {
    // The provisioning failure is the one to report, not a failure to close after it.
    await admin.close().catch(() => undefined)
    throw error
  }
  await admin.close()
}

// Each topic to create with its source (for inheritance) and any strategy-explicit partition override.
function wantedTopics(declared: Iterable<DeclaredTopics>): Map<string, { source: string; explicit?: number }> {
  const wanted = new Map<string, { source: string; explicit?: number }>()
  for (const topics of declared) {
    for (const { spec, source } of topics.retryTopics.values()) {
      // A strategy the application wrote may ask for any count: the wire carries a 32-bit integer.
      checkPartitions(
        `partitions of retry topic "${spec.topic}"`,
        spec.partitions,
        'Return a partition count from 1 to 2147483647 from the retry strategy topics()',
      )
      wanted.set(spec.topic, { source, explicit: spec.partitions })
    }
    for (const [dltTopic, source] of topics.deadLetterTopics) {
      if (!wanted.has(dltTopic)) {
        wanted.set(dltTopic, { source })
      }
    }
  }
  return wanted
}

// The sources whose partition count a topic inherits: none when the strategy or the instance sets the count.
function inheritingSources(
  wanted: Map<string, { source: string; explicit?: number }>,
  partitions: number | undefined,
): Set<string> {
  const inherit = new Set<string>()
  for (const { source, explicit } of wanted.values()) {
    if (explicit === undefined && partitions === undefined) {
      inherit.add(source)
    }
  }
  return inherit
}
