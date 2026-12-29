import type { Duration } from '@caffeinejs/std/duration'

import type { DistLock } from '../distlock.js'

/**
 * The `node:diagnostics_channel` names the lock service publishes on. They are process-wide: each context names its
 * lock service in `service`.
 */
export const DIST_LOCK_CHANNELS = {
  acquire: 'caffeinejs:distlock:acquire',
  withLock: 'caffeinejs:distlock:with-lock',
  once: 'caffeinejs:distlock:once',
  extend: 'caffeinejs:distlock:extend',
  release: 'caffeinejs:distlock:release',
  contended: 'caffeinejs:distlock:contended',
  lost: 'caffeinejs:distlock:lost',
  leadershipAcquired: 'caffeinejs:distlock:leadership-acquired',
  leadershipLost: 'caffeinejs:distlock:leadership-lost',
} as const

/** Which call an acquisition came from: `try` is `tryAcquire`, and `wait` is `acquire` or `withLock`. */
export type AcquireMode = 'try' | 'wait' | 'once' | 'lead'

/**
 * How an acquisition ended. `held` is a single attempt that found the key taken, and `aborted` is the caller's signal
 * or a disposed lock service.
 */
export type AcquireOutcome = 'acquired' | 'held' | 'timeout' | 'aborted' | 'error'

/** How an extension ended. `lost` means the backend no longer holds the key under this lease's holder id. */
export type ExtendOutcome = 'extended' | 'lost' | 'error'

/**
 * How a holder found out its lease was gone: `taken` when the backend no longer had it for this holder, and `lapsed`
 * when it ran out.
 */
export type LostReason = 'taken' | 'lapsed'

/** How a `once` call ended. `failed` is any rejection: the action threw, or the acquisition itself did. */
export type OnceOutcome = 'executed' | 'skipped' | 'failed'

/** What every context and message carries. `key` may be unbounded, so never use it as a metric attribute. */
export interface LockEventBase {
  readonly service: DistLock
  readonly key: string
}

/** Set by `node:diagnostics_channel` when a traced call rejects. */
export interface TracedFailure {
  readonly error?: unknown
}

export interface AcquireContext extends LockEventBase, TracedFailure {
  readonly mode: AcquireMode
  readonly ttl: Duration
  /** `0` for a single attempt. */
  readonly wait: Duration
  /** The `withLock` or `once` call this acquisition ran inside, when that call's channel had subscribers. */
  readonly parent?: WithLockContext | OnceContext
  /** Absent in `start`; set by the time the call settles. */
  readonly outcome?: AcquireOutcome
  readonly attempts?: number
  /** How long the call spent acquiring, from its first attempt to its outcome. */
  readonly waited?: Duration
  /** Present when `outcome` is `acquired`. */
  readonly leaseID?: number
  /** Unbounded, so fine on a span and never a metric attribute. */
  readonly fencingToken?: number
  readonly expiresAt?: number
}

export interface WithLockContext extends LockEventBase, TracedFailure {
  /** Present once the key was taken. */
  readonly leaseID?: number
  /** From the key being taken to the action returning or throwing. */
  readonly held?: Duration
  /** Whether the lease was lost by the time this call settled. */
  readonly lapsed?: boolean
}

export interface OnceContext extends LockEventBase, TracedFailure {
  readonly ttl: Duration
  readonly outcome?: OnceOutcome
  readonly leaseID?: number
  /** Whether the lease was lost by the time this call settled. */
  readonly lapsed?: boolean
}

export interface ExtendContext extends LockEventBase, TracedFailure {
  /** Ties every event of one lease together, from acquisition to release. */
  readonly leaseID: number
  readonly ttl: Duration
  /** `true` for a background renewal, `false` for an explicit `Lock.extend`. */
  readonly renewal: boolean
  readonly outcome?: ExtendOutcome
  readonly expiresAt?: number
}

export interface ReleaseContext extends LockEventBase, TracedFailure {
  readonly leaseID: number
  /** The `withLock` call this release ran inside, when there was one and its channel had subscribers. */
  readonly parent?: WithLockContext
  readonly held?: Duration
  /** Whether the lease was already gone when it was released. */
  readonly lapsed?: boolean
}

/** One attempt that found the key held by someone else. An attempt of `lead` publishes none. */
export interface ContendedMessage extends LockEventBase {
  /** 1-based, within the call that made it. */
  readonly attempt: number
}

/** A lease this process believed it held and no longer does. `reason` says how it found out. */
export interface LostMessage extends LockEventBase {
  readonly leaseID: number
  readonly fencingToken: number
  readonly reason: LostReason
  /** Whether a background renewal found the key taken. */
  readonly renewal: boolean
}

/** This replica became the leader of an election it takes part in with `lead`. */
export interface LeadershipAcquiredMessage extends LockEventBase {
  readonly leaseID: number
  readonly fencingToken: number
}

/** This replica stopped leading an election. */
export interface LeadershipLostMessage extends LockEventBase {
  readonly leaseID: number
  readonly fencingToken: number
  /** How the lease was lost, or `released` when this replica gives the lock up. The key may not be free yet. */
  readonly reason: LostReason | 'released'
}

/** What `DistLock.events` emits, under the same names as {@link DIST_LOCK_CHANNELS}. */
export interface LockEventMap {
  acquire: [AcquireContext]
  withLock: [WithLockContext]
  once: [OnceContext]
  extend: [ExtendContext]
  release: [ReleaseContext]
  contended: [ContendedMessage]
  lost: [LostMessage]
  leadershipAcquired: [LeadershipAcquiredMessage]
  leadershipLost: [LeadershipLostMessage]
}
