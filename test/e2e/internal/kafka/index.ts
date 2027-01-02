import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { connect, createServer, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import type { KafkaCompression } from '@caffeinejs/kafka'
import { type Duration, Minute, Second } from '@caffeinejs/std/duration'
import {
  Admin,
  Consumer,
  ListOffsetTimestamps,
  type Message,
  MessagesStreamModes,
  parseBroker,
  Producer,
  type RecordsBatch,
  stringDeserializer,
} from '@platformatic/kafka'
import type { TestContext } from 'vitest'

import { PORTS } from '../settings.js'

export const KAFKA_BROKER = process.env.KAFKA_BROKER ?? `localhost:${PORTS.kafka}`

/** The compose broker's SASL-over-TLS listener (test/services/kafka). */
export const KAFKA_SECURE_BROKER = `localhost:${PORTS.kafkaSecure}`

/** The compose broker's mutual-TLS listener (test/services/kafka). */
export const KAFKA_MTLS_BROKER = `localhost:${PORTS.kafkaMTLS}`

/**
 * The compose broker's lossy listener, reached through {@link startLossyProxy}: the broker advertises this address
 * for its `PROXIED` listener, so every connection a client opens goes through the proxy.
 */
export const KAFKA_PROXIED_BROKER = `localhost:${PORTS.kafkaProxy}`

/** Test-only credentials the compose broker holds (test/services/kafka). */
export const SASL_USERS = {
  plain: { username: 'caffeineplain', password: 'caffeineplain-test-only' },
  scram: { username: 'caffeinescram', password: 'caffeinescram-test-only' },
  restricted: { username: 'caffeinerestricted', password: 'caffeinerestricted-test-only' },
} as const

/** An unsigned token (`alg: none`) for the user `caffeineoauth`, issued a minute ago, expiring after `expiresIn`. */
export function oauthToken(expiresIn: Duration): string {
  const encode = (part: object): string => Buffer.from(JSON.stringify(part)).toString('base64url')
  const now = Date.now()
  const claims = {
    sub: 'caffeineoauth',
    iat: Math.floor((now - Minute) / Second),
    exp: Math.floor((now + expiresIn) / Second),
  }
  return `${encode({ alg: 'none' })}.${encode(claims)}.`
}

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
 * The sum of the next offsets `groupID` committed on `partitions` of `topic` (partition 0 by default), or `-1n` when it
 * committed none of them. Reads the group's commits without joining it, so it never takes a partition from a consumer
 * of that group.
 */
export async function committedOffset(groupID: string, topic: string, partitions: number[] = [0]): Promise<bigint> {
  const consumer = new Consumer({
    groupId: groupID,
    clientId: 'caffeine-e2e-offsets',
    bootstrapBrokers: [KAFKA_BROKER],
  })

  try {
    const committed = (await consumer.listCommittedOffsets({ topics: [{ topic, partitions }] })).get(topic) ?? []
    const offsets = partitions.map(partition => committed[partition] ?? -1n).filter(offset => offset >= 0n)
    return offsets.length === 0 ? -1n : offsets.reduce((sum, offset) => sum + offset, 0n)
  } finally {
    await consumer.close()
  }
}

/** Writes each of `values` to `topic` as it is, with no serializer, so a test can put bytes no deserializer accepts. */
export async function produceRaw(
  topic: string,
  values: Buffer[],
  headers: Record<string, string | Buffer> = {},
): Promise<void> {
  const producer = new Producer({ clientId: 'caffeine-e2e-raw', bootstrapBrokers: [KAFKA_BROKER] })
  const written = new Map(Object.entries(headers).map(([name, value]) => [Buffer.from(name), Buffer.from(value)]))

  try {
    await producer.send({ messages: values.map(value => ({ topic, value, headers: written })) })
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

/**
 * The sum of the end offsets of `partitions` of `topic` (partition 0 by default): how many records they hold, for a
 * topic nothing deletes from. `-1n` when the broker does not list every one of them.
 */
export async function latestOffset(topic: string, partitions: number[] = [0]): Promise<bigint> {
  const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    const [listed] = await admin.listOffsets({
      topics: [
        {
          name: topic,
          partitions: partitions.map(partitionIndex => ({ partitionIndex, timestamp: ListOffsetTimestamps.LATEST })),
        },
      ],
    })
    const found = listed?.partitions ?? []
    return found.length === partitions.length ? found.reduce((sum, { offset }) => sum + offset, 0n) : -1n
  } finally {
    await admin.close()
  }
}

/** The codec id a record batch carries in the low three bits of its attributes. */
export const CODEC_BITS: Record<KafkaCompression, number> = { none: 0, gzip: 1, snappy: 2, lz4: 3, zstd: 4 }

/**
 * The record batches of partition 0 of `topic` as the broker stores them, with their producer id and attributes (the
 * codec in the low three bits). Reads the first fetch response only, over the plaintext listener and without joining a
 * group: the specs' topics stay far below its 1 MiB.
 */
export async function recordBatches(topic: string): Promise<RecordsBatch[]> {
  const consumer = new Consumer({
    groupId: `caffeine-e2e-batches-${randomUUID()}`,
    clientId: 'caffeine-e2e-batches',
    bootstrapBrokers: [KAFKA_BROKER],
  })

  try {
    const metadata = await consumer.metadata({ topics: [topic] })
    const info = metadata.topics.get(topic)
    const partition = info?.partitions[0]
    if (info === undefined || partition === undefined) {
      return []
    }
    const response = await consumer.fetch({
      node: partition.leader,
      maxWaitTime: 1000,
      topics: [
        {
          topicId: info.id,
          partitions: [
            {
              partition: 0,
              currentLeaderEpoch: partition.leaderEpoch,
              fetchOffset: 0n,
              lastFetchedEpoch: -1,
              partitionMaxBytes: 1_048_576,
            },
          ],
        },
      ],
    })
    return response.responses[0]?.partitions[0]?.records ?? []
  } finally {
    await consumer.close()
  }
}

/** The partitions each member of `groupID` owns, by member id. Reads the group without joining it. */
export async function groupAssignment(groupID: string): Promise<Map<string, number[]>> {
  const admin = new Admin({ clientId: 'caffeine-e2e-group', bootstrapBrokers: [KAFKA_BROKER] })

  try {
    const group = (await admin.describeGroups({ groups: [groupID] })).get(groupID)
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

/** Stops the compose broker; {@link upBroker} starts it again. Ends the command when `signal` aborts. */
export async function stopBroker(signal: AbortSignal): Promise<void> {
  await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'stop', 'kafka'], { signal })
}

/** Restarts the compose broker and waits until it is healthy again. Ends the command when `signal` aborts. */
export async function restartBroker(signal: AbortSignal): Promise<void> {
  await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'restart', 'kafka'], { signal })
  await upBroker(signal)
}

// Where the proxy forwards to: the compose broker's `PROXIED` listener, which advertises the proxy's address.
const PROXIED_UPSTREAM = { host: '127.0.0.1', port: PORTS.kafkaProxied }
const PRODUCE_API = 0
// A request header holds an api key, a version and a correlation id (8 bytes); a response header the correlation id.
const REQUEST_HEADER = 8
const RESPONSE_HEADER = 4
// The specs' records stay far below it: a larger frame is a broken stream, not a record.
const MAX_FRAME = 16 * 1024 * 1024

/** A proxy that loses the broker's answer to one Produce request. */
export interface LossyProxy {
  /** Resolves once the proxy dropped the answer and cut the connection. */
  readonly dropped: Promise<void>
  /** How many Produce requests the proxy forwarded to the broker. */
  produces(): number
}

// Hands each whole Kafka frame (a 32-bit size, then the payload) to `onFrame`, size included. A size outside
// `header`..MAX_FRAME calls `onInvalid` and stops reading.
function onFrames(socket: Socket, header: number, onFrame: (frame: Buffer) => void, onInvalid: () => void): void {
  let pending = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 4) {
      const size = pending.readInt32BE(0)
      if (size < header || size > MAX_FRAME) {
        onInvalid()
        return
      }
      if (pending.length < 4 + size) {
        return
      }
      onFrame(pending.subarray(0, 4 + size))
      pending = pending.subarray(4 + size)
    }
  })
}

/**
 * Starts a proxy on the address the compose broker advertises for its `PROXIED` listener. It forwards every frame,
 * except the broker's answer to the first Produce request: there it closes both sockets, after the broker wrote the
 * records, so the client sees a failed request and retries it. Listens on a fixed port, since that is the address the
 * broker advertises; closed when the test finishes.
 */
export async function startLossyProxy({ onTestFinished }: TestContext): Promise<LossyProxy> {
  const sockets = new Set<Socket>()
  const dropped = Promise.withResolvers<void>()
  let armed = true
  let produces = 0

  const server = createServer(client => {
    const broker = connect(PROXIED_UPSTREAM)
    sockets.add(client)
    sockets.add(broker)
    const cut = (): void => {
      client.destroy()
      broker.destroy()
    }
    for (const socket of [client, broker]) {
      socket.on('close', cut)
      socket.on('error', cut)
    }

    // A request header starts with its api key (16 bits), version (16 bits) and correlation id (32 bits).
    const requests = new Set<number>()
    onFrames(
      client,
      REQUEST_HEADER,
      frame => {
        if (frame.readInt16BE(4) === PRODUCE_API) {
          requests.add(frame.readInt32BE(8))
          produces++
        }
        broker.write(frame)
      },
      cut,
    )
    // A response header starts with the correlation id of its request.
    onFrames(
      broker,
      RESPONSE_HEADER,
      frame => {
        if (armed && requests.has(frame.readInt32BE(4))) {
          armed = false
          cut()
          dropped.resolve()
          return
        }
        client.write(frame)
      },
      cut,
    )
  })

  onTestFinished(async () => {
    for (const socket of sockets) {
      socket.destroy()
    }
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(PORTS.kafkaProxy, '127.0.0.1', () => resolve())
  })
  return { dropped: dropped.promise, produces: () => produces }
}
