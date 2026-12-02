import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'

import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { ExecutionContext, type ContextStorage, type OnDestroy } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

import { frame, newSealer, unframe, type OutcomeKind, type Sealer } from './_envelope.js'
import { fingerprintOf } from './_fingerprint.js'
import { startHeartbeat } from './_heartbeat.js'
import { assertKey, recordKey } from './_key.js'
import { storeCall } from './_store_call.js'
import { jsonCodec, type IdempotencyCodec } from './codec.js'
import { kIdempotentExecution } from './context.js'
import {
  ErrIdempotencyInFlight,
  ErrIdempotencyKeyReused,
  ErrIdempotencyLeaseLost,
  ErrIdempotencyOutcomeUnavailable,
  ErrIdempotencyRecordUnreadable,
  ErrIdempotencyStore,
  ErrIdempotentOperationFailed,
  type IdempotencyStoreOperation,
} from './errors.js'
import {
  IDEMPOTENCY_CHANNELS,
  IdempotencyEvents,
  type IdempotencyEventBase,
  type IdempotencyEventMap,
} from './events.js'
import { DEFAULT_IDEMPOTENCY_OPTIONS, resolveIdempotencyOptions, type IdempotencyOptions } from './options.js'
import { handled } from './rejection.js'
import { givenParts, scopeParts } from './scope.js'
import type { IdempotencyLease, IdempotencyStore } from './store.js'

/** What a failed call stored: read off the error it threw. */
export interface IdempotentFailure {
  readonly name: string
  readonly message: string
  readonly code?: string
}

/** How a call ended, as a duplicate replays it. */
export type IdempotentOutcome<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: IdempotentFailure }

export interface IdempotentResult<T> {
  readonly value: T
  /** Whether the value is a stored one, from an earlier call with the same key. */
  readonly replayed: boolean
}

export interface IdempotentCallOptions<T = unknown> {
  /** Namespaces the key. Parts are kept apart: `['a', 'bc']` and `['ab', 'c']` are different scopes. */
  scope?: string | readonly string[]
  /**
   * What must be equal for two calls with one key to be the same call.
   *
   * Left out, the call matches only a record stored without one: a record that verified nothing about its input is not
   * replayed to a call that brings a fingerprint, nor the other way round.
   */
  fingerprint?: unknown
  ttl?: Duration
  lockTTL?: Duration
  maxLockHold?: Duration
  retryAfter?: Duration
  /** How the outcome is turned into bytes. Default: {@link jsonCodec}. */
  codec?: IdempotencyCodec<T>
}

export interface IdempotentRunOptions<T = unknown> extends IdempotentCallOptions<T> {
  /**
   * Whether an outcome is stored: `error` describes what the call threw, and is `undefined` when it resolved
   * `value`. `false` releases the key, and the next call runs again. Default: always.
   *
   * May be async: `run` waits for it, except once a write inside a transaction succeeded. Give a lookup inside it its
   * own timeout: one still pending at `maxLockHold` lets the lease lapse, and a duplicate then runs again. The lease is
   * no longer renewed once a write inside a transaction succeeded: after a rollback it can lapse within `lockTTL` of that
   * write, while `storeIf` is pending.
   *
   * One that throws or rejects stores the outcome as unavailable: a duplicate is refused, never run again.
   */
  storeIf?: (error: IdempotentFailure | undefined, value: T | undefined) => boolean | Promise<boolean>
}

export interface IdempotentCompleteOptions {
  /**
   * A transaction of the store's technology, such as a `pg` client inside `BEGIN`. The record then commits or
   * rolls back with it. A store that cannot join it rejects.
   *
   * Once a write inside it succeeds, the transaction decides: a later `complete`, `completeWithoutOutcome` or
   * `release` without one changes nothing, and a rollback lets the lease lapse so a retry runs again. A later `fail`
   * is still written, so a failure thrown after a rollback is stored.
   */
  transaction?: unknown
}

/**
 * Where an execution stands. `open`: the lease is held and nothing is stored. `provisional`: a write inside a
 * caller's transaction succeeded, and the transaction decides whether it stands. `pending`: the store could not
 * take the completion; the heartbeat retries it, or, once no heartbeat is left, its late answer is awaited for up to
 * `storeTimeout`. `settled`: completed or released. `lost`: the lease was taken over, or the completion never
 * landed.
 */
export type IdempotentExecutionState = 'open' | 'provisional' | 'pending' | 'settled' | 'lost'

/** The lease one call holds on its key, and the means to complete its record. */
export interface IdempotentExecution<T = unknown> {
  readonly key: string
  /** The record key: safe to log. */
  readonly keyHash: string
  readonly state: IdempotentExecutionState
  /** Aborted when the lease is found taken over, or when `maxLockHold` passes. Advice: nothing is cancelled for you. */
  readonly signal: AbortSignal
  /**
   * Stores `value` for duplicates to replay, now.
   *
   * @throws {@link ErrIdempotencyLeaseLost} when the lease was taken over, or the execution already completed.
   * With a `transaction`, the caller rolls it back on this error.
   * @throws `ErrIdempotencyStore` when the store did not take the write.
   */
  complete(value: T, options?: IdempotentCompleteOptions): Promise<void>
  /** Stores `error` as `{ name, message, code }`: a duplicate rejects with `ErrIdempotentOperationFailed`. */
  fail(error: unknown, options?: IdempotentCompleteOptions): Promise<void>
  /** Completes the record with nothing to replay: a duplicate is refused with ErrIdempotencyOutcomeUnavailable. */
  completeWithoutOutcome(options?: IdempotentCompleteOptions): Promise<void>
  /** Gives the key back so the next call runs. Never rejects. */
  release(): Promise<void>
}

/** What {@link IdempotencyService.begin} found: the lease, or the outcome of an earlier call. */
export type IdempotentAttempt<T> =
  | { readonly state: 'acquired'; readonly execution: IdempotentExecution<T> }
  | { readonly state: 'completed'; readonly outcome: IdempotentOutcome<T> | { readonly kind: 'unavailable' } }

interface Settings {
  readonly store: IdempotencyStore
  readonly options: Readonly<IdempotencyOptions>
  readonly sealer: Sealer | undefined
  readonly logger: Logger
  readonly emit: <E extends keyof IdempotencyEventMap>(event: E, payload: IdempotencyEventMap[E][0]) => void
  readonly live: Set<{ shutdown(): void }>
  // Set by `onDestroy`: a claim that lands afterwards renews nothing, and its lease lapses.
  destroyed: boolean
}

const channels = Object.fromEntries(
  Object.entries(IDEMPOTENCY_CHANNELS).map(([event, name]) => [event, channel(name)]),
) as { readonly [E in keyof IdempotencyEventMap]: ReturnType<typeof channel> }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * Claims a key for one call, so a later call with the key replays the stored outcome instead of running again.
 *
 * What is guaranteed, and where it stops:
 *
 * - While a lease is held, no second call with that key runs. A completed record is replayed until `ttl`.
 * - Exactly once holds for effects committed in the transaction that completes the record: the record and the
 *   effect commit or roll back together, and a holder whose lease was taken over cannot commit.
 * - Without a transaction the work may run again in these cases:
 *   - the process dies or is force-closed between its effect and the completion: the lease lapses after `lockTTL`
 *     and a duplicate runs;
 *   - the work outlives `maxLockHold`, or the store is unreachable for longer than `lockTTL` while a duplicate
 *     arrives: the lease is taken over;
 *   - the store cannot take the completion: every heartbeat renews the lease and retries the completion, until
 *     `maxLockHold`. A duplicate can run only after that, or if the store stayed unreachable for longer than
 *     `lockTTL` and the duplicate claimed the key before the next heartbeat.
 * - A handler that outlives its request (the server's handler timeout) has the 503 stored: a retry replays the 503
 *   and the handler does not run again, but the plugin cannot know how the late handler ended. Its `complete` is refused
 *   from the moment the timeout fires, so a transactional handler rolls back. Three completions end otherwise: a
 *   transactional one still writing is refused without the 503 being stored, so the key runs again once `lockTTL` lapses;
 *   one without a transaction still writing stands; and a transaction whose `complete` resolved before the timeout can
 *   still commit after it, and a retry then receives the committed response.
 * - A call whose key another call took over has its outcome replaced: `run` rejects with
 *   {@link ErrIdempotencyLeaseLost} rather than resolve a value the key does not hold.
 * - A store that fails at claim time fails the call with `ErrIdempotencyStore`. Nothing runs unprotected.
 *
 * A failure is stored like a value, so a duplicate of a call that threw rejects with
 * {@link ErrIdempotentOperationFailed} without running, unless `storeIf` says otherwise.
 */
export class IdempotencyService implements OnDestroy {
  readonly events: IdempotencyEvents

  readonly #store: IdempotencyStore
  readonly #storage: ContextStorage | undefined
  readonly #settings: Settings

  /**
   * @throws {@link ErrIdempotencyConfiguration} for an option that cannot work, or an encryption secret under 32
   * characters or bytes.
   */
  constructor(
    store: IdempotencyStore,
    options?: Partial<IdempotencyOptions>,
    deps: { logger?: Logger; storage?: ContextStorage; encryption?: readonly (string | Uint8Array)[] } = {},
  ) {
    const resolved = resolveIdempotencyOptions(options ?? {}, DEFAULT_IDEMPOTENCY_OPTIONS)
    const logger = deps.logger ?? newNoopLogger()
    this.events = new IdempotencyEvents(logger)
    this.#store = store
    this.#storage = deps.storage

    const events = this.events
    this.#settings = {
      store,
      options: resolved,
      sealer: deps.encryption === undefined ? undefined : newSealer(deps.encryption),
      logger,
      emit(event, payload) {
        const ch = channels[event]
        if (ch.hasSubscribers) {
          ch.publish(payload)
        }

        if (events.listenerCount(event) > 0) {
          events.emit(event, payload)
        }
      },
      live: new Set(),
      destroyed: false,
    }
  }

  /** The options every call starts from, validated and frozen. A getter: the service keeps its own. */
  get options(): Readonly<IdempotencyOptions> {
    return this.#settings.options
  }

  /**
   * Runs `fn` once for `key`, or replays the outcome of the call that did.
   *
   * `fn` receives the execution: complete it yourself, inside your own transaction, for exactly-once effects. When
   * `fn` returns without completing, its value is stored; when it throws, the failure is stored and rethrown.
   *
   * @throws {@link ErrIdempotencyInFlight} while another call with the key runs.
   * @throws {@link ErrIdempotencyKeyReused} when the key came first with another `fingerprint`, or with one where this
   * call gives none, or the other way round.
   * @throws {@link ErrIdempotencyLeaseLost} when `fn` ran but another call took the key over before its outcome was
   * stored: look up what the operation did before running it again.
   * @throws {@link ErrIdempotentOperationFailed} for a duplicate of a call whose failure was stored.
   * @throws {@link ErrIdempotencyOutcomeUnavailable} for a duplicate of a call whose outcome could not be stored.
   * @throws `ErrIdempotencyStore` when the store fails at claim time: `fn` never runs.
   * @throws {@link ErrIdempotencyRecordUnreadable} when the stored outcome cannot be opened or decoded: `fn` never
   * runs.
   */
  async run<T>(
    key: string,
    fn: (execution: IdempotentExecution<T>) => T | Promise<T>,
    options: IdempotentRunOptions<T> = {},
  ): Promise<IdempotentResult<T>> {
    const attempt = await this.begin<T>(key, options)

    if (attempt.state === 'completed') {
      const { outcome } = attempt
      switch (outcome.kind) {
        case 'value':
          return { value: outcome.value, replayed: true }
        case 'error':
          throw new ErrIdempotentOperationFailed(outcome.error)
        default:
          throw new ErrIdempotencyOutcomeUnavailable()
      }
    }

    const { execution } = attempt
    const storeIf = options.storeIf ?? (() => true)
    const storage = this.#storage

    let value: T
    try {
      value = await (storage === undefined
        ? fn(execution)
        : storage.run((storage.getStore() ?? ExecutionContext.ROOT).with(kIdempotentExecution, execution), () =>
            fn(execution),
          ))
    } catch (error) {
      if (isUnsettled(execution)) {
        await this.#settle(execution, () =>
          this.#keeps(
            execution,
            () => storeIf(failureOf(error), undefined),
            () => execution.fail(error),
          ),
        )
      }

      throw error
    }

    if (isUnsettled(execution)) {
      await this.#settle(execution, () =>
        this.#keeps(
          execution,
          () => storeIf(undefined, value),
          () => execution.complete(value),
        ),
      )
    }

    // Another call took the key over: what it stored is not this value, so this call's outcome is not the key's.
    if (execution.state === 'lost') {
      throw new ErrIdempotencyLeaseLost()
    }

    return { value, replayed: false }
  }

  /**
   * Claims `key`, or reads the outcome stored for it. The lower-level half of {@link run}: the caller runs the work
   * and settles the execution it is handed, with `complete`, `fail`, `completeWithoutOutcome` or `release`.
   *
   * An execution left unsettled keeps its lease renewed until `maxLockHold`, then lets it lapse.
   *
   * @throws The same errors as {@link run}, except the two that replay a stored failure or a missing outcome:
   * those come back as a `completed` attempt.
   */
  async begin<T = unknown>(key: string, options: IdempotentCallOptions<T> = {}): Promise<IdempotentAttempt<T>> {
    // Each read once. A refusal below can come before its turn, so the rejection of each Promise is handled first.
    const { scope: givenScope, fingerprint: givenFingerprint } = options
    handled(key)
    const parts = givenScope === undefined ? [] : givenParts(givenScope)

    // Before the key and the scope are checked: hashing refuses the first Promise a fingerprint holds, and handles it.
    const fingerprint = givenFingerprint === undefined ? '' : fingerprintOf(givenFingerprint)
    assertKey(key)
    const scope = scopeParts(parts)
    const keyHash = recordKey(scope, key)
    const resolved = resolveIdempotencyOptions(
      {
        ttl: options.ttl,
        lockTTL: options.lockTTL,
        maxLockHold: options.maxLockHold,
        retryAfter: options.retryAfter,
      },
      this.options,
    )
    const codec = (options.codec ?? jsonCodec) as IdempotencyCodec<T>
    const base: IdempotencyEventBase = { key, keyHash, scope }
    const { emit, sealer } = this.#settings

    const owner = randomUUID()
    let found
    try {
      found = await storeCall(
        'acquire',
        this.options.storeTimeout,
        signal => this.#store.acquire({ key: keyHash, owner, fingerprint, lockTTL: resolved.lockTTL }, { signal }),
        // The claim was cut, and the store took the lease anyway: nobody holds it, so it is handed back.
        late => {
          if (late.status === 'fulfilled' && late.value.state === 'acquired') {
            void storeCall('release', this.options.storeTimeout, signal =>
              this.#store.release({ key: keyHash, owner }, { signal }),
            ).then(
              () => undefined,
              (error: unknown) => emit('store-error', { ...base, operation: 'release', error }),
            )
          }
        },
      )
    } catch (error) {
      emit('store-error', { ...base, operation: 'acquire', error })
      throw error
    }

    if (found.state === 'acquired') {
      emit('acquired', base)
      const execution = new Execution<T>(this.#settings, base, { key: keyHash, owner }, resolved, codec)
      return { state: 'acquired', execution }
    }

    // An empty fingerprint is one left out: it matches only a record stored without one.
    if (found.fingerprint !== fingerprint) {
      emit('rejected', { ...base, reason: 'key-reused' })
      throw new ErrIdempotencyKeyReused()
    }

    if (found.state === 'in-flight') {
      emit('rejected', { ...base, reason: 'in-flight' })
      throw new ErrIdempotencyInFlight(resolved.retryAfter)
    }

    const { kind, payload } = unframe(found.outcome, keyHash, sealer)
    let outcome: IdempotentOutcome<T> | { readonly kind: 'unavailable' }
    try {
      switch (kind) {
        case 'value':
          outcome = { kind, value: codec.decode(payload) }
          break
        case 'error':
          outcome = { kind, error: JSON.parse(decoder.decode(payload)) as IdempotentFailure }
          break
        default:
          outcome = { kind: 'unavailable' }
      }
    } catch (error) {
      throw new ErrIdempotencyRecordUnreadable({ cause: error })
    }

    emit('replayed', { ...base, outcome: kind })
    return { state: 'completed', outcome }
  }

  /**
   * Stops every heartbeat still running, and starts none for a claim that lands later. The leases lapse on their own. A
   * completion still pending waits, for up to `storeTimeout`, on a write the store may yet take, then ends `settled` or
   * `lost`.
   */
  onDestroy(): void {
    this.#settings.destroyed = true
    // Each removes only itself, which a Set's iteration allows.
    for (const execution of this.#settings.live) {
      execution.shutdown()
    }
  }

  // Stores the outcome, or releases the key when `storeIf` answers false. A `storeIf` that throws or rejects, or a failure that
  // cannot be described, stores it as unavailable: the work ran, so a duplicate is refused rather than run again.
  async #keeps(
    execution: IdempotentExecution,
    storeIf: () => boolean | Promise<boolean>,
    store: () => Promise<void>,
  ): Promise<void> {
    let keep: boolean
    try {
      const answer = storeIf()
      // Awaited only when it is a Promise, so a boolean answer settles before anything else runs.
      keep = typeof answer === 'object' ? await answer : answer
    } catch (error) {
      const settling = execution.completeWithoutOutcome()
      quietly(() =>
        this.#settings.logger.warn(
          { err: error, keyHash: execution.keyHash },
          'Cannot decide whether to store the idempotent outcome; a duplicate will be refused',
        ),
      )
      return settling
    }

    return keep ? store() : execution.release()
  }

  // The work is done by now: a settle that fails is logged, and the state table decides what a duplicate sees. Once a
  // write inside the caller's transaction succeeded, the settle is not awaited: that transaction may hold the record
  // until after `run` returns, and the caller must not wait on its own lock.
  async #settle(execution: Unsettled, settle: () => Promise<void>): Promise<void> {
    const provisional = execution.state === 'provisional'
    const settling = settle().catch((error: unknown) => {
      quietly(() =>
        this.#settings.logger.warn(
          { err: error, keyHash: execution.keyHash },
          'Cannot settle the idempotency record after the operation ended',
        ),
      )
    })

    if (!provisional) {
      await settling
    }
  }
}

type Unsettled = Pick<IdempotentExecution, 'state' | 'keyHash'>

function isUnsettled(execution: Unsettled): boolean {
  return execution.state === 'open' || execution.state === 'provisional'
}

// Logging never decides how a record is settled: a logger that cannot format what it is handed is ignored.
function quietly(log: () => void): void {
  try {
    log()
  } catch {
    // The record is settled either way.
  }
}

function failureOf(error: unknown): IdempotentFailure {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string'
      ? { name: error.name, message: error.message, code }
      : { name: error.name, message: error.message }
  }

  return { name: 'Error', message: String(error) }
}

interface Write {
  readonly kind: OutcomeKind
  readonly bytes: Uint8Array
}

// A write cut at storeTimeout, and what the store answered once it did.
interface CutWrite {
  readonly write: Write
  answer: 'waiting' | 'landed' | 'refused'
  readonly answered: Promise<void>
}

class Execution<T> implements IdempotentExecution<T> {
  readonly key: string
  readonly keyHash: string

  #state: IdempotentExecutionState = 'open'
  // A write is in flight: a second settle waits for its outcome rather than race it, and a heartbeat's answer
  // leaves the state to it. Never rejects.
  #writing: Promise<void> | undefined
  #heartbeat: { stop(): void } | undefined
  #hold: ReturnType<typeof setTimeout> | undefined
  #heartbeatEnded = false
  #kept: Write | undefined
  // A pending completion's retry is out: a beat renews the lease and leaves the write to it.
  #retrying = false
  // Every write cut at storeTimeout: the store may have taken one anyway, and answer later.
  readonly #cut: CutWrite[] = []

  readonly #settings: Settings
  readonly #base: IdempotencyEventBase
  readonly #lease: IdempotencyLease
  readonly #options: Readonly<IdempotencyOptions>
  readonly #codec: IdempotencyCodec<T>
  readonly #controller = new AbortController()

  constructor(
    settings: Settings,
    base: IdempotencyEventBase,
    lease: IdempotencyLease,
    options: Readonly<IdempotencyOptions>,
    codec: IdempotencyCodec<T>,
  ) {
    this.key = base.key
    this.keyHash = base.keyHash
    this.#settings = settings
    this.#base = base
    this.#lease = lease
    this.#options = options
    this.#codec = codec

    if (settings.destroyed) {
      this.#heartbeatEnded = true
      return
    }

    settings.live.add(this)
    this.#heartbeat = startHeartbeat(options.lockTTL / 3, () => this.#beat())
    this.#hold = setTimeout(() => this.#holdExpired(), Math.ceil(options.maxLockHold))
    this.#hold.unref()
  }

  get state(): IdempotentExecutionState {
    return this.#state
  }

  get signal(): AbortSignal {
    return this.#controller.signal
  }

  complete(value: T, options?: IdempotentCompleteOptions): Promise<void> {
    return this.#complete(() => this.#valueWrite(value), options?.transaction, false)
  }

  fail(error: unknown, options?: IdempotentCompleteOptions): Promise<void> {
    return this.#complete(
      () => this.#bounded(this.#frame('error', encoder.encode(JSON.stringify(failureOf(error))))),
      options?.transaction,
      true,
    )
  }

  completeWithoutOutcome(options?: IdempotentCompleteOptions): Promise<void> {
    return this.#complete(() => this.#frame('unavailable', new Uint8Array(0)), options?.transaction, false)
  }

  async release(): Promise<void> {
    // Checked and claimed with no await between, so two settles never both find the execution open: once a write in
    // flight ends, the check runs again.
    if (this.#writing !== undefined) {
      await this.#writing
      return this.release()
    }

    if (this.#state !== 'open' && this.#state !== 'provisional') {
      return
    }

    this.stopHeartbeat()
    const from = this.#state
    this.#state = 'settled'
    // A write inside the caller's transaction succeeded: the transaction decides, and the record is not released.
    if (from === 'provisional') {
      return
    }

    try {
      const released = await this.#call('release', signal => this.#settings.store.release(this.#lease, { signal }))
      if (released) {
        this.#settings.emit('released', this.#base)
      } else {
        // Another call took the key over: what it holds is not this call's to give back.
        this.#lose('complete')
        this.#settings.logger.debug({ keyHash: this.keyHash }, 'Idempotency lease was no longer held at release')
      }
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'release', error })
    }
  }

  stopHeartbeat(): void {
    this.#heartbeatEnded = true
    this.#heartbeat?.stop()
    this.#heartbeat = undefined
    clearTimeout(this.#hold)
    this.#hold = undefined
    this.#settings.live.delete(this)
  }

  // The service is destroyed: no heartbeat retries a pending completion, so its cut writes' late answers decide.
  shutdown(): void {
    this.stopHeartbeat()
    // A retry still out decides when it answers.
    if (this.#state === 'pending' && !this.#retrying) {
      void this.#loseUnlessLanded()
    }
  }

  // maxLockHold passed: renewals and completion retries stop.
  #holdExpired(): void {
    this.stopHeartbeat()
    this.#controller.abort(new ErrIdempotencyLeaseLost())

    // A retry still out decides when it answers.
    if (this.#state === 'pending' && !this.#retrying) {
      void this.#loseUnlessLanded()
    }
    // An open execution stays open: the lease now lapses, and its owner can complete until it is taken over.
  }

  // `afterTransaction`: whether this completion is written once a write inside the caller's transaction succeeded.
  // Only a failure is: a success is the transaction's to keep or roll back, and a rolled-back one runs again.
  async #complete(build: () => Write, transaction: unknown, afterTransaction: boolean): Promise<void> {
    // Checked and claimed with no await between, so two settles never both find the execution open: once a write in
    // flight ends, the check runs again.
    if (this.#writing !== undefined) {
      await this.#writing
      return this.#complete(build, transaction, afterTransaction)
    }

    if (this.#state !== 'open' && this.#state !== 'provisional') {
      throw new ErrIdempotencyLeaseLost()
    }

    const transactional = transaction !== undefined
    const from = this.#state
    if (from === 'provisional' && !transactional && !afterTransaction) {
      this.#state = 'settled'
      return
    }

    await this.#writeAlone(this.#built(build), transaction, from)
  }

  // Writes with `#writing` held, so a second settle waits for its outcome, and applies the answer before a waiting
  // settle runs. A write that fails leaves an open, non-transactional execution pending, for the heartbeat to retry or
  // a cut write's late answer to settle.
  async #writeAlone(write: Write, transaction: unknown, from: 'open' | 'provisional'): Promise<void> {
    let idle!: () => void
    this.#writing = new Promise<void>(resolve => {
      idle = resolve
    })
    let written: boolean
    try {
      written = await this.#write(write, transaction)
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'complete', error })
      if (from === 'open' && transaction === undefined) {
        this.#state = 'pending'
        if (this.#heartbeatEnded) {
          // No heartbeat is left to retry it: a cut write's own late answer decides.
          void this.#loseUnlessLanded()
        } else {
          this.#kept = write
          this.#settleIfLanded()
        }
      }

      throw error
    } finally {
      this.#writing = undefined
      idle()
    }

    this.#afterWrite(write, from, transaction !== undefined, written)
  }

  // What the store's answer to a completion means, from the state it was written in.
  #afterWrite(write: Write, from: 'open' | 'provisional', transactional: boolean, written: boolean): void {
    if (from === 'open') {
      if (written) {
        this.stopHeartbeat()
        this.#state = transactional ? 'provisional' : 'settled'
        this.#completed(write, transactional)
        return
      }

      this.#lose('complete')
      throw new ErrIdempotencyLeaseLost()
    }

    // Provisional: a write inside a caller's transaction already succeeded.
    if (transactional) {
      if (written) {
        this.#completed(write, true)
        return
      }

      this.#lose('complete')
      throw new ErrIdempotencyLeaseLost()
    }

    // The failure after the work: `true` means the transaction had rolled back and the failure stands; `false` means
    // the transaction's write committed, or the lease was taken over after a rollback.
    this.#state = 'settled'
    if (written) {
      this.#completed(write, false)
    }
  }

  #valueWrite(value: T): Write {
    return this.#bounded(this.#frame('value', this.#codec.encode(value)))
  }

  // The work ran: an outcome that cannot be built, whatever the codec or the failure threw, is stored as unavailable
  // rather than leaving the key locked.
  #built(build: () => Write): Write {
    try {
      return build()
    } catch (error) {
      const unavailable = this.#frame('unavailable', new Uint8Array(0))
      quietly(() =>
        this.#settings.logger.warn(
          { err: error, keyHash: this.keyHash },
          'Cannot store the idempotent outcome: it cannot be encoded; a duplicate will be refused',
        ),
      )
      return unavailable
    }
  }

  // Every stored outcome, a failure included, is bounded by maxOutcomeSize; a larger one is stored as unavailable.
  #bounded(write: Write): Write {
    if (write.bytes.byteLength <= this.#settings.options.maxOutcomeSize) {
      return write
    }

    this.#settings.logger.warn(
      { keyHash: this.keyHash, bytes: write.bytes.byteLength, maxOutcomeSize: this.#settings.options.maxOutcomeSize },
      'Cannot store the idempotent outcome: it is larger than maxOutcomeSize; a duplicate will be refused',
    )
    return this.#frame('unavailable', new Uint8Array(0))
  }

  #frame(kind: OutcomeKind, payload: Uint8Array): Write {
    return { kind, bytes: frame(kind, payload, this.keyHash, this.#settings.sealer) }
  }

  #write(write: Write, transaction: unknown): Promise<boolean> {
    if (transaction !== undefined) {
      return this.#call('complete', signal =>
        this.#settings.store.complete(this.#lease, write.bytes, this.#options.ttl, { transaction, signal }),
      )
    }

    let answered!: () => void
    const cut: CutWrite = {
      write,
      answer: 'waiting',
      answered: new Promise<void>(resolve => {
        answered = resolve
      }),
    }
    // The store can answer late before the timeout's rejection is handled: whichever comes first records the cut.
    const record = (): void => {
      if (!this.#cut.includes(cut)) {
        this.#cut.push(cut)
      }
    }

    return storeCall(
      'complete',
      this.#settings.options.storeTimeout,
      signal => this.#settings.store.complete(this.#lease, write.bytes, this.#options.ttl, { transaction, signal }),
      settled => {
        record()
        cut.answer = settled.status === 'fulfilled' && settled.value ? 'landed' : 'refused'
        answered()
        this.#settleIfLanded()
      },
    ).catch((error: unknown) => {
      if (error instanceof ErrIdempotencyStore && error.timedOut) {
        record()
      }

      throw error
    })
  }

  // A cut write the store took after all completes the record: a pending execution settles with it.
  #settleIfLanded(): boolean {
    const landed = this.#state === 'pending' ? this.#cut.find(cut => cut.answer === 'landed') : undefined
    if (landed === undefined) {
      return false
    }

    this.stopHeartbeat()
    this.#state = 'settled'
    this.#kept = undefined
    this.#completed(landed.write, false)
    return true
  }

  // The store answers `false` for a lease taken over, and also for a record this execution completed with a write
  // that was cut and landed: wait once, for up to storeTimeout, for every cut write still unanswered before calling
  // the lease lost.
  async #loseUnlessLanded(): Promise<void> {
    const waiting = this.#cut.filter(cut => cut.answer === 'waiting').map(cut => cut.answered)
    if (waiting.length > 0) {
      await storeCall('complete', this.#settings.options.storeTimeout, () => Promise.all(waiting)).catch(
        () => undefined,
      )
    }

    if (!this.#settleIfLanded() && this.#state === 'pending') {
      this.#lose('complete')
    }
  }

  #call<R>(operation: IdempotencyStoreOperation, call: (signal: AbortSignal) => Promise<R>): Promise<R> {
    return storeCall(operation, this.#settings.options.storeTimeout, call)
  }

  #completed(write: Write, transactional: boolean): void {
    this.#settings.emit('completed', {
      ...this.#base,
      outcome: write.kind,
      size: write.bytes.byteLength,
      transactional,
    })
  }

  #lose(phase: 'extend' | 'complete'): void {
    this.stopHeartbeat()
    this.#state = 'lost'
    this.#kept = undefined
    if (!this.#controller.signal.aborted) {
      this.#controller.abort(new ErrIdempotencyLeaseLost())
    }

    this.#settings.emit('lease-lost', { ...this.#base, phase })
  }

  // The heartbeat runs only while the execution is open, or pending with a kept write: every other state stops it.
  #beat(): Promise<boolean> {
    return this.#state === 'open' ? this.#beatOpen() : this.#beatPending()
  }

  async #beatOpen(): Promise<boolean> {
    // Renewed even while a completion is out: a slow write must not let the lease lapse under it.
    let extended: boolean
    try {
      extended = await this.#extend()
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'extend', error })
      return true
    }

    // A settle may have started or finished while the extend was out: its answer is about the lease it found. A
    // completion that failed meanwhile is pending, and the next beat retries it.
    if (this.#state !== 'open' || this.#writing !== undefined) {
      return this.#state === 'open' || this.#state === 'pending'
    }

    if (!extended) {
      this.#lose('extend')
      this.#settings.logger.warn({ keyHash: this.keyHash }, 'Idempotency lease was taken over while the work ran')
      return false
    }

    return true
  }

  async #beatPending(): Promise<boolean> {
    let extended: boolean | undefined
    try {
      extended = await this.#extend()
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'extend', error })
    }

    // A cut write that landed while the extend was out settled the record: the extend's `false` is about that.
    if (this.#state !== 'pending') {
      return false
    }

    if (extended === false) {
      await this.#loseUnlessLanded()
      return false
    }

    // Still pending, so the write is still kept.
    if (!this.#retrying) {
      this.#retry(this.#kept!)
    }

    return true
  }

  // The kept write, retried beside the heartbeat rather than awaited by it, so the renewals keep their cadence.
  #retry(kept: Write): void {
    this.#retrying = true
    void this.#write(kept, undefined).then(
      written => {
        this.#retrying = false
        if (this.#state !== 'pending') {
          return
        }

        if (written) {
          this.stopHeartbeat()
          this.#state = 'settled'
          this.#kept = undefined
          this.#completed(kept, false)
        } else {
          void this.#loseUnlessLanded()
        }
      },
      (error: unknown) => {
        this.#retrying = false
        this.#settings.emit('store-error', { ...this.#base, operation: 'complete', error })
        // No heartbeat is left to retry it again: a cut write's own late answer decides.
        if (this.#heartbeatEnded && this.#state === 'pending') {
          void this.#loseUnlessLanded()
        }
      },
    )
  }

  #extend(): Promise<boolean> {
    return this.#call('extend', signal => this.#settings.store.extend(this.#lease, this.#options.lockTTL, { signal }))
  }
}
