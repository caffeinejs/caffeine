import { EventEmitter, captureRejectionSymbol } from 'node:events'

import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import type { ByteSize } from '@caffeinejs/std/bytes'

import type { IdempotencyStoreOperation } from './errors.js'

/** What every event carries. `keyHash` is the record key, safe to log; `key` is the caller's key as given. */
export interface IdempotencyEventBase {
  readonly key: string
  readonly keyHash: string
  readonly scope: readonly string[]
}

/** The events an idempotency service emits, by name. */
export interface IdempotencyEventMap {
  acquired: [IdempotencyEventBase]
  replayed: [IdempotencyEventBase & { readonly outcome: 'value' | 'error' | 'unavailable' }]
  rejected: [IdempotencyEventBase & { readonly reason: 'in-flight' | 'key-reused' }]
  completed: [
    IdempotencyEventBase & {
      readonly outcome: 'value' | 'error' | 'unavailable'
      readonly size: ByteSize
      /** Whether the write was made inside a caller's transaction, which may still roll it back. */
      readonly transactional: boolean
    },
  ]
  released: [IdempotencyEventBase]
  'lease-lost': [IdempotencyEventBase & { readonly phase: 'extend' | 'complete' }]
  'store-error': [IdempotencyEventBase & { readonly operation: IdempotencyStoreOperation; readonly error: unknown }]
}

/**
 * The `node:diagnostics_channel` name of each event. Each publishes the same payload the emitter does; a channel is
 * process-wide, so it carries the events of every service.
 */
export const IDEMPOTENCY_CHANNELS: { readonly [E in keyof IdempotencyEventMap]: `caffeinejs:idempotency:${E}` } = {
  acquired: 'caffeinejs:idempotency:acquired',
  replayed: 'caffeinejs:idempotency:replayed',
  rejected: 'caffeinejs:idempotency:rejected',
  completed: 'caffeinejs:idempotency:completed',
  released: 'caffeinejs:idempotency:released',
  'lease-lost': 'caffeinejs:idempotency:lease-lost',
  'store-error': 'caffeinejs:idempotency:store-error',
}

/**
 * What one idempotency service did, as a typed `EventEmitter`. Read it from `IdempotencyService.events`.
 *
 * Listeners run synchronously. A listener that throws, or returns a promise that rejects, never fails an
 * operation: the first failure of each event is logged on the service's logger and the rest are dropped. There is
 * no `error` event.
 */
export class IdempotencyEvents extends EventEmitter<IdempotencyEventMap> {
  readonly #log: Logger
  readonly #reported = new Set<string>()

  constructor(log: Logger = newNoopLogger()) {
    super({ captureRejections: true })
    this.#log = log
  }

  // Guarded here, so a throwing listener never reaches the operation that emitted.
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    try {
      return (super.emit as (event: string | symbol, ...args: unknown[]) => boolean)(event, ...args)
    } catch (error) {
      this.#report(event, error)
      return true
    }
  }

  override [captureRejectionSymbol](error: Error, event: string | symbol): void {
    this.#report(event, error)
  }

  #report(event: string | symbol, error: unknown): void {
    const name = String(event)
    if (this.#reported.has(name)) {
      return
    }

    this.#reported.add(name)
    this.#log.warn(
      { err: error, event: name },
      `Idempotency event listener for "${name}" threw; further throws from "${name}" are suppressed`,
    )
  }
}
