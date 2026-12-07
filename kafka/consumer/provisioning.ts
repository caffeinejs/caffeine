import type { TopicSpec } from '../config.js'
import type { RetryTopic } from '../retry/retry.js'
import type { KafkaRuntime } from '../runtime.js'

/** The retry and dead-letter topics one consumer group's strategies declare, each with its source topic. */
export interface DeclaredTopics {
  /** Retry topics (delay tiers) this group's strategies declare, keyed by retry-topic name, with their source. */
  retryTopics: Map<string, { spec: RetryTopic; source: string }>
  /** Dead-letter topics this group's strategies target, keyed by DLT name → its source topic (for provisioning). */
  deadLetterTopics: Map<string, string>
}

/**
 * Asks the admin client to create the retry and dead-letter topics the groups declare, unless provisioning is
 * turned off or the client factory has no admin client.
 *
 * A topic's partition count comes from the strategy, then the instance's `topicProvisioning.partitions`, then the
 * source topic's partition count, then `1`.
 */
export async function provisionTopics(runtime: KafkaRuntime, groups: Iterable<DeclaredTopics>): Promise<void> {
  const provisioning = runtime.config.topicProvisioning
  if (!provisioning.autoCreate) {
    return
  }

  // Each topic to create with its source (for inheritance) and any strategy-explicit partition override.
  const wanted = new Map<string, { source: string; explicit?: number }>()
  const sources = new Set<string>()
  for (const group of groups) {
    for (const { spec, source } of group.retryTopics.values()) {
      wanted.set(spec.topic, { source, explicit: spec.partitions })
      sources.add(source)
    }
    for (const [dltTopic, source] of group.deadLetterTopics) {
      if (!wanted.has(dltTopic)) {
        wanted.set(dltTopic, { source })
        sources.add(source)
      }
    }
  }

  if (wanted.size === 0) {
    return
  }
  const admin = runtime.clients.createAdmin?.(runtime.config)
  if (admin === undefined) {
    return
  }
  try {
    const counts = (await admin.partitionCounts?.([...sources])) ?? new Map<string, number>()
    const specs: TopicSpec[] = [...wanted].map(([topic, { source, explicit }]) => ({
      topic,
      partitions: explicit ?? provisioning.partitions ?? counts.get(source) ?? 1,
      replicas: provisioning.replicas,
    }))
    await admin.createTopics(specs)
  } finally {
    await admin.close()
  }
}
