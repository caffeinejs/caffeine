import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  Admin,
  Consumer,
  type Message,
  MessagesStreamModes,
  parseBroker,
  Producer,
  stringDeserializer,
} from '@platformatic/kafka'
import type { TestContext } from 'vitest'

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

/**
 * The next offset `groupId` committed on partition 0 of `topic`, or `-1n` when it committed none. Reads the group's
 * commits without joining it, so it never takes a partition from a consumer of that group.
 */
export async function committedOffset(groupId: string, topic: string): Promise<bigint> {
  const consumer = new Consumer({ groupId, clientId: 'caffeine-e2e-offsets', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    const offsets = await consumer.listCommittedOffsets({ topics: [{ topic, partitions: [0] }] })
    return offsets.get(topic)?.[0] ?? -1n
  } finally {
    await consumer.close()
  }
}

/** Writes each of `values` to `topic` as it is, with no serializer, so a test can put bytes no deserializer accepts. */
export async function produceRaw(topic: string, values: Buffer[]): Promise<void> {
  const producer = new Producer({ clientId: 'caffeine-e2e-raw', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    await producer.send({ messages: values.map(value => ({ topic, value })) })
  } finally {
    await producer.close()
  }
}

/**
 * Reads the first `count` records of `topic` from the start, as raw bytes with string headers, in a consumer group of
 * its own that commits nothing. The consumer closes when the test finishes.
 */
export async function readRecords(
  topic: string,
  count: number,
  { onTestFinished, signal }: TestContext,
): Promise<Message<Buffer, Buffer, string, string>[]> {
  // A call that outlives the test's timeout must not open a consumer the next test would inherit.
  signal.throwIfAborted()

  const consumer = new Consumer<Buffer, Buffer, string, string>({
    groupId: `caffeine-e2e-read-${randomUUID()}`,
    clientId: 'caffeine-e2e-read',
    bootstrapBrokers: [KAFKA_BROKER],
    deserializers: { headerKey: stringDeserializer, headerValue: stringDeserializer },
  })

  // Runs on a timeout too, which never unwinds a read still waiting for its records.
  onTestFinished(() => consumer.close(true))

  const records: Message<Buffer, Buffer, string, string>[] = []
  const stream = await consumer.consume({ topics: [topic], mode: MessagesStreamModes.EARLIEST, autocommit: false })
  for await (const message of stream) {
    records.push(message)
    if (records.length === count) {
      break
    }
  }
  return records
}

/** The partitions each member of `groupId` owns, by member id. Reads the group without joining it. */
export async function groupAssignment(groupId: string): Promise<Map<string, number[]>> {
  const admin = new Admin({ clientId: 'caffeine-e2e-group', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    const group = (await admin.describeGroups({ groups: [groupId] })).get(groupId)
    const owned = new Map<string, number[]>()
    for (const [id, member] of group?.members ?? []) {
      owned.set(
        id,
        [...(member.assignments?.values() ?? [])].flatMap(assignment => assignment.partitions),
      )
    }
    return owned
  } finally {
    await admin.close()
  }
}

const execFileAsync = promisify(execFile)
const COMPOSE_FILE = fileURLToPath(new URL('../../../services/kafka/docker-compose.yml', import.meta.url))

/** Starts the compose broker when it is down and waits until it is healthy. Ends the command when `signal` aborts. */
export async function upBroker(signal: AbortSignal): Promise<void> {
  await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'up', '-d', '--wait'], { signal })
}

/** Restarts the compose broker and waits until it is healthy again. Ends the command when `signal` aborts. */
export async function restartBroker(signal: AbortSignal): Promise<void> {
  await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'restart', 'kafka'], { signal })
  await upBroker(signal)
}
