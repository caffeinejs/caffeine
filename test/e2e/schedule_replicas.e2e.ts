import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { Second } from '@caffeinejs/std/duration'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import type { ReplicaCommand, ReplicaMessage } from './_testdata/schedule_replica.js'
import { reachable } from './internal/redis/index.js'
import { connectRedis, REDIS_URL, type RedisClient } from './internal/redis/stores.js'
import { required } from './internal/strict.js'
import { startProxy } from './internal/tcp_proxy.js'

/**
 * Replicas of one application in processes of their own, on the real clock, whose jobs share a lock on Redis. Each case
 * tells them what to run and waits for what they say: none waits for a time to pass.
 */

const FIXTURE = fileURLToPath(new URL('./_testdata/schedule_replica.ts', import.meta.url))
const EVERY_2_SECONDS = '*/2 * * * * *'

type Of<T extends ReplicaMessage['type']> = ReplicaMessage & { readonly type: T }

interface Replica {
  readonly child: ChildProcess
  /** Resolves to the exit code, `null` when a signal ended the process. */
  readonly exited: Promise<number | null>
  readonly messages: readonly ReplicaMessage[]
  send(command: ReplicaCommand): void
  /** How many messages have come. Given to `next`, it leaves those out. */
  mark(): number
  /** The first message `predicate` takes, from `from` on, come or still to come. Rejects when the process ends first. */
  next<T extends ReplicaMessage>(predicate: (message: ReplicaMessage) => message is T, from?: number): Promise<T>
}

/** Starts a replica, and resolves once it can be given jobs. */
async function startReplica(url: string, prefix: string): Promise<Replica> {
  const child = spawn(process.execPath, ['--import', 'tsx', FIXTURE, prefix], {
    // Under a test runner an application installs no signal handler.
    env: { ...process.env, NODE_ENV: 'production', VITEST: undefined, REDIS_URL: url },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  onTestFinished(() => {
    child.kill('SIGKILL')
  })

  const messages: ReplicaMessage[] = []
  const waiting = new Set<() => void>()
  let output = ''
  let ended = false
  const wake = () => {
    for (const check of waiting) {
      check()
    }
  }
  child.on('message', message => {
    messages.push(message as ReplicaMessage)
    wake()
  })
  for (const stream of [child.stdout!, child.stderr!]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
    })
  }
  const exited = new Promise<number | null>(resolve => {
    child.once('close', code => {
      ended = true
      resolve(code)
      wake()
    })
  })

  const replica: Replica = {
    child,
    exited,
    messages,
    send: command => {
      child.send(command)
    },
    mark: () => messages.length,
    next: <T extends ReplicaMessage>(predicate: (message: ReplicaMessage) => message is T, from = 0) =>
      new Promise<T>((resolve, reject) => {
        const check = () => {
          const found = messages.slice(from).find(predicate)
          if (found !== undefined) {
            waiting.delete(check)
            resolve(found)
          } else if (ended) {
            waiting.delete(check)
            reject(new Error(`The replica ended before it said what the test waits for: ${output}`))
          }
        }
        waiting.add(check)
        check()
      }),
  }
  await replica.next(is('ready'))

  return replica
}

const is =
  <T extends ReplicaMessage['type']>(type: T) =>
  (message: ReplicaMessage): message is Of<T> =>
    message.type === type

const ran =
  (outcome: Of<'run'>['outcome']) =>
  (message: ReplicaMessage): message is Of<'run'> =>
    message.type === 'run' && message.outcome === outcome

const count = (replica: Replica, predicate: (message: ReplicaMessage) => boolean, from = 0) =>
  replica.messages.slice(from).filter(predicate).length

/** Resolves once `replica` has skipped `times` runs from `from` on. */
async function skipped(replica: Replica, times: number, from: number): Promise<void> {
  for (let mark = from, i = 0; i < times; i++) {
    const message = await replica.next(ran('skipped'), mark)
    mark = replica.messages.indexOf(message) + 1
  }
}

/** The replica that starts the job first, from the marks on, and its message. */
function firstToStart(replicas: readonly Replica[], marks = replicas.map(() => 0)) {
  return Promise.race(
    replicas.map(async (replica, i) => ({ replica, started: await replica.next(is('started'), marks[i]) })),
  )
}

const up = required('Redis', await reachable(REDIS_URL))

describe.skipIf(!up)('replicas that share a lock on Redis', { timeout: 60_000 }, () => {
  let redis: RedisClient

  beforeAll(async () => {
    redis = await connectRedis()
  })

  afterAll(async () => {
    await redis.close()
  })

  async function start(replicas: number, url = REDIS_URL) {
    const prefix = `caffeine:schedule:e2e:${randomUUID()}:`

    return {
      replicas: await Promise.all(Array.from({ length: replicas }, () => startReplica(url, prefix))),
      /** Where Redis keeps the lock of a job. */
      key: (name: string) => `${prefix}k:schedule:${name}`,
    }
  }

  it('run each of many jobs due at once in one of them', async () => {
    const { replicas } = await start(3)
    const names = Array.from({ length: 20 }, (_, i) => `job-${i}`)
    const at = Date.now() + 5 * Second

    for (const replica of replicas) {
      for (const name of names) {
        replica.send({ type: 'add', name, at, work: 'quick' })
      }
    }
    const outcomes = await Promise.all(
      replicas.flatMap(replica =>
        names.map(async name => {
          const added = await replica.next((m): m is Of<'added'> => m.type === 'added' && m.name === name)
          // Later, the replica would have no run to skip.
          expect(added.at).toBeLessThan(at)

          return replica.next((m): m is Of<'run'> => m.type === 'run' && m.name === name)
        }),
      ),
    )

    expect(outcomes.filter(({ outcome }) => outcome === 'skipped')).toHaveLength(40)
    expect(
      outcomes
        .filter(({ outcome }) => outcome === 'executed')
        .map(({ name }) => name)
        .toSorted(),
    ).toEqual(names.toSorted())
  })

  it('leave a job alone for as long as one of them runs it, however short its lease', async () => {
    const { replicas } = await start(3)
    for (const replica of replicas) {
      replica.send({ type: 'add', name: 'import', cron: EVERY_2_SECONDS, work: 'held', lock: { ttl: 5 * Second } })
    }

    const { replica: holder } = await firstToStart(replicas)
    const others = replicas.filter(replica => replica !== holder)
    // Four runs are 8 seconds, longer than the lease.
    await Promise.all(others.map(replica => skipped(replica, 4, replica.mark())))
    expect(replicas.map(replica => count(replica, is('started'))).toSorted((a, b) => a - b)).toEqual([0, 0, 1])

    const marks = replicas.map(replica => replica.mark())
    holder.send({ type: 'finish', name: 'import' })
    const ended = await holder.next(is('ended'))
    const { started } = await firstToStart(replicas, marks)

    expect(started.at).toBeGreaterThanOrEqual(ended.at)
  })

  it('take over a job once the lease of one that was killed runs out, and not before', async () => {
    const { replicas, key } = await start(2)
    for (const replica of replicas) {
      replica.send({ type: 'add', name: 'import', cron: EVERY_2_SECONDS, work: 'held', lock: { ttl: 3 * Second } })
    }
    const { replica: holder } = await firstToStart(replicas)
    const other = replicas.find(replica => replica !== holder)!

    holder.child.kill('SIGKILL')
    await holder.exited
    const now = Date.now()
    const left = await redis.pTTL(key('import'))
    expect(left).toBeGreaterThan(0)

    const started = await other.next(is('started'))

    // Redis counts in whole milliseconds, hence the slack.
    expect(started.at).toBeGreaterThanOrEqual(now + left - 2)
  })

  it('wait for a run to end when a deploy stops one of them, and only then run the job again', async () => {
    const { replicas } = await start(2)
    for (const replica of replicas) {
      replica.send({ type: 'add', name: 'import', cron: EVERY_2_SECONDS, work: 'held', lock: { hold: 30 * Second } })
    }
    const { replica: holder } = await firstToStart(replicas)
    const other = replicas.find(replica => replica !== holder)!

    holder.child.kill('SIGTERM')
    await skipped(other, 2, other.mark())
    expect(holder.child.exitCode).toBe(null)
    expect(count(other, is('started'))).toBe(0)

    holder.send({ type: 'finish', name: 'import' })
    const ended = await holder.next(is('ended'))
    const code = await holder.exited
    // The hold is 30 seconds: it does not keep the process.
    expect(Date.now() - ended.at).toBeLessThan(10 * Second)
    expect(code).toBe(0)

    const started = await other.next(is('started'))
    expect(started.at).toBeGreaterThanOrEqual(ended.at)
  })

  it('do not run a job while Redis is down, and run it again once it is back', async () => {
    const { hostname, port } = new URL(REDIS_URL)
    const proxy = await startProxy({ host: hostname, port: Number(port) })
    onTestFinished(() => proxy.close())
    const { replicas } = await start(1, `redis://127.0.0.1:${proxy.port}`)
    const [replica] = replicas as [Replica]
    replica.send({
      type: 'add',
      name: 'import',
      cron: EVERY_2_SECONDS,
      work: 'quick',
      lock: { hold: 0, ttl: 3 * Second },
    })
    await replica.next(ran('executed'))

    proxy.refuse()
    proxy.dropConnections()
    const outage = replica.mark()
    const failed = await replica.next(is('lockFailed'), outage)
    await replica.next(is('lockFailed'), replica.messages.indexOf(failed) + 1)
    expect(count(replica, is('started'), outage)).toBe(0)

    const beforeReturn = replica.mark()
    proxy.accept()

    await replica.next(ran('executed'), beforeReturn)
  })

  it('abort a run whose lock another holder has', async () => {
    const { replicas, key } = await start(1)
    const [replica] = replicas as [Replica]
    replica.send({ type: 'add', name: 'import', cron: EVERY_2_SECONDS, work: 'held', lock: { ttl: 2 * Second } })
    await replica.next(is('started'))

    await redis.set(key('import'), 'someone-else', { PX: 30 * Second })

    expect((await replica.next(is('aborted'))).reason).toBe('ErrLockLost')
  })

  it('refuse a trigger while another of them runs the job', async () => {
    const { replicas } = await start(2)
    const [a, b] = replicas as [Replica, Replica]
    for (const replica of replicas) {
      replica.send({ type: 'add', name: 'import', work: 'held', lock: { hold: 0 } })
      await replica.next(is('added'))
    }

    a.send({ type: 'trigger', name: 'import' })
    await a.next(is('started'))
    b.send({ type: 'trigger', name: 'import' })
    expect((await b.next(is('triggered'))).executed).toBe(false)

    a.send({ type: 'finish', name: 'import' })
    // It follows the release of the lock.
    await a.next(ran('executed'))
    const mark = b.mark()
    b.send({ type: 'trigger', name: 'import' })
    await b.next(is('started'), mark)
    b.send({ type: 'finish', name: 'import' })

    expect((await b.next(is('triggered'), mark)).executed).toBe(true)
  })

  it('all run a job that opts out', async () => {
    const { replicas } = await start(3)
    const at = Date.now() + 5 * Second
    for (const replica of replicas) {
      replica.send({ type: 'add', name: 'cache.warm', at, work: 'quick', lock: false })
    }

    const runs = await Promise.all(replicas.map(replica => replica.next(is('run'))))

    expect(runs.map(({ outcome }) => outcome)).toEqual(['executed', 'executed', 'executed'])
  })
})
