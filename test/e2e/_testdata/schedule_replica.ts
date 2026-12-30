import { createApplication } from '@caffeinejs/application'
import { Configuration, OnLifecycle, Provides, ProvidesAsync, token } from '@caffeinejs/di'
import { DistLock, DistLockBackend, DistributedLock } from '@caffeinejs/distlock'
import { RedisLockBackend } from '@caffeinejs/distlock/backend/redis'
import {
  ErrScheduleLock,
  JobErrorHandler,
  type JobLockOptions,
  type JobRunOutcome,
  type RunContext,
  Schedule,
  Scheduler,
} from '@caffeinejs/schedule'
import { Second } from '@caffeinejs/std/duration'
import { createClient, type RedisClientType } from '@redis/client'

/**
 * One replica of an application whose jobs share a lock on Redis. It gets its jobs from the process that started it, and
 * tells it what they do. Runs as a process of its own for schedule_replicas.e2e.ts, on the real clock.
 */

/** What a replica is told to do. */
export type ReplicaCommand =
  | {
      readonly type: 'add'
      readonly name: string
      /** Epoch milliseconds. With neither this nor `cron`, the job runs when triggered alone. */
      readonly at?: number
      readonly cron?: string
      /** `held` work goes on until `finish`, or until the run is aborted. */
      readonly work: 'quick' | 'held'
      readonly lock?: false | JobLockOptions
    }
  | { readonly type: 'finish'; readonly name: string }
  | { readonly type: 'trigger'; readonly name: string }

type Report =
  | { readonly type: 'ready' }
  | { readonly type: 'added' | 'started' | 'ended' | 'lockFailed'; readonly name: string }
  | { readonly type: 'aborted'; readonly name: string; readonly reason: string }
  | { readonly type: 'triggered'; readonly name: string; readonly executed: boolean }
  | { readonly type: 'run'; readonly name: string; readonly outcome: JobRunOutcome }

/** What a replica says, and when. */
export type ReplicaMessage = Report & { readonly at: number }

// Not an argument: it may hold a password, and every user of the machine can list the arguments of a process.
const url = process.env.REDIS_URL
const prefix = process.argv[2]
const kRedis = token<RedisClientType>(Symbol('redis'))

function report(message: Report): void {
  process.send!({ ...message, at: Date.now() })
}

@Configuration()
class RedisConfig {
  @OnLifecycle({ destroy: client => client.close() })
  @ProvidesAsync(kRedis)
  async client(): Promise<RedisClientType> {
    const client: RedisClientType = createClient({
      url,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: () => 50 },
    })
    // Without a listener, a connection that drops would end the process.
    client.on('error', () => undefined)
    await client.connect()

    return client
  }

  @Provides(DistLockBackend, [kRedis])
  backend(client: RedisClientType): DistLockBackend {
    return new RedisLockBackend(client, { prefix })
  }
}
void RedisConfig

@JobErrorHandler(ErrScheduleLock)
class ReportLockFailure {
  handle({ name }: RunContext): void {
    report({ type: 'lockFailed', name })
  }
}

const app = createApplication({ logger: false })
  .install(DistributedLock(d => d.backend(DistLockBackend)))
  .install(Schedule(s => s.lock(DistLock).errorHandlers(ReportLockFailure)))
  .shutdown(s => s.drainDelay(0).shutdownTimeout(25 * Second))
await app.run()

const scheduler = app.container.get(Scheduler)
scheduler.events.on('run', ({ name, outcome }) => report({ type: 'run', name, outcome }))

const finishers = new Map<string, () => void>()

function hold({ name, signal }: RunContext): Promise<void> {
  return new Promise(resolve => {
    finishers.set(name, () => {
      report({ type: 'ended', name })
      resolve()
    })
    signal.addEventListener('abort', () => {
      report({ type: 'aborted', name, reason: (signal.reason as Error).name })
      resolve()
    })
  })
}

process.on('message', (command: ReplicaCommand) => {
  const { type, name } = command
  switch (type) {
    case 'add': {
      const { at, cron, work, lock } = command
      const expression = at === undefined ? (cron ?? '0 3 1 1 *') : new Date(at)
      scheduler.add(
        name,
        expression,
        run => {
          report({ type: 'started', name })
          return work === 'held' ? hold(run) : undefined
        },
        { lock, paused: at === undefined && cron === undefined },
      )
      report({ type: 'added', name })
      return
    }
    case 'finish':
      finishers.get(name)!()
      return
    case 'trigger':
      void scheduler.trigger(name).then(({ executed }) => report({ type: 'triggered', name, executed }))
  }
})
// The application decides how long the process lives, not the one listening to it.
process.channel!.unref()
report({ type: 'ready' })
