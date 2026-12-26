import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'

import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { ExecutionContext, token, type ContextStorage, type InjectionToken, type OnDestroy } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { frame, unframe, type OutcomeKind } from './_envelope.js'
import { fingerprintOf } from './_fingerprint.js'
import { startHeartbeat } from './_heartbeat.js'
import { assertKey, recordKey } from './_key.js'
import { storeCall } from './_store_call.js'
import { jsonCodec, type IdempotencyCodec } from './codec.js'
import { kIdempotentExecution } from './context.js'
import {
  ErrIdempotencyConfiguration,
  ErrIdempotencyInFlight,
  ErrIdempotencyKeyReused,
  ErrIdempotencyLeaseLost,
  ErrIdempotencyOutcomeUnavailable,
  ErrIdempotencyRecordUnreadable,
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
import { scopeParts } from './scope.js'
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
  /** How the outcome is turned into bytes. Default: {@link jsonCodec}. */
  codec?: IdempotencyCodec<T>
}

export interface IdempotentRunOptions<T = unknown> extends IdempotentCallOptions<T> {
  /**
   * Whether an outcome is stored: `error` describes what the call threw, and is `undefined` when it resolved
   * `value`. `false` releases the key, and the next call runs again. Default: always.
   *
   * Synchronous: do a lookup in the function, and read its result here. Not asked once a write inside a transaction
   * succeeded: that transaction decides.
   *
   * One that throws stores the outcome as unavailable: a duplicate is refused, never run again.
   */
  storeIf?: (error: IdempotentFailure | undefined, value: T | undefined) => boolean
}

export interface IdempotentCompleteOptions {
  /**
   * The transaction the record joins, in the form the store accepts, handed to it unchanged. The record then commits or
   * rolls back with it. A store that cannot join it rejects. Roll back when the call rejects, whatever the error.
   *
   * Once a write inside it succeeds, the transaction decides: a later `complete`, `completeWithoutOutcome` or
   * `release` without one changes nothing, `fail` without one rejects, and a rollback lets the lease lapse so a retry
   * runs again. To refuse retries after a rollback, call `fail` in a new transaction: the heartbeat has stopped, so do
   * it within `lockTTL` of the first write.
   */
  transaction?: unknown
}

/**
 * Where an execution stands. `open`: the lease is held and nothing is stored. `provisional`: a write inside a
 * caller's transaction succeeded, and the transaction decides whether it stands. `pending`: the store could not
 * take the completion; each heartbeat retries it, and once none is left a last write decides. `settled`: completed or
 * released. `lost`: the lease was taken over, or the completion never landed.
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
   * @throws `ErrIdempotencyStore` when the store did not take the write.
   *
   * With a `transaction`, the caller rolls it back on either.
   */
  complete(value: T, options?: IdempotentCompleteOptions): Promise<void>
  /**
   * Stores `error` as `{ name, message, code }`: a duplicate rejects with `ErrIdempotentOperationFailed`.
   *
   * @throws {@link ErrIdempotencyConfiguration} without a `transaction` once a write inside one succeeded: that
   * transaction decides, and nothing would be stored.
   * @throws The same errors as {@link complete}.
   */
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
 * - A transaction that rolls back after its `complete` undoes the record with it: once the lease lapses, a duplicate runs,
 *   also when the function given to `run` threw. Give an external effect a stable key.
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

  /** @throws {@link ErrIdempotencyConfiguration} for an option that cannot work. */
  constructor(
    store: IdempotencyStore,
    options?: Partial<IdempotencyOptions>,
    deps: { logger?: Logger; storage?: ContextStorage } = {},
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
   * stored, or the store could not take the outcome and no heartbeat was left to retry it: look up what the operation
   * did before running it again.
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
      if (execution.state === 'provisional') {
        await execution.release()
      } else if (execution.state === 'open') {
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

    // A write inside the caller's transaction succeeded: the transaction decides, and nothing is left to store.
    if (execution.state === 'provisional') {
      await execution.release()
    } else if (execution.state === 'open') {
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
    const { scope: givenScope, fingerprint: givenFingerprint } = options
    assertKey(key)
    const scope = givenScope === undefined ? [] : scopeParts(givenScope)
    const fingerprint = givenFingerprint === undefined ? '' : fingerprintOf(givenFingerprint)
    const keyHash = recordKey(scope, key)
    const { ttl } = resolveIdempotencyOptions({ ttl: options.ttl }, this.options)
    const codec = (options.codec ?? jsonCodec) as IdempotencyCodec<T>
    const base: IdempotencyEventBase = { key, keyHash, scope }
    const { emit } = this.#settings

    const owner = randomUUID()
    let found
    try {
      found = await storeCall(
        'acquire',
        this.options.storeTimeout,
        signal => this.#store.acquire({ key: keyHash, owner, fingerprint, lockTTL: this.options.lockTTL }, { signal }),
        // The claim was cut, and the store took the lease anyway: nobody holds it, so it is handed back.
        late => {
          if (late.state === 'acquired') {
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
      const execution = new Execution<T>(this.#settings, base, { key: keyHash, owner }, ttl, codec)
      return { state: 'acquired', execution }
    }

    // An empty fingerprint is one left out: it matches only a record stored without one.
    if (found.fingerprint !== fingerprint) {
      emit('rejected', { ...base, reason: 'key-reused' })
      throw new ErrIdempotencyKeyReused()
    }

    if (found.state === 'in-flight') {
      emit('rejected', { ...base, reason: 'in-flight' })
      throw new ErrIdempotencyInFlight(this.options.retryAfter)
    }

    const { kind, payload } = unframe(found.outcome)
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
   * Stops every heartbeat still running, and starts none for a claim that lands later. The leases lapse on their own.
   *
   * For a completion still pending, a retry already out, or else one last write, decides. It is best effort:
   * `lease-lost` can be reported for a record the store did take.
   */
  onDestroy(): void {
    this.#settings.destroyed = true
    // Each removes only itself, which a Set's iteration allows.
    for (const execution of this.#settings.live) {
      execution.shutdown()
    }
  }

  // Stores the outcome, or releases the key when `storeIf` answers false. A `storeIf` that throws, or a failure that
  // cannot be described, stores it as unavailable: the work ran, so a duplicate is refused rather than run again.
  async #keeps(execution: IdempotentExecution, storeIf: () => boolean, store: () => Promise<void>): Promise<void> {
    // Only `false` releases: whatever else a mistyped `storeIf` answers must never run the work again.
    let keep: unknown
    try {
      keep = storeIf()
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

    return keep === false ? execution.release() : store()
  }

  // The work is done by now: a settle that fails is logged, and the state table decides what a duplicate sees.
  async #settle(execution: IdempotentExecution, settle: () => Promise<void>): Promise<void> {
    try {
      await settle()
    } catch (error) {
      quietly(() =>
        this.#settings.logger.warn(
          { err: error, keyHash: execution.keyHash },
          'Cannot settle the idempotency record after the operation ended',
        ),
      )
    }
  }
}

/** The instance name an install carries when the application does not name one. Not exported from the barrel. */
export const DEFAULT_INSTANCE = 'default'

export type IIdempotencyService = IdempotencyService

/**
 * The key of an instance's service, the unnamed instance's when left out:
 * `@Injectable([IIdempotencyService('payments')])`, for an `IIdempotencyService` parameter.
 *
 * The unnamed instance is bound under {@link IdempotencyService}, so `IIdempotencyService()` is that class.
 */
export function IIdempotencyService(name: string = DEFAULT_INSTANCE): InjectionToken<IdempotencyService> {
  return name === DEFAULT_INSTANCE
    ? IdempotencyService
    : token<IdempotencyService>(Symbol.for(`@caffeinejs/idempotency:service:${name}`))
}

// The name an instance's feature is installed under, and its log records carry.
export function idempotencyFeatureName(instance: string): string {
  return instance === DEFAULT_INSTANCE ? 'idempotency' : `idempotency:${instance}`
}

// The fix for an instance that is not installed.
export function installSolution(instance: string): string {
  const name = instance === DEFAULT_INSTANCE ? '' : `'${instance}', `
  return `Install it on the application: ".install(Idempotency(${name}i => i.store(...)))"`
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

  readonly #settings: Settings
  readonly #base: IdempotencyEventBase
  readonly #lease: IdempotencyLease
  readonly #ttl: Duration
  readonly #codec: IdempotencyCodec<T>
  readonly #controller = new AbortController()

  constructor(
    settings: Settings,
    base: IdempotencyEventBase,
    lease: IdempotencyLease,
    ttl: Duration,
    codec: IdempotencyCodec<T>,
  ) {
    this.key = base.key
    this.keyHash = base.keyHash
    this.#settings = settings
    this.#base = base
    this.#lease = lease
    this.#ttl = ttl
    this.#codec = codec

    if (settings.destroyed) {
      this.#heartbeatEnded = true
      return
    }

    settings.live.add(this)
    this.#heartbeat = startHeartbeat(settings.options.lockTTL / 3, () => this.#beat())
    this.#hold = setTimeout(() => this.#holdExpired(), Math.ceil(settings.options.maxLockHold))
    this.#hold.unref()
  }

  get state(): IdempotentExecutionState {
    return this.#state
  }

  get signal(): AbortSignal {
    return this.#controller.signal
  }

  complete(value: T, options?: IdempotentCompleteOptions): Promise<void> {
    return this.#complete(() => this.#valueWrite(value), options?.transaction)
  }

  async fail(error: unknown, options?: IdempotentCompleteOptions): Promise<void> {
    // Checked and claimed with no await between, as in `release()`: once a write in flight ends, the check runs again.
    if (this.#writing !== undefined) {
      await this.#writing
      return this.fail(error, options)
    }

    // Resolved, it would promise that retries are refused while nothing was stored.
    if (this.#state === 'provisional' && options?.transaction === undefined) {
      throw new ErrIdempotencyConfiguration(
        errMessage(
          'Cannot store the failure: a write inside a transaction already succeeded, and that transaction decides',
        )
          .solutions('Pass a new transaction after the rollback, such as execution.fail(error, { transaction })')
          .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
          .build(),
      )
    }

    return this.#complete(
      () => this.#bounded(this.#frame('error', encoder.encode(JSON.stringify(failureOf(error))))),
      options?.transaction,
    )
  }

  completeWithoutOutcome(options?: IdempotentCompleteOptions): Promise<void> {
    return this.#complete(() => this.#frame('unavailable', new Uint8Array(0)), options?.transaction)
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

  // The service is destroyed: no heartbeat retries a pending completion, so one last write decides.
  shutdown(): void {
    this.stopHeartbeat()
    // A retry still out decides when it answers.
    if (this.#state === 'pending' && !this.#retrying) {
      void this.#retry()
    }
  }

  // maxLockHold passed: renewals and completion retries stop.
  #holdExpired(): void {
    this.stopHeartbeat()
    this.#controller.abort(new ErrIdempotencyLeaseLost())

    // A retry still out decides when it answers.
    if (this.#state === 'pending' && !this.#retrying) {
      void this.#retry()
    }
    // An open execution stays open: the lease now lapses, and its owner can complete until it is taken over.
  }

  async #complete(build: () => Write, transaction: unknown): Promise<void> {
    // Checked and claimed with no await between, so two settles never both find the execution open: once a write in
    // flight ends, the check runs again.
    if (this.#writing !== undefined) {
      await this.#writing
      return this.#complete(build, transaction)
    }

    if (this.#state !== 'open' && this.#state !== 'provisional') {
      throw new ErrIdempotencyLeaseLost()
    }

    // A write inside the caller's transaction succeeded: the transaction decides.
    if (this.#state === 'provisional' && transaction === undefined) {
      this.#state = 'settled'
      return
    }

    await this.#writeAlone(this.#built(build), transaction)
  }

  // Writes with `#writing` held, so a second settle waits for its outcome, and applies the answer before a waiting
  // settle runs. A write that fails outside a transaction leaves the execution pending, for the heartbeat to retry, or,
  // once none is left, for one last write to decide.
  async #writeAlone(write: Write, transaction: unknown): Promise<void> {
    let idle!: () => void
    this.#writing = new Promise<void>(resolve => {
      idle = resolve
    })
    let written: boolean
    try {
      written = await this.#write(write, transaction)
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'complete', error })
      if (transaction !== undefined) {
        throw error
      }

      this.#state = 'pending'
      this.#kept = write
      if (this.#heartbeatEnded) {
        await this.#retry()
        // The getter: `#state` is still narrowed to 'pending' here.
        if (this.state === 'settled') {
          return
        }
      }

      throw error
    } finally {
      this.#writing = undefined
      idle()
    }

    this.#afterWrite(write, transaction !== undefined, written)
  }

  // What the store's answer to a completion means.
  #afterWrite(write: Write, transactional: boolean, written: boolean): void {
    if (!written) {
      this.#lose('complete')
      throw new ErrIdempotencyLeaseLost()
    }

    this.stopHeartbeat()
    this.#state = transactional ? 'provisional' : 'settled'
    this.#completed(write, transactional)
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
    return { kind, bytes: frame(kind, payload) }
  }

  #write(write: Write, transaction: unknown): Promise<boolean> {
    return this.#call('complete', signal =>
      this.#settings.store.complete(this.#lease, write.bytes, this.#ttl, { transaction, signal }),
    )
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
    // The answer is left unread: `false` is a lease taken over, or this execution's own write that landed. The retry
    // tells the two apart.
    try {
      await this.#extend()
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'extend', error })
    }

    if (this.#state !== 'pending') {
      return false
    }

    if (!this.#retrying) {
      // Beside the heartbeat rather than awaited by it, so the renewals keep their cadence.
      void this.#retry()
    }

    return true
  }

  // Writes the kept completion again. `true` also means an earlier write landed whose answer never came. Never rejects.
  async #retry(): Promise<void> {
    // Pending, so the write is kept.
    const kept = this.#kept!
    this.#retrying = true
    let written: boolean
    try {
      written = await this.#write(kept, undefined)
    } catch (error) {
      this.#settings.emit('store-error', { ...this.#base, operation: 'complete', error })
      if (!this.#heartbeatEnded) {
        return
      }

      // No heartbeat is left to try again.
      written = false
    } finally {
      this.#retrying = false
    }

    if (!written) {
      this.#lose('complete')
      return
    }

    this.stopHeartbeat()
    this.#state = 'settled'
    this.#kept = undefined
    this.#completed(kept, false)
  }

  #extend(): Promise<boolean> {
    return this.#call('extend', signal =>
      this.#settings.store.extend(this.#lease, this.#settings.options.lockTTL, { signal }),
    )
  }
}
