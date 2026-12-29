import type { BindingDescriptor, Container, ContainerOps } from './container_interface.js'
import { ErrIllegalScopeState, ErrInvalidAspect, ErrInvalidContainerState } from './errors.js'
import { errMessage } from './internal/util/errutil/index.js'
import type { TypedKey } from './key.js'
import type { PostResolutionInterceptor } from './post_resolution_interceptor.js'
import { type Annotation, isAnnotated, reflect } from './reflect.js'
import type { ResolutionContext } from './resolution_context.js'
import { type AnyClass } from './types.js'

export const kAspectLabel = Symbol('@caffeinejs/di:aspect')
export const kAspectPointcuts = Symbol('@caffeinejs/di:aspect-pointcuts')

/**
 * Predicate that decides whether a method should be intercepted.
 * Evaluated once per method at weave time — not on every call.
 */
export type PointcutMethodPredicate = (member: string | symbol, descriptor: BindingDescriptor, cls: AnyClass) => boolean

/**
 * Predicate that decides whether a class binding should be intercepted.
 * Evaluated once per class at weave time — not on every instance creation.
 *
 * `cls` is the class the binding names. For an instance that a function, a `@Provides` method or a value supplies, it is
 * also the class of the instance, tested when the first one is resolved: see `annotations` in {@link Pointcut}.
 */
export type PointcutClassPredicate = (descriptor: BindingDescriptor, cls: AnyClass) => boolean

/**
 * Describes the execution context for a single intercepted method invocation.
 * Passed to every {@link MethodAspect} hook.
 */
export interface JoinPoint<T = unknown> {
  /**
   * Name of the intercepted method.
   */
  readonly methodName: string | symbol

  /**
   * The target instance on which the method is being invoked.
   */
  readonly target: T

  /**
   * The class constructor for the intercepted instance.
   * Use with `reflect.get(jp.ctor, annotation)` or `reflect.get(jp.ctor, annotation, jp.methodName)`
   * to read annotation values from within a hook.
   */
  readonly ctor: abstract new (...args: any[]) => T

  /**
   * Current argument list.
   * Note that the `before` hook may mutate this array to change args.
   */
  args: unknown[]

  /**
   * Calls the next interceptor in the chain, or the original method if last.
   * Available in `before` and `around` {@link MethodAspect} hooks.
   */
  proceed(...args: unknown[]): unknown
}

/**
 * MethodAspect represents an AOP aspect.
 * Implement one or more hooks to intercept method invocations on the target class (or classes).
 *
 * Aspects are container-managed **singletons**.
 * Use {@link Provider} and $i.provide() to inject dependencies with different scopes.
 *
 * Execution order per invocation:
 * 1. `before`.
 * 2. `around` (controls whether `proceed()` is called) — or automatic proceed if absent.
 * 3. `afterReturn` on success — always receives the resolved value, never a raw Promise.
 * 4. `afterThrow` on error.
 * 5. `after` always. It works as a final catch-all handler.
 *
 * An advised method runs with the instance itself as `this`, so its private members (`#field`) work. An instance that
 * takes no new property, such as a frozen one, is wrapped in a proxy instead: its methods run with the proxy as
 * `this`, and a private member refuses it.
 *
 * Only methods are advised. Weaving reads no member, so it runs no getter, and a function a getter returns is not
 * advised. A method the class declares is looked up on each call, so a later change to it, such as a spy on the
 * prototype, reaches the call. An own method that is neither writable nor configurable cannot be advised: resolving
 * its instance fails with {@link ErrInvalidAspect}.
 *
 * An instance is woven once, by the first container that resolves it: another container that resolves the same object
 * runs the first container's aspects, not its own. The aspects that only the class of a supplied instance selects are
 * those of the last container that resolved it, and stop once that container is disposed.
 *
 * An aspect also advises the calls its own hooks make: a hook that calls a method its aspect advises calls itself
 * without end.
 *
 * An instance created after its aspect was reset runs the aspect the reset built; one created before keeps the aspect
 * it was woven with. An aspect selected by the class of a supplied instance is always the current one.
 */
export interface MethodAspect<T = unknown> {
  before?(joinPoint: JoinPoint<T>): void | Promise<void>
  around?(joinPoint: JoinPoint<T>): unknown | Promise<unknown>
  afterReturn?(joinPoint: JoinPoint<T>, result: unknown): unknown | Promise<unknown>
  afterThrow?(joinPoint: JoinPoint<T>, error: Error): void | Promise<void>
  after?(joinPoint: JoinPoint<T>, result: unknown, error: Error | undefined): void | Promise<void>
}

/**
 * Describes which class(es) and methods an aspect should intercept.
 * Created via `$aop.*` helper functions.
 */
export interface Pointcut {
  target: Function | PointcutClassPredicate
  methods: Set<string | symbol> | PointcutMethodPredicate | null
  /**
   * The annotations a class predicate selects by. `$aop.annotatedWith` lists its own.
   *
   * Only a pointcut that lists an annotation its class carries reaches an instance through the instance's own class,
   * which is how one that a function, a `@Provides` method or a value supplies is advised. Any other predicate sees only
   * the class the binding names.
   */
  annotations?: readonly (symbol | Annotation<unknown, never>)[]
}

interface WeavingEntry {
  aspectKey: TypedKey<MethodAspect<unknown>>
  methods: Set<string | symbol> | PointcutMethodPredicate | null
  order: number | undefined
  seq: number
}

// One aspect on one method, with the class it was selected for.
interface Advice {
  readonly entry: WeavingEntry
  readonly cls: AnyClass
  readonly container: ContainerOps
  // Whether the instance's own class added it.
  readonly added: boolean
  readonly aspect: () => MethodAspect | undefined
}

type MethodMap = Map<string | symbol, Advice[]>

/**
 * The interceptor that weaves aspects onto each instance of a binding, or `undefined` when none can apply.
 *
 * An instance gets the aspects of the class its binding names. One the container did not build may be of another class:
 * it also gets those its own class asks for, by annotation or by `$aop.forClass`. They are resolved on the first call,
 * because start-up could not order the instance after them.
 */
export function weavingInterceptor(
  weaving: Weaving,
  { key, binding }: BindingDescriptor,
  startupFailed: () => boolean,
): PostResolutionInterceptor | undefined {
  const named = (binding.type ?? (typeof key === 'function' ? key : undefined)) as AnyClass | undefined
  const entries = (named && weaving.byClass.get(named)) ?? []
  const supplied = weaving.byInstance.length > 0 && (binding.factory !== undefined || binding.source !== undefined)
  if (entries.length === 0 && !supplied) {
    return undefined
  }

  // The aspects the method map was built from, so an aspect a reset rebuilt rebuilds it.
  let aspects: MethodAspect[] = []
  let methodMap: MethodMap = new Map()
  const byClass = new Map<unknown, MethodMap>()

  return (ctx, instance) => {
    if (entries.length > 0) {
      const current = entries.map(e => ctx.container.get(e.aspectKey))
      if (current.some((aspect, i) => aspect !== aspects[i])) {
        methodMap = buildMethodMap(instance, entries, ctx, named!, undefined, e => {
          const aspect = current[entries.indexOf(e)]
          return () => aspect
        })
        // Kept only once it is built: a pointcut that throws must refuse the next instance too.
        aspects = current
      }
      instance = weave(instance, methodMap, false)
    }
    // A function tells no class of its own, and a frozen instance takes no new method.
    if (!supplied || typeof instance !== 'object' || !Object.isExtensible(instance)) {
      return instance
    }

    const cls = Object.getPrototypeOf(instance)?.constructor
    let own = byClass.get(cls)
    if (own === undefined) {
      const selected = typeof cls === 'function' ? weaving.byInstance.filter(s => s.selects(ctx, cls)) : []
      own = buildMethodMap(instance, selected.map(s => s.entry).sort(byOrder), ctx, cls, methodMap, e => () => {
        try {
          return ctx.container.get(e.aspectKey)
        } catch (error) {
          // What the aspect needs is not started yet or never will be, or the container is closed: the method runs
          // without it.
          if (error instanceof ErrIllegalScopeState || error instanceof ErrInvalidContainerState || startupFailed()) {
            return undefined
          }
          throw error
        }
      })
      byClass.set(cls, own)
    }
    return own.size === 0 ? instance : weave(instance, own, true)
  }
}

export interface Weaving {
  readonly byClass: Map<Function, WeavingEntry[]>
  // What also reaches an instance through its own class.
  readonly byInstance: { readonly selects: PointcutClassPredicate; readonly entry: WeavingEntry }[]
}

export function buildWeaving(container: Container): Weaving {
  const map = new Map<Function, WeavingEntry[]>()
  const byInstance: Weaving['byInstance'] = []
  const selectors: { predicate: PointcutClassPredicate; entry: WeavingEntry }[] = []
  let seq = 0

  for (const aspect of container.getBindingsByLabel(kAspectLabel)) {
    const { key, binding } = aspect
    const pointcuts = binding.tags.get(kAspectPointcuts) as Pointcut[] | undefined
    if (!pointcuts) {
      continue
    }

    for (const pointcut of pointcuts) {
      const weavingEntry: WeavingEntry = {
        aspectKey: key as TypedKey<MethodAspect<unknown>>,
        methods: pointcut.methods,
        order: binding.order,
        seq: seq++,
      }

      const { target, annotations = [] } = pointcut
      if (isClassPredicate(target)) {
        selectors.push({ predicate: target, entry: weavingEntry })
        if (annotations.length > 0) {
          byInstance.push({
            selects: (d, cls) => annotations.some(a => isAnnotated(cls, a)) && target(d, cls),
            entry: weavingEntry,
          })
        }
      } else {
        registerEntry(map, target, weavingEntry)
        byInstance.push({ selects: (_, cls) => cls === target, entry: weavingEntry })
      }
    }
  }

  if (selectors.length > 0) {
    for (const [key, binding] of container.entries()) {
      const cls = binding.type
      if (!cls) {
        continue
      }

      const descriptor: BindingDescriptor = { key, binding }

      for (let i = 0; i < selectors.length; i++) {
        if (selectors[i].predicate(descriptor, cls as AnyClass)) {
          registerEntry(map, cls, selectors[i].entry)
        }
      }
    }
  }

  for (const list of map.values()) {
    list.sort(byOrder)
  }

  return { byClass: map, byInstance }
}

function byOrder(a: WeavingEntry, b: WeavingEntry): number {
  return (a.order ?? Infinity) - (b.order ?? Infinity) || a.seq - b.seq
}

function isClassPredicate(f: Function): f is PointcutClassPredicate {
  return f.prototype === undefined
}

function registerEntry(map: Map<Function, WeavingEntry[]>, ctor: Function, entry: WeavingEntry): void {
  let list = map.get(ctor)
  if (!list) {
    list = []
    map.set(ctor, list)
  }

  // Two bindings of one class select an aspect twice, and it advises the class once.
  if (!list.includes(entry)) {
    list.push(entry)
  }
}

// Woven in place: each advised method becomes an own property of the instance that runs the chain with the instance
// itself as `this`. A proxy would hand every method the proxy instead, and a native private member (`#field`) refuses
// a receiver that is not the instance its class built. A call through `this` still finds the woven property first.
//
// A member is found by its descriptor, never read, so weaving runs no getter and advises no accessor. A method the
// class declares is read from the prototype on each call, so a later change to it reaches the call. A method the
// instance holds itself, such as one bound in the constructor, keeps its attributes and takes the wrapper as its value.
//
// An instance is woven once by the class a binding names, the first one that resolves it. What its own class adds joins
// that, without repeating an aspect. One that takes no new property, such as a frozen one, is proxied instead.
const woven = new WeakMap<object, WovenInstance>()

interface WovenInstance {
  // Whether the class a binding names wove it.
  readonly named: boolean
  // Kept by name too: a spy, or anything else that replaces an advised method later, still calls it.
  readonly methods: Map<string | symbol, AdvisedMethod>
}

// By the function that replaced it. A deferred injection is another object than its instance, with the same functions.
const advisedBy = new WeakMap<Function, AdvisedMethod>()

interface AdvisedMethod {
  readonly prop: string | symbol
  // Replaced, never changed: a call under way keeps the one it started with.
  advice: readonly Advice[]
  // The function the instance held under `prop`, or `undefined` for a method its class declares.
  readonly own: Function | undefined
}

function weave(instance: unknown, methodMap: MethodMap, added: boolean): unknown {
  const target = instance as Record<string | symbol, unknown>
  const { named = false, methods = new Map() } = woven.get(target) ?? {}
  if (named && !added) {
    return instance
  }
  // Every method is checked before any is replaced, so a refusal leaves the instance as it was.
  const advised = advisedMethods(target, methodMap)
  if (!Object.isExtensible(target)) {
    return proxied(target, advised)
  }
  woven.set(target, { named: named || !added, methods })

  // A plain read: `Reflect.get` with the instance as receiver costs about a fifth of an advised call.
  const proto = Object.getPrototypeOf(target) as Record<string | symbol, Function>
  for (const method of advised) {
    const { prop, own } = method
    const known: AdvisedMethod | undefined = methods.get(prop) ?? (own && advisedBy.get(own))
    methods.set(prop, known ?? method)
    if (known !== undefined) {
      known.advice = joined(known.advice, method.advice)
      continue
    }

    const value =
      own === undefined
        ? function (this: unknown, ...args: unknown[]) {
            return executeChain(target, proto[prop], prop, args, method.advice)
          }
        : function (this: unknown, ...args: unknown[]) {
            return executeChain(target, own, prop, args, method.advice)
          }
    advisedBy.set(value, method)
    if (own !== undefined && added) {
      // What the function carries, such as the calls a spy recorded, is read through its wrapper.
      Object.setPrototypeOf(value, own)
    }
    Object.defineProperty(
      target,
      prop,
      own === undefined ? { configurable: true, enumerable: false, writable: true, value } : { value },
    )
  }
  return instance
}

// Each aspect once: the class a binding names speaks before the instance's own. Of two containers that resolve one
// instance, the first keeps what the class its binding names asked for, and what the instance's own class adds is the
// last one's.
function joined(known: readonly Advice[], incoming: readonly Advice[]): readonly Advice[] {
  const kept = known[0].container === incoming[0].container ? known : known.filter(a => !a.added)
  const [first, then] = incoming[0].added ? [kept, incoming] : [incoming, kept]
  return [...first, ...then.filter(a => !includes(first, a))].sort((a, b) => byOrder(a.entry, b.entry))
}

// Two pointcuts of one aspect are two entries.
function includes(advice: readonly Advice[], other: Advice): boolean {
  return advice.some(a => a.entry.aspectKey === other.entry.aspectKey)
}

// The members of the method map that are methods of `instance`: data properties holding a function, found by their
// nearest descriptor without reading them.
function advisedMethods(instance: object, methodMap: MethodMap): AdvisedMethod[] {
  const advised: AdvisedMethod[] = []
  for (const [prop, advice] of methodMap) {
    const own = Object.getOwnPropertyDescriptor(instance, prop)
    if (own !== undefined) {
      if (typeof own.value !== 'function') {
        continue
      }
      if (!own.writable && !own.configurable) {
        throw lockedMethod(advice[0].cls, instance, prop)
      }
      advised.push({ prop, advice, own: own.value as Function })
    } else if (typeof declared(Object.getPrototypeOf(instance) as object | null, prop)?.value === 'function') {
      advised.push({ prop, advice, own: undefined })
    }
  }
  return advised
}

// The nearest declaration of `prop` up a prototype chain.
function declared(proto: object | null, prop: string | symbol): PropertyDescriptor | undefined {
  for (let p = proto; p !== null; p = Object.getPrototypeOf(p) as object | null) {
    const descriptor = Object.getOwnPropertyDescriptor(p, prop)
    if (descriptor !== undefined) {
      return descriptor
    }
  }
  return undefined
}

// A property that can be neither replaced nor proxied with another value: a proxy breaks an invariant reading it.
function lockedMethod(cls: AnyClass | undefined, instance: object, prop: string | symbol): ErrInvalidAspect {
  const name = cls?.name ?? (Object.getPrototypeOf(instance) as { constructor?: Function } | null)?.constructor?.name
  const member = String(prop)
  return new ErrInvalidAspect(
    errMessage(
      `Cannot weave "${name}.${member}": its own "${member}" is neither writable nor configurable, so no advice can replace it`,
    )
      .solutions(
        `Declare "${member}" only as a method of "${name}", without binding or defining it on each instance`,
        `Keep the own "${member}" writable or configurable: do not freeze the instance, or define it with writable: true`,
        `Leave "${member}" out of the pointcut that matches "${name}"`,
      )
      .reference('@caffeinejs/di', ErrInvalidAspect)
      .build(),
  )
}

// Every method gets the proxy as `this`, so a call through `this` is advised too, and a private member is refused.
// The proxy reads a method on each access, and keeps one wrapper per method for as long as the method stays the same.
function proxied(instance: Record<string | symbol, unknown>, advised: AdvisedMethod[]): unknown {
  const methods = new Map(advised.map(({ prop, advice }) => [prop, advice]))
  const wrappers = new Map<string | symbol, { readonly method: Function; readonly wrapper: Function }>()
  const proxy: Record<string | symbol, unknown> = new Proxy(instance, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      const advice = methods.get(prop)
      if (advice === undefined || typeof value !== 'function') {
        return value
      }

      let entry = wrappers.get(prop)
      if (entry?.method !== value) {
        const method = value
        entry = {
          method,
          wrapper: function (...args: unknown[]) {
            return executeChain(proxy, method, prop, args, advice)
          },
        }
        wrappers.set(prop, entry)
      }
      return entry.wrapper
    },
  })
  return proxy
}

function buildMethodMap(
  instance: unknown,
  entries: WeavingEntry[],
  ctx: ResolutionContext,
  cls: AnyClass,
  // What the class the binding names gives, when these are what the instance's own class adds to it.
  named: MethodMap | undefined,
  aspectOf: (entry: WeavingEntry) => Advice['aspect'],
): MethodMap {
  const map: MethodMap = new Map()
  const all = entries.map(entry => ({
    entry,
    cls,
    container: ctx.container,
    added: named !== undefined,
    aspect: aspectOf(entry),
  }))
  const hasPredicates = entries.some(e => typeof e.methods === 'function')
  const hasNulls = entries.some(e => e.methods === null)

  const candidates = new Set<string | symbol>()

  if (hasNulls || hasPredicates) {
    let proto = Object.getPrototypeOf(instance)
    while (proto && proto !== Object.prototype) {
      for (const name of Reflect.ownKeys(proto)) {
        if (name !== 'constructor') {
          candidates.add(name)
        }
      }
      proto = Object.getPrototypeOf(proto)
    }
  }

  for (const e of entries) {
    if (e.methods !== null && typeof e.methods !== 'function') {
      for (const m of e.methods) {
        candidates.add(m)
      }
    }
  }

  for (const method of candidates) {
    const given = named?.get(method) ?? []
    const advice = all.filter(a => {
      const { methods } = a.entry
      if (includes(given, a)) {
        return false
      }
      if (typeof methods === 'function') {
        return methods(method, ctx, cls)
      }
      return methods === null || methods.has(method)
    })
    if (advice.length > 0) {
      map.set(method, advice)
    }
  }

  return map
}

function executeChain(
  target: any,
  method: Function,
  methodName: string | symbol,
  args: unknown[],
  advice: readonly Advice[],
): unknown {
  return runStep(target, method, methodName, advice, 0, args)
}

// Each aspect gets its own join point, whose proceed resumes at the step after that aspect however often it is
// called: an aspect that proceeds again, as a retry does, runs every aspect inside it again.
function runStep(
  target: any,
  method: Function,
  methodName: string | symbol,
  advice: readonly Advice[],
  i: number,
  a: unknown[],
): unknown {
  if (i >= advice.length) {
    return method.apply(target, a)
  }
  const { cls, aspect } = advice[i]
  const given = aspect()
  if (given === undefined) {
    return runStep(target, method, methodName, advice, i + 1, a)
  }

  const jp: JoinPoint<any> = {
    methodName,
    target,
    ctor: cls,
    args: a,
    proceed(...n: unknown[]) {
      return runStep(target, method, methodName, advice, i + 1, n.length ? n : jp.args)
    },
  }

  return runAspect(given, jp)
}

function handleReturn(aspect: MethodAspect, joinPoint: JoinPoint, result: unknown): unknown {
  if (aspect.afterReturn) {
    let r: unknown
    try {
      r = aspect.afterReturn(joinPoint, result)
    } catch (e) {
      // afterReturn threw — after must still fire before re-throwing
      void aspect.after?.(joinPoint, undefined, e as Error)
      throw e
    }
    if (r instanceof Promise) {
      // Use two-arg .then so afterReturn rejection doesn't fall into handleError
      return r.then(
        v => {
          void aspect.after?.(joinPoint, v, undefined)
          return v
        },
        e => {
          void aspect.after?.(joinPoint, undefined, e as Error)
          throw e
        },
      )
    }
    result = r
  }
  void aspect.after?.(joinPoint, result, undefined)
  return result
}

function handleError(aspect: MethodAspect, joinPoint: JoinPoint, err: Error): unknown {
  if (aspect.afterThrow) {
    const maybeThrowAsync = aspect.afterThrow(joinPoint, err)
    if (maybeThrowAsync instanceof Promise) {
      // Call after regardless of whether afterThrow resolved or rejected;
      // if afterThrow rejects, propagate that rejection so the caller sees it.
      return maybeThrowAsync.then(
        () => {
          void aspect.after?.(joinPoint, undefined, err)
        },
        e => {
          void aspect.after?.(joinPoint, undefined, e as Error)
          throw e
        },
      )
    }
    void aspect.after?.(joinPoint, undefined, err)
    return undefined
  }
  void aspect.after?.(joinPoint, undefined, err)
  throw err
}

function runAspect(aspect: MethodAspect, joinPoint: JoinPoint): unknown {
  let maybeBefore: unknown
  try {
    maybeBefore = aspect.before?.(joinPoint)
  } catch (e) {
    // before threw — after must still fire before re-throwing
    void aspect.after?.(joinPoint, undefined, e as Error)
    throw e
  }

  if (maybeBefore instanceof Promise) {
    // Chain: catch before-rejection (call after, re-throw), then run method
    // .then(...) is skipped when catch re-throws, so runAround's own after logic is isolated
    return maybeBefore
      .catch(e => {
        void aspect.after?.(joinPoint, undefined, e as Error)
        throw e
      })
      .then(() => runAround(aspect, joinPoint))
  }

  return runAround(aspect, joinPoint)
}

function runAround(aspect: MethodAspect, joinPoint: JoinPoint): unknown {
  let result: unknown
  try {
    result = aspect.around ? aspect.around(joinPoint) : joinPoint.proceed(...joinPoint.args)
  } catch (e) {
    return handleError(aspect, joinPoint, e as Error)
  }
  // An aspect with only `around` gets its result back as it returned it: the caller keeps that very object.
  if (
    aspect.before === undefined &&
    aspect.afterReturn === undefined &&
    aspect.afterThrow === undefined &&
    aspect.after === undefined
  ) {
    return result
  }
  if (result instanceof Promise) {
    // Use two-arg .then so hook errors inside handleReturn don't route through handleError
    return result.then(
      v => handleReturn(aspect, joinPoint, v),
      e => handleError(aspect, joinPoint, e as Error),
    )
  }
  return handleReturn(aspect, joinPoint, result)
}

// Pointcut helper functions
// ---

type MethodSelector = string | symbol | (string | symbol)[] | PointcutMethodPredicate

function normalizeMethods(methods?: MethodSelector): Set<string | symbol> | PointcutMethodPredicate | null {
  if (methods === undefined) {
    return null
  }
  if (typeof methods === 'function') {
    return methods as PointcutMethodPredicate
  }
  return new Set(Array.isArray(methods) ? methods : [methods as string | symbol])
}

function forClass(target: new (...args: any[]) => any, methods?: MethodSelector): Pointcut {
  return { target, methods: normalizeMethods(methods) }
}

function pointcut(predicate: PointcutClassPredicate, methods?: MethodSelector): Pointcut {
  return { target: predicate, methods: normalizeMethods(methods) }
}

function matchMethod(...names: (string | symbol)[]): PointcutMethodPredicate {
  return methodName => names.includes(methodName)
}

function matchClass(...ctors: Function[]): PointcutClassPredicate {
  return (d, _cls) => ctors.some(c => d.binding.type === c || d.key === c)
}

function matchLabel(label: symbol): PointcutClassPredicate {
  return (d, _cls) => d.binding.labels.includes(label)
}

function matchTag(key: symbol, value?: unknown): PointcutClassPredicate {
  return (d, _cls) => d.binding.tags.has(key) && (value === undefined || d.binding.tags.get(key) === value)
}

function matchMethodPattern(regex: RegExp): PointcutMethodPredicate {
  return methodName => typeof methodName === 'string' && regex.test(methodName)
}

function methodHasPrefix(prefix: string): PointcutMethodPredicate {
  return methodName => typeof methodName === 'string' && methodName.startsWith(prefix)
}

function methodHasSuffix(suffix: string): PointcutMethodPredicate {
  return methodName => typeof methodName === 'string' && methodName.endsWith(suffix)
}

/**
 * Selects what an annotation covers: every method annotated with it, and every method of a class
 * annotated with it at class level.
 *
 * A method counts when `reflect.effective` finds a value for it, so the annotation's `inherit` rule
 * decides whether a declaration on a base class counts.
 */
function annotatedWith(annotation: symbol | Annotation<unknown, never>): Pointcut {
  const selected = pointcut(
    (_descriptor, cls) => isAnnotated(cls, annotation),
    (member, _descriptor, cls) =>
      reflect.effective(cls, annotation as Annotation<unknown, never>, member) !== undefined,
  )
  return { ...selected, annotations: [annotation] }
}

export const $aop = {
  forClass,
  pointcut,
  matchMethod,
  matchMethodPattern,
  methodHasPrefix,
  methodHasSuffix,
  matchClass,
  matchLabel,
  matchTag,
  annotatedWith,
}

export type PointcutBuilders = typeof $aop
