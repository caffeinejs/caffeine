import { describe, expect, it } from 'vitest'

import type { KafkaMessage } from '../config.js'
import { Lanes } from './lanes.js'

// A record of topic `t`, stamped with the group generation it was fetched in, as the library stamps it.
function record(partition: number, offset: number, generation = 0): KafkaMessage {
  return {
    key: '',
    value: undefined,
    topic: 't',
    partition,
    offset: BigInt(offset),
    timestamp: 0n,
    headers: new Map(),
    headerEntries: [],
    leaderEpoch: 0,
    metadata: { consumer: { generationId: generation } },
    commit: () => {},
    toJSON: () => ({}) as never,
  }
}

// Pushes records of partition 0 at offsets 0, 1, 2, … with the given keys (`undefined` = no key).
function partition0(lanes: Lanes, ...keys: Array<string | undefined>): KafkaMessage[] {
  const records = keys.map((_, offset) => record(0, offset))
  records.forEach((message, offset) => lanes.push(message, keys[offset]))
  return records
}

describe('Lanes', () => {
  it('starts one record per partition, partitions in parallel, at concurrency 1', () => {
    const lanes = new Lanes(1)
    const [p0o0, p0o1, p1o0] = [record(0, 0), record(0, 1), record(1, 0)]
    lanes.push(p0o0, 'k1')
    lanes.push(p0o1, 'k2')
    lanes.push(p1o0, 'k1')

    expect(lanes.take()).toEqual([p0o0, p1o0])
    expect(lanes.take()).toEqual([])
    expect(lanes.settle(p0o0, true)).toBe(p0o0)
    expect(lanes.take()).toEqual([p0o1])
  })

  it('runs other keys alongside one key, in order, at concurrency 3', () => {
    const lanes = new Lanes(3)
    const [o0, o1, o2, o3] = partition0(lanes, 'k1', 'k2', 'k1', 'k3')

    expect(lanes.take()).toEqual([o0, o1, o3])
    expect(lanes.settle(o1, true)).toBeUndefined()
    expect(lanes.take()).toEqual([])
    expect(lanes.settle(o0, true)).toBe(o1)
    expect(lanes.take()).toEqual([o2])
  })

  it('starts at most concurrency records of a partition at once', () => {
    const lanes = new Lanes(3)
    const [o0, o1, o2, o3] = partition0(lanes, 'a', 'b', 'c', 'd')

    expect(lanes.take()).toEqual([o0, o1, o2])
    expect(lanes.take()).toEqual([])
    expect(lanes.settle(o1, true)).toBeUndefined()
    expect(lanes.take()).toEqual([o3])
  })

  it('returns a released record again, in its place', () => {
    const lanes = new Lanes(2)
    const [o0, o1] = partition0(lanes, 'a', 'b', 'c')
    expect(lanes.take()).toEqual([o0, o1])

    lanes.release([o1])

    expect(lanes.holds(o1)).toBe(false)
    expect(lanes.waiting).toBe(2)
    expect(lanes.take()).toEqual([o1])
  })

  it('does not return a released record whose partition a join revoked meanwhile', () => {
    const lanes = new Lanes(1)
    const [o0] = partition0(lanes, 'a')
    expect(lanes.take()).toEqual([o0])
    lanes.rejoin(2, new Set(['t:1']))

    lanes.release([o0])

    expect(lanes.waiting).toBe(0)
    expect(lanes.take()).toEqual([])
  })

  it('does not hold back a later record of a key behind a settled one', () => {
    const lanes = new Lanes(3)
    const [o0, o1, o2] = partition0(lanes, 'k1', 'k2', 'k2')

    expect(lanes.take()).toEqual([o0, o1])
    expect(lanes.settle(o1, true)).toBeUndefined()
    expect(lanes.take()).toEqual([o2])
  })

  it('holds a key-less record behind every earlier record, and later records behind it, at concurrency 3', () => {
    const lanes = new Lanes(3)
    const [o0, o1, o2] = partition0(lanes, 'k1', undefined, 'k2')

    expect(lanes.take()).toEqual([o0])
    lanes.settle(o0, true)
    expect(lanes.take()).toEqual([o1])
    lanes.settle(o1, true)
    expect(lanes.take()).toEqual([o2])
  })

  it('names a commit only once every earlier record of the partition settled', () => {
    const lanes = new Lanes(3)
    const [o0, o1, o2] = partition0(lanes, 'a', 'b', 'c')

    expect(lanes.take()).toEqual([o0, o1, o2])
    expect(lanes.settle(o2, true)).toBeUndefined()
    expect(lanes.settle(o1, true)).toBeUndefined()
    expect(lanes.settle(o0, true)).toBe(o2)
  })

  it('names the latest settled record that asked for a commit', () => {
    const later = new Lanes(2)
    const [a0, a1] = partition0(later, 'a', 'b')
    later.take()
    expect(later.settle(a1, true)).toBeUndefined()
    expect(later.settle(a0, false)).toBe(a1)

    const earlier = new Lanes(2)
    const [b0, b1] = partition0(earlier, 'a', 'b')
    earlier.take()
    expect(earlier.settle(b1, false)).toBeUndefined()
    expect(earlier.settle(b0, true)).toBe(b0)
  })

  it('never names a commit past a record that has not started', () => {
    const lanes = new Lanes(2)
    const [o0, , o2] = partition0(lanes, 'k1', 'k1', 'k2')

    expect(lanes.take()).toEqual([o0, o2])
    expect(lanes.settle(o2, true)).toBeUndefined()
    expect(lanes.settle(o0, true)).toBe(o0)
  })

  it('counts the records waiting for a start or for an earlier record to settle', () => {
    const serial = new Lanes(1)
    partition0(serial, 'k1', 'k1', 'k1')
    serial.push(record(1, 0), 'k1')
    expect(serial.waiting).toBe(4)
    serial.take()
    expect(serial.waiting).toBe(2)

    const parallel = new Lanes(3)
    const [, , o2] = partition0(parallel, 'a', 'b', 'c')
    parallel.take()
    parallel.settle(o2, true)
    expect(parallel.waiting).toBe(1)
  })

  it('answers a late ack by marking, committing or ignoring the record', () => {
    const marked = new Lanes(2)
    const [a0, a1] = partition0(marked, 'a', 'b')
    marked.take()
    marked.settle(a1, false)
    expect(marked.request(a1)).toBe('marked')
    expect(marked.settle(a0, false)).toBe(a1)
    expect(marked.request(a0)).toBe('covered')

    const passed = new Lanes(1)
    const [b0] = partition0(passed, 'a')
    passed.take()
    expect(passed.settle(b0, false)).toBeUndefined()
    expect(passed.request(b0)).toBe('commit')
    expect(passed.request(b0)).toBe('covered')
  })

  it('never names a commit at or below one it named', () => {
    const lanes = new Lanes(2)
    const [o0, o1] = partition0(lanes, 'a', 'b')
    lanes.take()
    lanes.settle(o1, true)
    expect(lanes.settle(o0, true)).toBe(o1)

    lanes.push(record(0, 1), 'b')
    expect(lanes.waiting).toBe(0)
    expect(lanes.take()).toEqual([])
  })

  it('drops a replayed offset it has already read', () => {
    const lanes = new Lanes(1)
    lanes.push(record(0, 0), 'k')
    lanes.push(record(0, 1), 'k')
    lanes.push(record(0, 1), 'k')
    lanes.push(record(0, 2), 'k')

    expect(lanes.waiting).toBe(3)
  })

  it('stops committing for a partition a join revokes, and drops its records', () => {
    const lanes = new Lanes(1)
    const p0o0 = record(0, 0)
    lanes.push(p0o0, 'k')
    lanes.take()
    lanes.push(record(0, 1), 'k')
    const p1o0 = record(1, 0)
    lanes.push(p1o0, 'k')

    lanes.rejoin(2, new Set(['t:1']))

    expect(lanes.settle(p0o0, true)).toBeUndefined()
    expect(lanes.take()).toEqual([p1o0])
    expect(lanes.waiting).toBe(0)
    expect(lanes.request(p0o0)).toBe('stale')
    lanes.push(record(0, 2), 'k')
    expect(lanes.waiting).toBe(0)
  })

  it('starts a reacquired partition fresh and drops records fetched before it came back', () => {
    const lanes = new Lanes(1)
    lanes.push(record(0, 0), 'k')
    lanes.take()
    lanes.rejoin(2, new Set(['t:1']))
    lanes.rejoin(3, new Set(['t:0', 't:1']))

    lanes.push(record(0, 0, 2), 'k')
    expect(lanes.waiting).toBe(0)

    const back = record(0, 1, 3)
    lanes.push(back, 'k')
    expect(lanes.take()).toEqual([back])
  })

  it('keeps a partition it still owns across a join', () => {
    const lanes = new Lanes(1)
    const [o0, o1] = [record(0, 0), record(0, 1)]
    lanes.push(o0, 'k')
    lanes.take()
    lanes.push(o1, 'k')

    lanes.rejoin(2, new Set(['t:0']))

    expect(lanes.settle(o0, true)).toBe(o0)
    expect(lanes.take()).toEqual([o1])
    const buffered = record(0, 2, 0)
    lanes.push(buffered, 'k')
    lanes.settle(o1, true)
    expect(lanes.take()).toEqual([buffered])
  })

  it('starts a partition fresh when a join gives the consumer a new member id, though the partition is still assigned', () => {
    const lanes = new Lanes(1)
    lanes.rejoin(1, new Set(['t:0']), 'm1')
    const [o0, o1] = [record(0, 0, 1), record(0, 1, 1)]
    lanes.push(o0, 'k')
    lanes.take()
    lanes.push(o1, 'k')
    const signal = lanes.signalOf(o0)

    const renewed = lanes.rejoin(3, new Set(['t:0']), 'm2')

    expect(signal.aborted).toBe(true)
    expect(lanes.settle(o0, true)).toBeUndefined()
    expect(lanes.take()).toEqual([])
    expect(lanes.waiting).toBe(0)
    expect(lanes.owns(o0)).toBe(false)
    lanes.push(record(0, 1, 1), 'k')
    expect(lanes.waiting).toBe(0)
    const fresh = record(0, 0, 3)
    lanes.push(fresh, 'k')
    expect(lanes.take()).toEqual([fresh])
    expect(renewed).toBe(true)
  })

  it('keeps a partition across a join that names the same member id', () => {
    const lanes = new Lanes(1)
    lanes.rejoin(1, new Set(['t:0']), 'm1')
    const [o0, o1] = [record(0, 0, 1), record(0, 1, 1)]
    lanes.push(o0, 'k')
    lanes.take()
    lanes.push(o1, 'k')

    expect(lanes.rejoin(2, new Set(['t:0']), 'm1')).toBe(false)
    expect(lanes.settle(o0, true)).toBe(o0)
    expect(lanes.take()).toEqual([o1])
  })

  it('keeps a partition across a join that names no member id, after one that did', () => {
    const lanes = new Lanes(1)
    lanes.rejoin(1, new Set(['t:0']), 'm1')
    const [o0, o1] = [record(0, 0, 1), record(0, 1, 1)]
    lanes.push(o0, 'k')
    lanes.take()
    lanes.push(o1, 'k')

    expect(lanes.rejoin(2, new Set(['t:0']))).toBe(false)
    expect(lanes.settle(o0, true)).toBe(o0)
    expect(lanes.take()).toEqual([o1])
  })

  it('ignores a record it does not hold', () => {
    const lanes = new Lanes(1)
    lanes.push(record(0, 0), 'k')

    expect(lanes.settle(record(0, 9), true)).toBeUndefined()
    expect(lanes.request(record(0, 9))).toBe('stale')
  })

  it('holds a running record of an owned partition, and not one a join detached', () => {
    const lanes = new Lanes(1)
    const [o0] = [record(0, 0)]
    const p1 = record(1, 0)
    lanes.push(o0, 'k')
    lanes.push(p1, 'k')
    lanes.take()

    expect(lanes.holds(o0)).toBe(true)
    lanes.rejoin(2, new Set(['t:1']))
    expect(lanes.holds(o0)).toBe(false)
    expect(lanes.holds(p1)).toBe(true)
    lanes.rejoin(3, new Set(['t:0', 't:1']))
    expect(lanes.holds(o0)).toBe(false)
  })

  it('owns a partition until a join revokes it', () => {
    const lanes = new Lanes(1)

    expect(lanes.owns(record(0, 0))).toBe(true)
    lanes.rejoin(2, new Set(['t:1']))
    expect(lanes.owns(record(0, 0))).toBe(false)
    expect(lanes.owns(record(1, 0, 2))).toBe(true)
  })

  it('does not own a record fetched before its partition was revoked and acquired again', () => {
    const lanes = new Lanes(1)
    lanes.rejoin(1, new Set(['t:0']))
    const before = record(0, 0, 1)

    expect(lanes.owns(before)).toBe(true)
    lanes.rejoin(2, new Set(['t:1']))
    lanes.rejoin(3, new Set(['t:0']))
    expect(lanes.owns(before)).toBe(false)
    expect(lanes.owns(record(0, 1, 3))).toBe(true)
  })

  it('aborts the signal of a partition a join revokes, and not of one it keeps', () => {
    const lanes = new Lanes(1)
    const [p0, p1] = [record(0, 0), record(1, 0)]
    lanes.push(p0, 'k')
    lanes.push(p1, 'k')
    lanes.take()
    const [s0, s1] = [lanes.signalOf(p0), lanes.signalOf(p1)]

    lanes.rejoin(2, new Set(['t:1']))

    expect(s0.aborted).toBe(true)
    expect(s1.aborted).toBe(false)
  })

  it('aborts every partition signal with the signal it was made with', () => {
    const parent = new AbortController()
    const lanes = new Lanes(1, parent.signal)
    const [o0] = partition0(lanes, 'k')
    lanes.take()
    const signal = lanes.signalOf(o0)
    expect(signal.aborted).toBe(false)

    parent.abort()

    expect(signal.aborted).toBe(true)
  })

  it('keeps the signal of a record a join detached aborted once its partition comes back', () => {
    const lanes = new Lanes(1)
    const [o0] = partition0(lanes, 'k')
    lanes.take()

    lanes.rejoin(2, new Set(['t:1']))
    lanes.rejoin(3, new Set(['t:0']))
    const o1 = record(0, 1, 3)
    lanes.push(o1, 'k')

    expect(lanes.signalOf(o0).aborted).toBe(true)
    expect(lanes.signalOf(o1).aborted).toBe(false)
  })

  it('answers a late ack for a record still running, or one a join detached, as stale', () => {
    const lanes = new Lanes(1)
    const [o0] = partition0(lanes, 'k')
    const p1 = record(1, 0)
    lanes.push(p1, 'k')
    lanes.take()

    expect(lanes.request(o0)).toBe('stale')
    lanes.rejoin(2, new Set(['t:0']))
    lanes.rejoin(3, new Set(['t:0', 't:1']))
    lanes.push(record(1, 1, 3), 'k')
    expect(lanes.request(p1)).toBe('stale')
  })

  it('aborts the signal of a revoked partition only once the partition is no longer owned', () => {
    const lanes = new Lanes(1)
    const [o0] = partition0(lanes, 'k')
    lanes.take()
    let ownedOnAbort: boolean | undefined
    lanes.signalOf(o0).addEventListener('abort', () => {
      ownedOnAbort = lanes.owns(o0)
    })

    lanes.rejoin(2, new Set(['t:1']))

    expect(ownedOnAbort).toBe(false)
  })
})

describe('Lanes batches', () => {
  const batchSize = 3

  // Pushes `count` records of partition `partition`, at offsets 0 to `count` - 1.
  function pushBatchRecords(lanes: Lanes, count: number, partition = 0): KafkaMessage[] {
    const records = Array.from({ length: count }, (_, offset) => record(partition, offset))
    for (const message of records) {
      lanes.push(message, undefined)
    }
    return records
  }

  it('hands over at most the batch size, in offset order', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const records = pushBatchRecords(lanes, 7)

    expect(lanes.batchReady).toBe(true)
    expect(lanes.takeBatches()).toEqual([records.slice(0, 3)])
  })

  it('starts nothing more while one record of the batch runs', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const records = pushBatchRecords(lanes, 7)
    lanes.takeBatches()

    expect(lanes.batchReady).toBe(false)
    expect(lanes.takeBatches()).toEqual([])
    lanes.settle(records[0], true)
    lanes.settle(records[1], true)
    expect(lanes.batchReady).toBe(false)
    expect(lanes.takeBatches()).toEqual([])
  })

  it('starts the next batch only once the last record of the batch settled', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const records = pushBatchRecords(lanes, 7)
    lanes.takeBatches()
    records.slice(0, 3).forEach(message => lanes.settle(message, true))

    expect(lanes.batchReady).toBe(true)
    expect(lanes.takeBatches()).toEqual([records.slice(3, 6)])
    records.slice(3, 6).forEach(message => lanes.settle(message, true))
    expect(lanes.takeBatches()).toEqual([records.slice(6)])
  })

  it('returns a released batch again, whole', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const records = pushBatchRecords(lanes, 3)
    lanes.takeBatches()

    lanes.release(records)

    expect(lanes.waiting).toBe(3)
    expect(lanes.batchReady).toBe(true)
    expect(lanes.takeBatches()).toEqual([records])
  })

  it('names the commit of the last record once the whole batch settled', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const records = pushBatchRecords(lanes, 3)
    lanes.takeBatches()

    expect(lanes.settle(records[0], true)).toBe(records[0])
    expect(lanes.settle(records[1], true)).toBe(records[1])
    expect(lanes.settle(records[2], true)).toBe(records[2])
  })

  it('hands over the batches of partitions in parallel', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const first = pushBatchRecords(lanes, 4, 0)
    const second = pushBatchRecords(lanes, 2, 1)

    expect(lanes.takeBatches()).toEqual([first.slice(0, 3), second])
  })

  it('never returns a record from take when it reads in batches', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    pushBatchRecords(lanes, 2, 0)
    pushBatchRecords(lanes, 1, 1)

    expect(lanes.take()).toEqual([])
    expect(lanes.takeBatches()).toHaveLength(2)
  })

  it('is never ready without a batch size', () => {
    const lanes = new Lanes(1)
    pushBatchRecords(lanes, 2)

    expect(lanes.batchReady).toBe(false)
    expect(lanes.takeBatches()).toEqual([])
  })

  it('settles the batch of a revoked partition without naming a commit', () => {
    const lanes = new Lanes(1, undefined, batchSize)
    const records = pushBatchRecords(lanes, 3)
    lanes.takeBatches()

    lanes.rejoin(2, new Set(['t:1']))

    expect(records.map(message => lanes.settle(message, true))).toEqual([undefined, undefined, undefined])
    expect(lanes.batchReady).toBe(false)
  })
})
