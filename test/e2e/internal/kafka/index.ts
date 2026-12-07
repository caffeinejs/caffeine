import { connect } from 'node:net'

import { Admin, parseBroker } from '@platformatic/kafka'

export const KAFKA_BROKER = process.env.KAFKA_BROKER ?? 'localhost:9092'

/** True when a TCP connection to the broker opens within 2 s. */
export function reachable(broker: string): Promise<boolean> {
  const { host, port } = parseBroker(broker, 9092)

  return new Promise(resolve => {
    const socket = connect({ host, port, timeout: 2000 })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }

    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** Creates the topics with `partitions` partitions and replication 1; rejects when the broker refuses. */
export async function createTopics(topics: readonly string[], partitions: number): Promise<void> {
  const admin = new Admin({ clientId: 'caffeine-e2e-admin', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    await admin.createTopics({ topics: [...topics], partitions, replicas: 1 })
  } finally {
    await admin.close()
  }
}

/** Deletes every topic whose name contains `run`, the ones a spec and the application created for it. */
export async function deleteTopics(run: string): Promise<void> {
  const admin = new Admin({ clientId: 'caffeine-e2e-admin', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    const topics = (await admin.listTopics()).filter(topic => topic.includes(run))
    if (topics.length > 0) {
      await admin.deleteTopics({ topics })
    }
  } finally {
    await admin.close()
  }
}
