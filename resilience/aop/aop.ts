import {
  $aop,
  type AnyClass,
  type BindingDescriptor,
  type ContextStorage,
  ExecutionContext,
  type JoinPoint,
  type MethodAspect,
  type Pointcut,
  reflect,
} from '@caffeinejs/di'
import { formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { compose, lift, signalIndex, withSignal } from '../compose.js'
import { described, ErrInvalidOption } from '../errors.js'
import { fallback } from '../fallback/fallback.js'
import type { CallContext, Operation, PolicyLike } from '../policy.js'
import { ANNOTATIONS, Fallback } from './annotations.js'
import { Attempt, kResilienceAttempt } from './context.js'
import { kAddFallback, labelOf, type ResilienceKind, type ResilienceRegistry } from './registry.js'
import { checkClassPresets, stagesOf, woven, wovenMembers } from './stages.js'
import { ENTRYPOINT_LABELS, type ResilienceTransport } from './transport.js'

type Member = string | symbol

// One call of an annotated method: its join point, the frame it was made in, where the caller's signal sits in its
// arguments (-1 for none), and how many attempts it has started. It is the input every policy hands through.
interface Call {
  readonly jp: JoinPoint
  readonly frame: ExecutionContext | undefined
  readonly signalAt: number
  attempt: number
}

// The instance of each kind a method names.
type Stage<K extends ResilienceKind> = ReturnType<ResilienceRegistry[K]>
type Stages = { readonly [K in ResilienceKind]: Stage<K> | undefined }

// Outermost first. The bulkhead sits inside the time limiter, so a call that timed out keeps its slot until it ends.
const ORDER: readonly ResilienceKind[] = ['retry', 'circuitBreaker', 'rateLimiter', 'timeLimiter', 'bulkhead']

function orderError(reason: string): ErrInvalidOption {
  const kinds = ORDER.map(kind => `"${kind}"`).join(', ')
  return new ErrInvalidOption(
    errMessage(`Cannot order the resilience policies: ${reason}`)
      .solutions(`List each of ${kinds} once, outermost first`)
      .reference('@caffeinejs/resilience', ErrInvalidOption)
      .build(),
  )
}

function checkedOrder(order: readonly ResilienceKind[]): readonly ResilienceKind[] {
  if (!Array.isArray(order)) {
    throw orderError(`order must be an array, got ${described(order)}`)
  }

  const seen = new Set<unknown>()
  for (const kind of order as readonly unknown[]) {
    if (kind === 'fallback') {
      throw orderError('order names "fallback", which is always outermost')
    }
    if (!ORDER.includes(kind as ResilienceKind)) {
      const named = typeof kind === 'string' ? `"${kind}"` : described(kind)
      throw orderError(`order names ${named}, which is not a policy kind`)
    }
    if (seen.has(kind)) {
      throw orderError(`order names "${String(kind)}" twice`)
    }
    seen.add(kind)
  }

  const missing = ORDER.find(kind => !seen.has(kind))
  if (missing !== undefined) {
    throw orderError(`order leaves out "${missing}"`)
  }
  return [...order]
}

/** Where the resilience aspect sits among aspects: outside every aspect with a positive order or none. */
export const RESILIENCE_ASPECT_ORDER = 0

/**
 * Every method a resilience annotation covers. A request entrypoint, such as a controller, is selected only by the class
 * its binding names.
 */
export function resiliencePointcut(registry: ResilienceRegistry, order: readonly ResilienceKind[] = ORDER): Pointcut {
  const selected = $aop.pointcut(
    (descriptor, cls) => {
      if (!isChecked(descriptor, cls)) {
        return false
      }
      // Start-up checks the class a binding names. What a function or a value supplies tells its own only now.
      if (cls !== namedBy(descriptor)) {
        checkClass(cls, registry, checkedOrder(order))
      }
      return wovenMembers(cls).size > 0
    },
    (member, _descriptor, cls) => woven(cls, member),
  )
  return { ...selected, annotations: [...ANNOTATIONS.keys()] }
}

function namedBy({ key, binding }: BindingDescriptor): unknown {
  return binding.type ?? key
}

// Start-up checks a request entrypoint by the class its binding names. An instance of another one is left unwoven.
function isChecked(descriptor: BindingDescriptor, cls: AnyClass): boolean {
  return cls === namedBy(descriptor) || !descriptor.binding.labels.some(label => ENTRYPOINT_LABELS.includes(label))
}

// What one method runs through, built once, the first time it is needed. The call is the input.
type Plan = Operation<unknown, Call>

// The plans of one class's methods and, for an entrypoint, how the transport that claims it tells client errors apart.
interface Plans {
  readonly methods: Map<Member, Plan>
  isClientError: ((error: unknown) => boolean) | undefined
}

/**
 * Runs each annotated method through its policies: the fallback outermost, then the others in one order, whatever the
 * order of the decorators.
 */
export class ResilienceAspect implements MethodAspect {
  readonly #registry: ResilienceRegistry
  readonly #order: readonly ResilienceKind[]
  readonly #storage: ContextStorage | undefined
  readonly #plans = new WeakMap<AnyClass, Plans>()

  /**
   * `order` lists the policy kinds outermost first, each once; with `storage`, each attempt runs in a frame of it,
   * where a `ResilienceContext` reads it.
   *
   * @throws {@link ErrInvalidOption} when `order` leaves a kind out, names one twice or names anything else.
   */
  constructor(registry: ResilienceRegistry, order?: readonly ResilienceKind[], storage?: ContextStorage) {
    this.#registry = registry
    this.#order = checkedOrder(order ?? ORDER)
    this.#storage = storage
  }

  /**
   * Builds the plan of every annotated method of `cls`.
   *
   * @param transport - The one that claims `cls` as an entrypoint, which tells its client errors apart.
   * @throws {@link ErrInvalidOption} when an annotation of `cls` cannot be woven.
   */
  prepare(cls: AnyClass, transport?: ResilienceTransport): void {
    const plans = this.#plansOf(cls)
    if (transport !== undefined) {
      plans.isClientError = error => transport.isClientError(error)
    }

    checkAnnotations(cls, this.#registry)
    for (const member of wovenMembers(cls)) {
      this.#plan(cls, plans, member)
    }
  }

  around(jp: JoinPoint): unknown {
    const cls = jp.ctor as AnyClass
    const plans = this.#plansOf(cls)
    let plan: Plan
    try {
      plan = this.#plan(cls, plans, jp.methodName)
    } catch (error) {
      // The method returns a promise, so a plan that cannot be built rejects it rather than throwing.
      return Promise.reject(error)
    }

    // The caller's frame, read now: a bulkhead or a rate limiter may run the attempt later, from another call's
    // continuation, and the attempt must still see its own caller's request.
    const frame = this.#storage?.getStore()
    const signalAt = signalIndex(jp.args)
    // Never `args[-1]`: reading a negative index leaves the fast element path and slows every call. A method given no
    // signal runs under the attempt it is called from, so a deadline set above still reaches the code below it.
    const signal = (signalAt === -1 ? frame?.get(kResilienceAttempt)?.signal : jp.args[signalAt]) as
      | AbortSignal
      | undefined
    if (signal !== undefined && signal.aborted) {
      return Promise.reject(signal.reason)
    }
    return plan({ signal, isClientError: plans.isClientError }, { jp, frame, signalAt, attempt: 0 })
  }

  #plansOf(cls: AnyClass): Plans {
    let plans = this.#plans.get(cls)
    if (plans === undefined) {
      plans = { methods: new Map(), isClientError: undefined }
      this.#plans.set(cls, plans)
    }
    return plans
  }

  #plan(cls: AnyClass, plans: Plans, member: Member): Plan {
    let plan = plans.methods.get(member)
    if (plan === undefined) {
      plan = this.#build(cls, member)
      plans.methods.set(member, plan)
    }
    return plan
  }

  #build(cls: AnyClass, member: Member): Plan {
    const stages = checkedStages(cls, member, this.#registry, this.#order)
    const policies = this.#order
      .map((kind): PolicyLike | undefined => stages[kind])
      .filter((policy): policy is PolicyLike => policy !== undefined)

    const storage = this.#storage
    // Calls the method with the attempt's signal in the caller's place. Each attempt gets a copy of the arguments: an
    // aspect inside may rewrite its own, and the next attempt must start from the caller's.
    const proceed = (ctx: CallContext, call: Call): Promise<unknown> =>
      call.jp.proceed(...withSignal(call.jp.args, ctx.signal, call.signalAt)) as Promise<unknown>

    const method =
      storage === undefined
        ? lift<unknown, Call>(proceed)
        : lift<unknown, Call>((ctx, call) => {
            call.attempt++
            return storage.run(
              (call.frame ?? ExecutionContext.ROOT).with(kResilienceAttempt, new Attempt(ctx.signal, call.attempt)),
              () => proceed(ctx, call),
            )
          })
    const recovery = reflect.effective(cls, Fallback, member)
    if (recovery === undefined) {
      return compose(...policies)(method)
    }

    const answer = fallback(
      (error, call) => {
        const { target, args } = (call as Call).jp
        return (target as Record<Member, (...args: unknown[]) => unknown>)[recovery.method]!(error, ...args)
      },
      { name: `${cls.name}.${String(member)}`, on: recovery.on },
    )
    this.#registry[kAddFallback](answer)
    return compose(answer, ...policies)(method)
  }
}

// Refuses what cannot be woven in a class, and registers nothing.
function checkClass(cls: AnyClass, registry: ResilienceRegistry, order: readonly ResilienceKind[]): void {
  checkAnnotations(cls, registry)
  for (const member of wovenMembers(cls)) {
    checkedStages(cls, member, registry, order)
  }
}

function checkAnnotations(cls: AnyClass, registry: ResilienceRegistry): void {
  // The decorators refuse a static or a private method themselves: these catch an annotation written past them, with
  // `reflect.set`.
  for (const [annotation, decorator] of ANNOTATIONS) {
    const member = reflect.members(cls, annotation, { static: true }).keys().next().value
    if (member !== undefined) {
      throw new ErrInvalidOption(
        errMessage(
          `Cannot weave "${cls.name}.${String(member)}": @${decorator} is on a static method, which is never woven`,
        )
          .solutions(`Move @${decorator} to an instance method of "${cls.name}"`)
          .reference('@caffeinejs/resilience', ErrInvalidOption)
          .build(),
      )
    }
  }

  for (const [annotation, decorator] of ANNOTATIONS) {
    for (const member of reflect.members(cls, annotation).keys()) {
      // A private method is called by name inside its class, never through a property a weave could replace.
      if (typeof (cls.prototype as Record<Member, unknown>)[member] !== 'function') {
        throw new ErrInvalidOption(
          errMessage(
            `Cannot weave "${cls.name}.${String(member)}": @${decorator} is on a private method, which is never woven`,
          )
            .solutions(`Make "${String(member)}" a public method of "${cls.name}"`)
            .reference('@caffeinejs/resilience', ErrInvalidOption)
            .build(),
        )
      }
    }
  }

  checkClassPresets(cls, registry)
}

// The instances one method names, once they and its fallback are known to be sound.
function checkedStages(
  cls: AnyClass,
  member: Member,
  registry: ResilienceRegistry,
  order: readonly ResilienceKind[],
): Stages {
  const where = `${cls.name}.${String(member)}`
  const sources = stagesOf(cls, member, registry).stages
  const stage = <K extends ResilienceKind>(kind: K): Stage<K> | undefined => {
    const source = sources[kind]
    return source === undefined ? undefined : (registry[kind](source.preset) as Stage<K>)
  }

  const stages: Stages = {
    retry: stage('retry'),
    circuitBreaker: stage('circuitBreaker'),
    rateLimiter: stage('rateLimiter'),
    timeLimiter: stage('timeLimiter'),
    bulkhead: stage('bulkhead'),
  }
  checkWaits(where, stages, order)

  const recovery = reflect.effective(cls, Fallback, member)
  if (recovery !== undefined && typeof (cls.prototype as Record<Member, unknown>)[recovery.method] !== 'function') {
    throw new ErrInvalidOption(
      errMessage(
        `Cannot weave "${where}": @Fallback names "${String(recovery.method)}", which is not a method of "${cls.name}"`,
      )
        .solutions(`Add a method "${String(recovery.method)}(error, ...args)" to "${cls.name}", or fix the name`)
        .reference('@caffeinejs/resilience', ErrInvalidOption)
        .build(),
    )
  }
  return stages
}

// A wait inside the time limiter counts against its limit. One that can last as long as the limit lets a waiting
// call time out, which a circuit breaker counts as a failure, where it would have been refused, which it ignores.
function checkWaits(where: string, stages: Stages, order: readonly ResilienceKind[]): void {
  const limiter = stages.timeLimiter
  if (limiter === undefined) {
    return
  }

  for (const kind of ['bulkhead', 'rateLimiter'] as const) {
    const waiting = stages[kind]
    if (
      waiting === undefined ||
      order.indexOf(kind) < order.indexOf('timeLimiter') ||
      waiting.maxWaitDuration < limiter.timeoutDuration
    ) {
      continue
    }

    const outside = order.filter(other => other !== kind)
    outside.splice(outside.indexOf('timeLimiter'), 0, kind)
    const listed = outside.map(other => `'${other}'`).join(', ')
    throw new ErrInvalidOption(
      errMessage(
        `Cannot weave "${where}": ${labelOf(kind)} "${waiting.name}" may wait ${formatDuration(waiting.maxWaitDuration)}, ` +
          `not less than the ${formatDuration(limiter.timeoutDuration)} limit of time limiter "${limiter.name}" ` +
          'around it, so a waiting call would time out instead of being refused',
      )
        .solutions(
          `Set maxWaitDuration of ${labelOf(kind)} "${waiting.name}" below ${formatDuration(limiter.timeoutDuration)}`,
          `Order the ${labelOf(kind)} outside the time limiter with r.order([${listed}])`,
        )
        .reference('@caffeinejs/resilience', ErrInvalidOption)
        .build(),
    )
  }
}
