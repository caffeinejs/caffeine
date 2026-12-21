import type { InjectionToken } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import type {
  BackendClasses,
  ConnectionOptions,
  Job,
  PostgresConnectionOptions,
  QueueBaseOptions,
  QueueEventsOptions,
  QueueOptions,
  RedisOptions,
  WorkerOptions,
} from 'bullmq'

/** The Redis connection a configuration tree can carry. Code reaches every other option with `b.connection(...)`. */
export interface BullMQConnectionConfig {
  /** `redis://` or `rediss://`. What it names beats the other keys. */
  url?: string
  host?: string
  port?: number
  username?: string
  password?: string
  db?: number
  /** `true` connects over TLS with the system's CAs. */
  tls?: boolean
}

/** What `b.config(...)` reads: the settings of one instance an application tunes from its configuration. */
export interface BullMQConfig {
  connection?: BullMQConnectionConfig
  prefix?: string
  workers?: boolean
  drainTimeout?: Duration
}

/**
 * What an instance connects with: BullMQ's own connection options, a client the application owns, or, with
 * `b.backend(withBackend(createPostgresBackend))`, a `pg` pool or its settings.
 *
 * A connection string goes inside an object, `{ url }` or `{ connectionString }`: a bare string would read as a
 * container key.
 */
export type BullMQConnection = ConnectionOptions | Exclude<PostgresConnectionOptions, string>

/** The connection flags BullMQ reads next to a connection rather than inside it. */
export type ConnectionFlags = Pick<QueueBaseOptions, 'skipVersionCheck' | 'skipWaitingForReady'>

/** The connection of one BullMQ object, in place of the one it would share, and its flags. */
export interface ConnectionSettings extends ConnectionFlags {
  /**
   * What `b.connection(...)` takes: BullMQ's connection options, a client, or the container key of one. BullMQ takes an
   * ioredis client for a worker or a `QueueEvents`, which may inherit a queue's, only with `maxRetriesPerRequest: null`.
   */
  connection?: BullMQConnection | InjectionToken<BullMQConnection>
}

/**
 * A queue's own options: BullMQ's `QueueOptions` without what the instance decides, and a connection of its own. The
 * queue's connection is also that of its worker, its `QueueEvents` and its `QueueEventsProducer` unless they name one.
 */
export type QueueSettings = Omit<QueueOptions, 'connection' | 'prefix' | 'telemetry'> &
  ConnectionSettings & {
    /**
     * Options of every `QueueEvents` of the queue: the one each `@QueueEventsHandler` class listens on, whose own options win
     * key by key, and `IQueueEvents(...)`'s.
     */
    queueEvents?: QueueEventsSettings
    /** The connection of the queue's worker. What the worker names itself wins. */
    worker?: ConnectionSettings
    /** The connection of the `QueueEventsProducer` that `IQueueEventsProducer(...)` gives. */
    queueEventsProducer?: ConnectionSettings
  }

/** A `QueueEvents`'s own options: BullMQ's `QueueEventsOptions` without what the instance decides, and a connection. */
export type QueueEventsSettings = Omit<QueueEventsOptions, 'connection' | 'prefix' | 'autorun'> & ConnectionSettings

/** A worker's own options: BullMQ's `WorkerOptions` without what the instance decides, and a connection. */
export type WorkerSettings = Omit<WorkerOptions, 'connection' | 'prefix' | 'telemetry'> & ConnectionSettings

/** A BullMQ processor: what runs one job, whatever its name. */
export type JobProcessor = (job: Job, token?: string, signal?: AbortSignal) => Promise<unknown>

/** Wraps every job of an instance: gets what runs the job, and returns what BullMQ runs instead. */
export type JobWrapper = (next: JobProcessor) => JobProcessor

/** The BullMQ classes an instance constructs: BullMQ's own, or what `withBackend(...)` returns. */
export type BullMQClasses = Pick<
  BackendClasses<any, any>,
  'Queue' | 'Worker' | 'QueueEvents' | 'QueueEventsProducer' | 'FlowProducer'
>

// BullMQ spreads options over its defaults, so a key left `undefined` would erase one.
export function definedOnly<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, entry]) => entry !== undefined)) as Partial<T>
}

// The connection and its flags alone. An object shared between settings may hold more, such as a `prefix`, which would
// take a worker out of the namespace of its queue.
export function connectionOnly(settings: ConnectionSettings | undefined): Partial<ConnectionSettings> {
  const { connection, skipVersionCheck, skipWaitingForReady } = settings ?? {}

  return definedOnly({ connection, skipVersionCheck, skipWaitingForReady })
}

// A client carries its options under `options`.
export function disablesOfflineQueue(connection: unknown): boolean {
  const { enableOfflineQueue, options } = connection as {
    enableOfflineQueue?: boolean
    options?: { enableOfflineQueue?: boolean }
  }
  return enableOfflineQueue === false || options?.enableOfflineQueue === false
}

// A block with neither a `url` nor a `host` names no server: a lone `password` must not reach BullMQ's `127.0.0.1`.
export function connectionFromConfig(config: BullMQConnectionConfig | undefined): RedisOptions | undefined {
  if (!config?.url && !config?.host) {
    return undefined
  }

  const { tls, ...rest } = config

  return { ...definedOnly(rest), ...(tls === true && { tls: {} }) }
}
