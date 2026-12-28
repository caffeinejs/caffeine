import type { Duration } from '@caffeinejs/std/duration'

import type { DistLock } from '../distlock.js'

/**
 * The `node:diagnostics_channel` names the lock service publishes on.
 *
 * `acquire`, `withLock`, `once`, `extend` and `release` are tracing channels: subscribe with
 * `tracingChannel(name)` and each call publishes `start`, `end`, `asyncStart` and `asyncEnd` around one context
 * object, with `error` before `asyncEnd` when the call rejects. `asyncEnd` is the one sub-event every call
 * reaches, and by then the context carries its outcome. The others are plain channels.
 *
 * Channels are process-wide, so every context names the lock service that published it in `service`.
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

/**
 * Which call an acquisition came from. `try` is `tryAcquire`, `wait` is `acquire` or `withLock`, `once` is the one inside
 * `once`, and `lead` is one attempt of `lead`.
 */
export type AcquireMode = 'try' | 'wait' | 'once' | 'lead'

/**
 * How an acquisition ended. `held` is a single attempt that found the key taken; `timeout` is `acquire` spending
 * its whole `wait` budget; `aborted` is the caller's signal, or the lock service being disposed, and neither is a
 * backend failure.
 */
export type AcquireOutcome = 'acquired' | 'held' | 'timeout' | 'aborted' | 'error'

/** How an extension ended. `lost` means the backend no longer holds the key under this lease's holder id. */
export type ExtendOutcome = 'extended' | 'lost' | 'error'

/**
 * How a holder found out its lease was gone. `taken`: the backend refused to extend it, or no longer had it for this
 * holder at the release, so the key is under another holder or free. `lapsed`: the lease ran out with no renewal
 * confirmed.
 */
export type LostReason = 'taken' | 'lapsed'

/** How a `once` call ended. `failed` is any rejection: the action threw, or the acquisition itself did. */
export type OnceOutcome = 'executed' | 'skipped' | 'failed'

/**
 * What every context and message carries.
 *
 * `key` is chosen by whoever takes the lock and may be unbounded (`order:123`): fine on a span, a cardinality
 * hazard as a metric attribute.
 */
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
  /**
   * The `withLock` or `once` call this acquisition ran inside, when there was one and its channel had
   * subscribers — what lets a span for this call nest under the span for that one.
   */
  readonly parent?: WithLockContext | OnceContext
  /** Absent in `start`; set by the time the call settles. */
  readonly outcome?: AcquireOutcome
  readonly attempts?: number
  /** How long the call spent acquiring, from its first attempt to its outcome. */
  readonly waited?: Duration
  /** Present when `outcome` is `acquired`. */
  readonly leaseID?: number
  /** The lease's fencing token. It is unbounded, so fine on a span and never a metric attribute. */
  readonly fencingToken?: number
  readonly expiresAt?: number
}

export interface WithLockContext extends LockEventBase, TracedFailure {
  /** Present once the key was taken. */
  readonly leaseID?: number
  /** From the key being taken to the action returning or throwing, also when the lock was released before that. */
  readonly held?: Duration
  /**
   * Whether the lease was found lost by the time this call settled: it ran out, or the backend no longer had the key. A
   * lock released in time did not lapse.
   */
  readonly lapsed?: boolean
}

export interface OnceContext extends LockEventBase, TracedFailure {
  readonly ttl: Duration
  readonly outcome?: OnceOutcome
  readonly leaseID?: number
  /**
   * Whether the lease was found lost by the time this call settled: it ran out, or the backend no longer had the key. A
   * lock released in time did not lapse.
   */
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

/**
 * One attempt that found the key held by someone else. An attempt of `lead` publishes none: its `acquire` event says
 * `held`.
 */
export interface ContendedMessage extends LockEventBase {
  /** 1-based, within the call that made it. */
  readonly attempt: number
}

/** A lease this process believed it held and no longer does. `reason` says how it found out. */
export interface LostMessage extends LockEventBase {
  readonly leaseID: number
  readonly fencingToken: number
  readonly reason: LostReason
  /**
   * `true` when a background renewal found the key taken; `false` for an explicit `Lock.extend`, for a release and for
   * a lease that ran out.
   */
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
  /**
   * `taken` and `lapsed` say how the lease was lost, as in {@link LostReason}. `released`: this replica gives the lock up,
   * because its holder released it, `Election.stop` was called, `onAcquired` failed or the lock service is disposed. The
   * release only starts then: the key may not be free yet, and a loss the release finds is reported as a `lost` event.
   */
  readonly reason: LostReason | 'released'
}

/**
 * What `DistLock.events` emits: each tracing channel's context as it stands at `asyncEnd`, and each plain
 * channel's message, under the same names as {@link DIST_LOCK_CHANNELS}.
 */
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
