import {
  $aop,
  type Annotation,
  type AnyClass,
  createAnnotation,
  type JoinPoint,
  type MethodAspect,
  type NamedToken,
  type Pointcut,
  reflect,
  token,
} from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { IdempotencyCodec } from '../codec.js'
import { ErrIdempotencyConfiguration } from '../errors.js'
import { DEFAULT_INSTANCE, IdempotencyService, installSolution, type IdempotentRunOptions } from '../idempotency.js'
import type { IdempotentTimings } from '../options.js'
import { scopeParts } from '../scope.js'

/** What `@Idempotent` takes. `A` is the method's leading parameters the callbacks read; `R` what it resolves. */
export interface IdempotentOptions<A extends unknown[] = never[], R = unknown> extends IdempotentTimings {
  /**
   * The key of one call, from the method's leading arguments: it may declare fewer parameters than the method.
   * Synchronous: a promise is refused.
   */
  key: (...args: A) => string
  /**
   * Names the operation in the record key. Keep it across deployments and class renames: a retry that reaches code
   * under another name runs the operation again.
   */
  name: string
  scope?: (...args: A) => string | readonly string[]
  /**
   * What must match between two calls with one key, by default every argument but an `AbortSignal`. `false` leaves the
   * key alone to decide; a value holds plain fields, never a `FormData`, a `Blob` or a promise.
   */
  fingerprint?: ((...args: A) => unknown) | false
  storeIf?: NonNullable<IdempotentRunOptions<R>['storeIf']>
  codec?: IdempotencyCodec<R>
  /** The instance whose service runs the method, as named in `Idempotency(name, ...)`. Defaults to the unnamed one. */
  instance?: string
}

// `A` and `R` come from the options, where the callbacks are written. The method is checked against them when the
// decorator is applied: its parameters must start with `A` (`P`), and it must resolve `R`, as a public instance method.
type IdempotentDecorator<A extends unknown[], R> = <This, P extends [...A, ...unknown[]]>(
  target: (this: This, ...args: P) => Promise<R>,
  context: ClassMethodDecoratorContext<This, (this: This, ...args: P) => Promise<R>> & {
    readonly static: false
    readonly private: false
  },
) => void

// What the annotation stores and the aspect reads back.
type StoredIdempotentOptions = IdempotentOptions<unknown[], unknown>

/**
 * Claims a key for each call, so a later call with it gets the stored outcome. A retry policy runs the method again
 * within the call: send a payment provider the `keyHash` of `IdempotencyContext.execution`, the same on every attempt.
 *
 * @example
 * ```ts
 * @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
 * async charge(orderID: string, amount: number): Promise<Receipt> { ... }
 * ```
 * @throws {@link ErrIdempotencyConfiguration} when `key` is not a function or `name` is missing.
 * @throws `ErrInvalidDecorator` on a static or a `#`-private method.
 */
export const Idempotent = createAnnotation.on('method')(
  (options: StoredIdempotentOptions): StoredIdempotentOptions => checked(options),
  { static: false, private: false },
) as unknown as (<A extends unknown[], R = unknown>(options: IdempotentOptions<A, R>) => IdempotentDecorator<A, R>) &
  Annotation<StoredIdempotentOptions, 'method'>

function checked(options: StoredIdempotentOptions): StoredIdempotentOptions {
  if (typeof options?.key !== 'function') {
    throw new ErrIdempotencyConfiguration(
      errMessage("Cannot apply @Idempotent: key must be a function of the method's arguments")
        .solutions('Pass key: (orderID: string) => orderID, reading the arguments the method is called with')
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  if (typeof options.name !== 'string' || options.name === '') {
    throw new ErrIdempotencyConfiguration(
      errMessage('Cannot apply @Idempotent: name must name the operation, and the record key is scoped by it')
        .solutions("Pass name: 'payments.refund', and keep the name across deployments and class renames")
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  return options
}

/** The name the aspect of an installed instance answers to. */
export function idempotentAspectName(instance: string): NamedToken<IdempotentAspect> {
  return token<IdempotentAspect>(Symbol.for(`@caffeinejs/idempotency:aspect:${instance}`))
}

/**
 * Selects the methods that run on `instance`, and refuses a class with a method of an instance that is not installed.
 */
export function idempotentPointcut(instance: string, isInstalled: (instance: string) => boolean): Pointcut {
  const instanceOf = (options: StoredIdempotentOptions): string => options.instance ?? DEFAULT_INSTANCE

  const selected = $aop.pointcut(
    (_descriptor, cls) => {
      const methods = [...reflect.members(cls, Idempotent)]
      for (const [member, options] of methods) {
        // No aspect would weave it, and it would run unprotected.
        if (!isInstalled(instanceOf(options))) {
          throw notInstalled(`${cls.name}.${String(member)}`, instanceOf(options))
        }
      }

      return methods.some(([, options]) => instanceOf(options) === instance)
    },
    (member, _descriptor, cls) => {
      const options = reflect.effective(cls, Idempotent, member)
      return options !== undefined && instanceOf(options) === instance
    },
  )
  return { ...selected, annotations: [Idempotent] }
}

function notInstalled(method: string, instance: string): ErrIdempotencyConfiguration {
  return new ErrIdempotencyConfiguration(
    errMessage(`Cannot protect "${method}": no idempotency instance named "${instance}" is installed`)
      .solutions(installSolution(instance), 'Or name an installed instance in the instance option of @Idempotent')
      .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
      .build(),
  )
}

// What must match between two calls with one key: `undefined` leaves it to the key alone. Called on `options`, so a
// fingerprint written as a method reads its own object.
function callFingerprint(options: StoredIdempotentOptions, args: unknown[]): unknown {
  if (options.fingerprint === false) {
    return undefined
  }

  return options.fingerprint === undefined
    ? args.filter(arg => !(arg instanceof AbortSignal))
    : options.fingerprint(...args)
}

// The scope parts beside the operation's name. A scope function that returns nothing is refused, never read as no scope.
function callScope(options: StoredIdempotentOptions, args: unknown[]): readonly string[] {
  return options.scope === undefined ? [] : scopeParts(options.scope(...args), options.name)
}

// A Promise, or another thenable such as a query builder.
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

/** Where the aspect sits among aspects: outside resilience's (`0`), so every retry of one call runs under one lease. */
export const IDEMPOTENT_ASPECT_ORDER = -1

interface Plan {
  readonly options: StoredIdempotentOptions
  readonly name: string
}

/** Runs each `@Idempotent` method through {@link IdempotencyService.run}. */
export class IdempotentAspect implements MethodAspect {
  readonly #service: IdempotencyService
  readonly #plans = new WeakMap<AnyClass, Map<string | symbol, Plan>>()

  constructor(service: IdempotencyService) {
    this.#service = service
  }

  async around(jp: JoinPoint): Promise<unknown> {
    const { options, name } = this.#plan(jp.ctor as AnyClass, jp.methodName)
    const args = jp.args
    const key = options.key(...args)
    const scope = [name, ...callScope(options, args)]
    const given = callFingerprint(options, args)
    const result = await this.#service.run(key, () => jp.proceed(...jp.args) as Promise<unknown>, {
      scope,
      // Awaited only when it must be: a synchronous one is hashed before the caller can change an argument.
      fingerprint: isThenable(given) ? await given : given,
      ttl: options.ttl,
      lockTTL: options.lockTTL,
      maxLockHold: options.maxLockHold,
      retryAfter: options.retryAfter,
      storeIf: options.storeIf,
      codec: options.codec,
    })

    return result.value
  }

  #plan(cls: AnyClass, member: string | symbol): Plan {
    let plans = this.#plans.get(cls)
    if (plans === undefined) {
      plans = new Map()
      this.#plans.set(cls, plans)
    }

    let plan = plans.get(member)
    if (plan === undefined) {
      const options = reflect.effective(cls, Idempotent, member)!
      plan = { options, name: options.name }
      plans.set(member, plan)
    }

    return plan
  }
}
