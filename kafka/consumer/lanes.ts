import type { KafkaMessage } from '../config.js'

/**
 * What a late ack (one after its record settled) does: `marked` the record still waits behind an earlier one and is
 * committed with the watermark; `commit` it is to be committed now; `covered` a commit at or above it was already
 * named; `stale` the record is not this consumer's to commit any more.
 */
export type LateAck = 'marked' | 'commit' | 'covered' | 'stale'

interface Entry {
  readonly message: KafkaMessage
  readonly key: string | undefined
  state: 'queued' | 'running' | 'done'
  commit: boolean
}

interface Lane {
  // Records read and not yet passed by the watermark, in offset order.
  readonly entries: Entry[]
  // The highest offset read: a record at or below it is a replay of one already held or handled.
  highest: bigint
  // The highest offset named for commit: no commit at or below it is named again.
  committed: bigint
  // Records the watermark passed, for late acks. Weak, so a record is kept only while something still holds it.
  readonly passed: WeakSet<KafkaMessage>
  // Aborted when a join revokes the partition.
  readonly abort: AbortController
  readonly signal: AbortSignal
}

/** The group generation the library stamps on a record (`metadata.consumer.generationId`); 0 when absent. */
function generationOf(message: KafkaMessage): number {
  const consumer = (message.metadata as { consumer?: { generationId?: unknown } } | undefined)?.consumer
  return typeof consumer?.generationId === 'number' ? consumer.generationId : 0
}

const laneKey = (message: KafkaMessage): string => `${message.topic}:${message.partition}`

/**
 * Schedules a consumer's records: partitions in parallel, up to `concurrency` records of one partition at once,
 * records of one key (or, without a key, of the whole partition) in order. Names the record to commit once every
 * earlier record of its partition settled, and never one at or below a commit it already named.
 *
 * After a group join it keeps the partitions still assigned, stops committing for the revoked ones, and drops records
 * fetched for a partition before this consumer last acquired it. A join under a new member id starts every partition
 * afresh.
 */
export class Lanes {
  readonly #concurrency: number
  readonly #parent?: AbortSignal
  // The most records of a partition handed over at once; undefined when records are handed over one at a time.
  readonly #batchSize?: number
  readonly #lanes = new Map<string, Lane>()
  // Running records whose partition was revoked: they settle without naming a commit.
  readonly #detached = new Set<KafkaMessage>()
  // The generation each assigned partition was acquired in; records fetched before it are dropped.
  readonly #since = new Map<string, number>()
  #assigned?: ReadonlySet<string>
  // The member id of the last join that named one.
  #member?: string

  /**
   * `signal`, when given, aborts every partition's signal with it. `batchSize`, when given, is the batch size of every
   * partition: they are taken with {@link takeBatches}, never {@link take}.
   */
  constructor(concurrency: number, signal?: AbortSignal, batchSize?: number) {
    this.#concurrency = concurrency
    this.#parent = signal
    this.#batchSize = batchSize
  }

  /** Records read and not started, plus records settled while an earlier one of their partition still runs. */
  get waiting(): number {
    let count = 0
    for (const lane of this.#lanes.values()) {
      for (const entry of lane.entries) {
        if (entry.state !== 'running') {
          count++
        }
      }
    }
    return count
  }

  /** Adds a record read from the stream; drops it when it is a replay, stale, or of a partition not assigned. */
  push(message: KafkaMessage, key: string | undefined): void {
    const id = laneKey(message)
    if (this.#assigned !== undefined && !this.#assigned.has(id)) {
      return
    }
    if (generationOf(message) < (this.#since.get(id) ?? 0)) {
      return
    }
    let lane = this.#lanes.get(id)
    if (lane === undefined) {
      const abort = new AbortController()
      const signal = this.#parent === undefined ? abort.signal : AbortSignal.any([this.#parent, abort.signal])
      lane = {
        entries: [],
        highest: -1n,
        committed: -1n,
        passed: new WeakSet(),
        abort,
        signal,
      }
      this.#lanes.set(id, lane)
    }
    if (message.offset <= lane.highest) {
      return
    }
    lane.highest = message.offset
    lane.entries.push({ message, key, state: 'queued', commit: false })
  }

  /** Marks and returns the records that may start now. */
  take(): KafkaMessage[] {
    if (this.#batchSize !== undefined) {
      return []
    }
    const started: KafkaMessage[] = []
    for (const lane of this.#lanes.values()) {
      let running = lane.entries.filter(entry => entry.state === 'running').length
      // Keys of records running or waiting ahead: a later record of one of them must wait its turn.
      const seen = new Set<string>()
      let ahead = false
      for (const entry of lane.entries) {
        if (running >= this.#concurrency) {
          break
        }
        if (entry.state === 'done') {
          continue
        }
        if (entry.key === undefined) {
          // A record without a key waits for every earlier one and holds back every later one.
          if (entry.state === 'queued' && !ahead) {
            entry.state = 'running'
            started.push(entry.message)
          }
          break
        }
        ahead = true
        if (entry.state === 'running' || seen.has(entry.key)) {
          seen.add(entry.key)
          continue
        }
        seen.add(entry.key)
        entry.state = 'running'
        started.push(entry.message)
        running++
      }
    }
    return started
  }

  /** Whether a partition read in batches has records waiting and none running. */
  get batchReady(): boolean {
    if (this.#batchSize === undefined) {
      return false
    }
    for (const lane of this.#lanes.values()) {
      if (lane.entries[0]?.state === 'queued') {
        return true
      }
    }
    return false
  }

  /** Marks and returns, for each such partition, its next records, up to the batch size, in offset order. */
  takeBatches(): KafkaMessage[][] {
    const size = this.#batchSize
    if (size === undefined) {
      return []
    }
    const batches: KafkaMessage[][] = []
    for (const lane of this.#lanes.values()) {
      // One batch runs at a time and settles in order, so a running or settled entry is always at the head.
      if (lane.entries[0]?.state !== 'queued') {
        continue
      }
      const batch: KafkaMessage[] = []
      for (const entry of lane.entries.slice(0, size)) {
        entry.state = 'running'
        batch.push(entry.message)
      }
      batches.push(batch)
    }
    return batches
  }

  /** Takes back records {@link take} or {@link takeBatches} returned and nobody started: they are returned again, in order. */
  release(records: readonly KafkaMessage[]): void {
    for (const message of records) {
      const entry = this.#lanes.get(laneKey(message))?.entries.find(candidate => candidate.message === message)
      if (entry?.state === 'running') {
        entry.state = 'queued'
      }
    }
  }

  /** Marks a running record settled; returns the record to commit when the watermark passed one that asked for a commit. */
  settle(message: KafkaMessage, commit: boolean): KafkaMessage | undefined {
    if (this.#detached.delete(message)) {
      return undefined
    }
    const lane = this.#lanes.get(laneKey(message))
    const entry = lane?.entries.find(candidate => candidate.message === message)
    if (lane === undefined || entry?.state !== 'running') {
      return undefined
    }
    entry.state = 'done'
    entry.commit = commit
    return this.#advance(lane)
  }

  /** Whether `message` is a running record of a partition this consumer still owns. */
  holds(message: KafkaMessage): boolean {
    if (this.#detached.has(message)) {
      return false
    }
    const entry = this.#lanes.get(laneKey(message))?.entries.find(candidate => candidate.message === message)
    return entry?.state === 'running'
  }

  /**
   * The signal of the record's partition: aborted when a join revokes it, or with the signal the lanes were made with.
   * Already aborted for a record a join detached.
   */
  signalOf(message: KafkaMessage): AbortSignal {
    const lane = this.#detached.has(message) ? undefined : this.#lanes.get(laneKey(message))
    return lane?.signal ?? AbortSignal.abort()
  }

  /**
   * Whether this consumer owns the partition of `message`, and has since the record was fetched: every partition until
   * a join assigns some.
   */
  owns(message: KafkaMessage): boolean {
    const id = laneKey(message)
    if (this.#assigned !== undefined && !this.#assigned.has(id)) {
      return false
    }
    return generationOf(message) >= (this.#since.get(id) ?? 0)
  }

  /** A late ack for a settled record. */
  request(message: KafkaMessage): LateAck {
    const lane = this.#detached.has(message) ? undefined : this.#lanes.get(laneKey(message))
    if (lane === undefined) {
      return 'stale'
    }
    const entry = lane.entries.find(candidate => candidate.message === message)
    if (entry !== undefined) {
      if (entry.state !== 'done') {
        return 'stale'
      }
      entry.commit = true
      return 'marked'
    }
    if (!lane.passed.has(message)) {
      return 'stale'
    }
    if (message.offset <= lane.committed) {
      return 'covered'
    }
    lane.committed = message.offset
    return 'commit'
  }

  /**
   * After a group join: records the assignment and the generation it was made in. `member` is the member id the join
   * gave this consumer. One that differs from the join before means the group dropped the consumer in between, and
   * another member may have owned any partition: every partition is then revoked and acquired again, those still
   * assigned included.
   *
   * @returns Whether the join gave the consumer a new member id.
   */
  rejoin(generation: number, assigned: ReadonlySet<string>, member?: string): boolean {
    const renewed = member !== undefined && this.#member !== undefined && member !== this.#member
    this.#member = member ?? this.#member
    const previous = renewed ? new Set<string>() : this.#assigned
    for (const id of assigned) {
      // Newly acquired: what was fetched for it before is another owner's. On the first join, a partition already
      // holding records was never lost.
      const acquired = previous === undefined ? !this.#lanes.has(id) : !previous.has(id)
      if (acquired) {
        this.#since.set(id, generation)
      }
    }
    const revoked: Lane[] = []
    for (const [id, lane] of this.#lanes) {
      if (!renewed && assigned.has(id)) {
        continue
      }
      for (const entry of lane.entries) {
        if (entry.state === 'running') {
          this.#detached.add(entry.message)
        }
      }
      revoked.push(lane)
      this.#lanes.delete(id)
    }
    for (const id of this.#since.keys()) {
      if (!assigned.has(id)) {
        this.#since.delete(id)
      }
    }
    this.#assigned = assigned
    // Aborted last: a listener of the signal already sees the partition as revoked.
    for (const lane of revoked) {
      lane.abort.abort()
    }
    return renewed
  }

  // Removes the settled records at the head of the lane and names the latest of them that asked for a commit.
  #advance(lane: Lane): KafkaMessage | undefined {
    let target: KafkaMessage | undefined
    while (lane.entries.length > 0 && lane.entries[0].state === 'done') {
      const entry = lane.entries.shift()!
      lane.passed.add(entry.message)
      if (entry.commit) {
        target = entry.message
      }
    }
    if (target === undefined || target.offset <= lane.committed) {
      return undefined
    }
    lane.committed = target.offset
    return target
  }
}
