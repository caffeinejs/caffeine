import { type Duration, formatDuration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'

import type { CronJob } from './cron.js'
import { ErrScheduleLock, refused } from './errors.js'

const DEFAULT_HOLD: Duration = 30 * Second

// Keeps the locks of jobs apart from the ones the application takes itself.
const KEY_PREFIX = 'schedule:'

/** A lock one run holds. */
export interface JobLease {
  /** Aborts when the lock is lost. */
  readonly signal: AbortSignal
  /** A number that grows each time the key is taken. Absent when the lock service has none. */
  readonly fencingToken?: number
  release(): Promise<unknown>
}

/** Mutual exclusion across the replicas of an application, such as the `DistLock` of `@caffeinejs/distlock`. */
export interface JobLock {
  /** Makes one attempt to take `key`, and renews it until it is released. Resolves `undefined` when it is not granted. */
  tryAcquire(key: string, options: { ttl?: Duration }): Promise<JobLease | undefined>
}

/** How long the lock of a job is kept. */
export interface JobLockOptions {
  /**
   * The least time from the start of a run to the release of its lock, so that a late replica skips the run. Default: 30
   * seconds, or half the time to the next run when that is shorter.
   */
  hold?: Duration
  /** How long the lock outlives a process that crashed. Default: the lock service's. */
  ttl?: Duration
}

/** Refuses times that cannot work. `refusal` opens the message, such as `Cannot lock jobs`. */
export function checkLockOptions(refusal: string, { hold, ttl }: JobLockOptions): void {
  // Written so that `NaN` is refused too.
  if (hold !== undefined && !(hold >= 0)) {
    throw refused(`${refusal}: lock hold "${formatDuration(hold)}" is not a duration of 0 or more`, [
      'Pass a duration such as 30 * Second',
    ])
  }
  if (ttl !== undefined && !(ttl > 0 && Number.isFinite(ttl))) {
    throw refused(`${refusal}: lock ttl "${formatDuration(ttl)}" is not a finite duration above 0`, [
      'Pass a duration such as 1 * Minute',
    ])
  }
}

/** The options of one job over those of the application. */
export function lockOptions(name: string, shared: JobLockOptions, own: JobLockOptions = {}): JobLockOptions {
  checkLockOptions(`Cannot schedule job "${name}"`, own)

  return { hold: own.hold ?? shared.hold, ttl: own.ttl ?? shared.ttl }
}

/** Takes the lock of a job, or resolves to `undefined` when it is not granted. */
export async function takeLock(lock: JobLock, name: string, ttl: Duration | undefined): Promise<JobLease | undefined> {
  try {
    return await lock.tryAcquire(KEY_PREFIX + name, { ttl })
  } catch (cause) {
    throw new ErrScheduleLock(name, { cause })
  }
}

/** The hold of a job that sets none. */
export function defaultHold(job: CronJob): Duration {
  const next = job.msToNext()

  return next === null ? DEFAULT_HOLD : Math.min(DEFAULT_HOLD, next / 2)
}

/** Runs `work` under a lock, and gives the lock back once both the work and `hold` are over. */
export async function holdLock(
  lease: JobLease,
  hold: Duration,
  controller: AbortController,
  work: () => unknown,
): Promise<void> {
  // The lock service logs what a release fails with, and a lock that was not given back runs out with its `ttl`.
  const release = () => Promise.try(() => lease.release()).catch(() => undefined)
  let over = hold === 0
  let ended = false
  if (!over && !lease.signal.aborted) {
    const timer = setTimeout(
      () => {
        over = true
        if (ended) {
          void release()
        }
      },
      Math.min(Math.ceil(hold), MAX_TIMER_DELAY),
    )
    timer.unref()
    // Lost, or released by a lock service that shuts down. What a store still keeps of a lost lock runs out with its
    // `ttl`.
    lease.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  }

  const lost = () => controller.abort(lease.signal.reason)
  lease.signal.addEventListener('abort', lost)
  // An event that has passed does not come again.
  if (lease.signal.aborted) {
    lost()
  }
  try {
    await work()
  } finally {
    // Before the release, which aborts the signal of the lease too.
    lease.signal.removeEventListener('abort', lost)
    ended = true
    if (over) {
      await release()
    }
  }
}
