import type { EventEmitter } from 'node:events'

import { FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { Logger, newNoopLogger } from '@caffeinejs/application/logger'
import {
  $aop,
  $i,
  ContextStorage,
  isValidKey,
  Scopes,
  token,
  type InjectionResult,
  type InjectionToken,
} from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { IDEMPOTENT_ASPECT_ORDER, Idempotent, IdempotentAspect } from './aop/aop.js'
import { IdempotencyContext } from './context.js'
import { ErrIdempotencyConfiguration } from './errors.js'
import type { IdempotencyEventMap } from './events.js'
import { IdempotencyService } from './idempotency.js'
import { DEFAULT_IDEMPOTENCY_OPTIONS, resolveIdempotencyOptions, type IdempotencyConfig } from './options.js'
import { idempotencyRouteRequirement } from './route_requirement.js'
import type { IdempotencyStore } from './store.js'

type Listener = (...args: unknown[]) => void

/**
 * Fluent configuration of the idempotency feature.
 *
 * The store is the one thing with no default. Every setter beats what {@link config} hands over.
 */
export class IdempotencyBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'idempotency'

  #store: IdempotencyStore | InjectionToken<IdempotencyStore> | undefined
  #config: Partial<IdempotencyConfig> | undefined
  #ttl: Duration | undefined
  #lockTTL: Duration | undefined
  #maxLockHold: Duration | undefined
  #retryAfter: Duration | undefined
  #storeTimeout: Duration | undefined
  #maxOutcomeSize: ByteSize | undefined
  #logger: Logger | false | undefined
  readonly #listeners: Array<[event: keyof IdempotencyEventMap, listener: Listener]> = []

  /**
   * Where records live, as an instance or as a key to resolve it from the container.
   *
   * There is no default.
   */
  store(store: IdempotencyStore | InjectionToken<IdempotencyStore>): this {
    this.#store = store
    return this
  }

  /**
   * Reads the settings from a node of the configuration tree, such as `config.app.idempotency`. Every other method
   * on this builder wins over what it carries.
   */
  config(config: Partial<IdempotencyConfig>): this {
    this.#config = config
    return this
  }

  /** How long a completed record is replayed. */
  ttl(ttl: Duration): this {
    this.#ttl = ttl
    return this
  }

  /** How long a lease lasts once it stops being renewed. Renewed every third of it while the work runs. */
  lockTTL(lockTTL: Duration): this {
    this.#lockTTL = lockTTL
    return this
  }

  /** How long after the claim renewals, and completion retries, stop. */
  maxLockHold(hold: Duration): this {
    this.#maxLockHold = hold
    return this
  }

  /** The wait a duplicate refused while in flight is told to take. */
  retryAfter(retryAfter: Duration): this {
    this.#retryAfter = retryAfter
    return this
  }

  /** The bound on each store call. Below a third of `lockTTL`, so a renewal always lands before the lease lapses. */
  storeTimeout(timeout: Duration): this {
    this.#storeTimeout = timeout
    return this
  }

  /** Larger outcomes are not stored, and a duplicate is told so. */
  maxOutcomeSize(size: ByteSize): this {
    this.#maxOutcomeSize = size
    return this
  }

  /** The logger the service writes to, or `false` to write none. Default: the application logger's child `idempotency`. */
  logger(logger: Logger | false): this {
    this.#logger = logger
    return this
  }

  /** Adds a listener to {@link IdempotencyService.events} as soon as the service exists. Each call adds one more. */
  on<E extends keyof IdempotencyEventMap>(event: E, listener: (...args: IdempotencyEventMap[E]) => void): this {
    this.#listeners.push([event, listener as Listener])
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const store = this.#store
    if (store === undefined) {
      throw new ErrIdempotencyConfiguration(
        errMessage('Cannot install idempotency without a store')
          .solutions(
            'Pass any IdempotencyStore with .store(...), such as new PostgresIdempotencyStore(pool) from @caffeinejs/idempotency/store/postgres',
            'Or bind your own and pass its key, for example .store(IdempotencyStore)',
          )
          .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
          .build(),
      )
    }

    const options = resolveIdempotencyOptions(
      {
        ttl: this.#ttl ?? this.#config?.ttl,
        lockTTL: this.#lockTTL ?? this.#config?.lockTtl,
        maxLockHold: this.#maxLockHold ?? this.#config?.maxLockHold,
        retryAfter: this.#retryAfter ?? this.#config?.retryAfter,
        storeTimeout: this.#storeTimeout ?? this.#config?.storeTimeout,
        maxOutcomeSize: this.#maxOutcomeSize ?? this.#config?.maxOutcomeSize,
      },
      DEFAULT_IDEMPOTENCY_OPTIONS,
    )

    const logger = this.#logger
    const listeners = [...this.#listeners]
    // A store is always an object; every valid key is a class, a `DeferredCtor`, or a branded string or symbol.
    const source: InjectionResult<IdempotencyStore | undefined> = isValidKey(store)
      ? $i.optional(store)
      : $i.just(store)

    kit.container.bind(IdempotencyService, t =>
      t
        .toFunction(
          (resolved, appLogger, storage) => {
            const service = new IdempotencyService(requireStore(resolved), options, {
              logger: resolveLogger(logger, appLogger),
              storage,
            })

            for (const [event, listener] of listeners) {
              ;(service.events as EventEmitter).on(event, listener)
            }

            return service
          },
          [source, Logger, $i.optional(ContextStorage)],
        )
        .lifetime(Scopes.SINGLETON),
    )
    kit.container.bind(IdempotencyContext, t => t.toSelf([$i.optional(ContextStorage)]).lifetime(Scopes.SINGLETON))
    kit.container.aspect(IdempotentAspect, s =>
      s.toSelf([IdempotencyService]).pointcuts($aop.annotatedWith(Idempotent)).order(IDEMPOTENT_ASPECT_ORDER),
    )
    // Read by http's start-up check under the name it registers, which this binding spells without importing http.
    kit.container.bind(kIdempotencyRouteRequirement, t =>
      t.toValue(idempotencyRouteRequirement).names(kRouteRequirements),
    )
  }
}

const kIdempotencyRouteRequirement = token<typeof idempotencyRouteRequirement>(
  Symbol('@caffeinejs/idempotency:route-requirement'),
)
const kRouteRequirements = Symbol.for('@caffeinejs/http:route-requirements')

// Called by the binding's function, so it is handed the logger the application settled on during `bootstrap()`.
function resolveLogger(logger: Logger | false | undefined, appLogger: Logger): Logger {
  if (logger === false) {
    return newNoopLogger()
  }

  return logger ?? appLogger.child({ name: 'idempotency' })
}

function requireStore(store: IdempotencyStore | undefined): IdempotencyStore {
  if (store === undefined) {
    throw new ErrIdempotencyConfiguration(
      errMessage('Cannot install idempotency: no binding registered for the given store key')
        .solutions('Bind the store before the feature configures', 'Or pass the instance itself to .store(...)')
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  return store
}
