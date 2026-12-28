import type { Binding } from './binding.js'
import type { BindingDescriptor, Container, ContainerOps } from './container_interface.js'
import { deferredTarget, onDeferredResolved } from './deferred_ctor.js'
import { ErrIllegalScopeState, ErrInvalidAspect } from './errors.js'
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
 * runs the first container's aspects, not its own. Aspects selected by the class of a supplied instance, which its
 * binding does not name, are those of the last container that resolved it, and stop once that container is disposed.
 *
 * Inject what a hook calls. An aspect does not advise an instance supplied by a function, a `@Provides` method or a
 * value that it is injected with. Such an instance that the hook gets another way, for example from the container, is
 * advised, and a hook that calls its advised method calls itself without end: the call fails with
 * {@link ErrInvalidAspect}, or never settles when the hook reaches it after an `await`.
 *
 * An instance created after its aspect was reset runs the aspect the reset built; one created before keeps the aspect
 * it was woven with.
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
   * The class of an instance that a function, a `@Provides` method or a value supplies is tested only against a pointcut
   * that lists an annotation it carries. When the predicate refuses it, the aspect does not advise that instance through
   * any other binding either. Without this list, a predicate sees only the class the binding names, and nothing when it
   * names none.
   */
  annotations?: readonly (symbol | Annotation<unknown, never>)[]
}

interface WeavingEntry {
  aspect: Binding
  aspectKey: TypedKey<MethodAspect<unknown>>
  methods: Set<string | symbol> | PointcutMethodPredicate | null
  order: number | undefined
  seq: number
}

interface ClassSelector {
  readonly predicate: PointcutClassPredicate
  readonly annotations: readonly (symbol | Annotation<unknown, never>)[]
  readonly entry: WeavingEntry
}

/** What the weaving asks the container about its bindings. */
export interface WeavingGraph {
  /** What an instance of `start` can call through its injections. It holds `start` when they lead back to it. */
  dependenciesOf(start: Binding): ReadonlySet<Binding>
  /** What the scope of `binding` holds for it now, without resolving it. */
  cachedInstance(binding: Binding): unknown
  /** The bindings `binding` is injected with, directly or not, whose cached instance is `instance`. */
  holdersOf(binding: Binding, instance: unknown): readonly Binding[]
}

/** What the aspects of a container advise. */
export interface Weaving {
  // By the class a binding names: every aspect that selects it.
  readonly byClass: ReadonlyMap<Function, WeavingEntry[]>
  // What also reaches an instance the container did not build: `$aop.forClass`, and pointcuts that list annotations.
  readonly targets: ReadonlyMap<Function, WeavingEntry[]>
  readonly selectors: readonly ClassSelector[]
  // By binding: the aspects found to advise what it supplies, beside those `byClass` gives.
  readonly added: Map<Binding, Set<WeavingEntry>>
  // What each aspect can call, itself included when that leads back to it: kept until `added` grows at a binding on the
  // way.
  readonly calls: Map<Binding, ReadonlySet<Binding>>
  // Moves each time `calls` is dropped.
  version: number
  readonly graph: WeavingGraph
  // Whether the aspect, added to what the binding supplies, could call itself without end through what is injected.
  loops(aspect: WeavingEntry, binding: Binding): boolean
  // Set once the container is disposed.
  closed: boolean
}

// One aspect on one method of a woven instance.
interface Advice {
  readonly entry: WeavingEntry
  readonly cls: AnyClass
  readonly aspect: MethodAspect | SuppliedAspect
}

type AdviceMap = ReadonlyMap<string | symbol, readonly Advice[]>

// The aspect of an instance the container did not build. The instance can exist before the aspect, and outlive its
// container: it runs without the aspect then, as if it were not woven.
class SuppliedAspect {
  readonly weaving: Weaving
  readonly #container: ContainerOps
  readonly #entry: WeavingEntry
  readonly #binding: Binding
  #aspect: MethodAspect | undefined
  #resolving = false
  #loops = false
  #version = -1
  // How many of its hooks are running on the stack, each called by the one before.
  depth = 0
  // Set from the call it refuses until the last of those hooks ends: one that tries again is refused too.
  refused = false

  constructor(weaving: Weaving, container: ContainerOps, entry: WeavingEntry, binding: Binding) {
    this.weaving = weaving
    this.#container = container
    this.#entry = entry
    this.#binding = binding
  }

  // Whether a new instance may share it: a reset builds another aspect, which only later instances run.
  get current(): boolean {
    return this.#aspect === undefined || this.weaving.graph.cachedInstance(this.#entry.aspect) === this.#aspect
  }

  get(): MethodAspect | undefined {
    // Advice found since the last call may lead back to this aspect.
    if (this.#version !== this.weaving.version) {
      this.#version = this.weaving.version
      this.#loops = this.weaving.loops(this.#entry, this.#binding)
    }
    if (this.weaving.closed || this.#loops) {
      return undefined
    }
    if (this.#aspect === undefined && !this.#resolving) {
      this.#resolving = true
      try {
        this.#aspect = this.#container.get(this.#entry.aspectKey)
      } catch (error) {
        // An async binding the aspect needs is not resolved yet.
        if (!(error instanceof ErrIllegalScopeState)) {
          throw error
        }
      } finally {
        this.#resolving = false
      }
    }
    return this.#aspect
  }
}

/**
 * The interceptor that weaves each instance of a binding, or `undefined` when no aspect can apply.
 *
 * The aspects that select the class a binding names apply to every instance of it. An instance the container did not
 * build, because a function, a `@Provides` method or a value supplies it, may be of another class, or its binding may
 * name none: the aspects its own class asks for, by annotation or by `$aop.forClass`, are added.
 */
export function weavingInterceptor(
  weaving: Weaving,
  descriptor: BindingDescriptor,
): PostResolutionInterceptor | undefined {
  const { key, binding } = descriptor
  const named = (binding.type ?? (typeof key === 'function' ? key : undefined)) as AnyClass | undefined
  const entries = named === undefined ? undefined : weaving.byClass.get(named)
  const byName = named === undefined || entries === undefined ? undefined : namedAdvice(named, entries)
  if (!isSupplied(binding)) {
    return byName && ((ctx, instance) => weave(instance, byName(ctx, instance)))
  }

  const byProto = new WeakMap<object, AddedAdvice | null>()
  let last: object | null | undefined
  let added: AddedAdvice | null = null
  return (ctx, instance) => {
    const advice = byName?.(ctx, instance)
    // Of a function, only the binding tells a class. A deferred injection handed on is one too, whatever it stands for:
    // to read it would resolve it, and the binding it stands for weaves its own instance. An aspect this binding refuses
    // is refused for that instance, once it is resolved.
    if (typeof instance === 'function') {
      if (advice !== undefined) {
        return weaveFunction(instance, advice)
      }
      onDeferredResolved(instance, target => {
        if (typeof target === 'object' && target !== null && Object.isExtensible(target)) {
          const found = addedAdvice(weaving, descriptor, target, Object.getPrototypeOf(target), undefined, byProto)
          if (found !== null) {
            weaveSupplied(target as Record<string | symbol, unknown>, new Map(), false, found.barred)
          }
        }
      })
      return instance
    }
    const proto =
      instance === null || instance === undefined ? null : (Object.getPrototypeOf(instance) as object | null)
    if (proto === last && added === null && advice === undefined) {
      return instance
    }

    // Nothing is added to an instance that takes no new property, such as a frozen one.
    if (!Object.isExtensible(instance)) {
      return advice === undefined ? instance : weave(instance, advice)
    }
    const first = proto !== null && proto !== last && !byProto.has(proto)
    if (proto !== last) {
      // Kept only once selected: a pointcut that throws must refuse the next instance too.
      added = addedAdvice(weaving, descriptor, instance as object, proto, advice, byProto)
      last = proto
    }
    if (added !== null) {
      weaveSupplied(instance, added.advice(ctx.container), false, added.barred)
    }
    if (advice !== undefined) {
      weaveSupplied(instance, advice, true)
    }
    if (first) {
      recordAdvice(weaving, descriptor.binding, instance as object)
    }
    return instance
  }
}

// Weaves the aspects of the class a binding names into the function it supplies. A deferred injection stands for an
// instance its own binding may have added the same aspects to: the class a binding names speaks first.
function weaveFunction(instance: Function, advice: AdviceMap): unknown {
  for (const method of supplied.get(deferredTarget(instance) as object)?.methods ?? []) {
    const named = (advice.get(method.prop) ?? []).map(({ entry }) => entry)
    method.outside = new Set([...(method.outside ?? []), ...named])
    method.advice = allowed(method.advice, method.outside)
  }
  return weave(instance, advice)
}

// Notes the aspects an instance got, for its binding and for each one it was injected from: a function may hand on what
// it is given.
function recordAdvice(weaving: Weaving, binding: Binding, instance: object): void {
  const entries = supplied.get(instance)?.methods.flatMap(({ advice }) => advice.map(({ entry }) => entry)) ?? []
  if (entries.length === 0) {
    return
  }
  for (const holder of [binding, ...weaving.graph.holdersOf(binding, instance)]) {
    const known = weaving.added.get(holder) ?? new Set()
    const size = known.size
    entries.forEach(entry => known.add(entry))
    weaving.added.set(holder, known)
    if (known.size > size && [...weaving.calls.values()].some(reached => reached.has(holder))) {
      weaving.calls.clear()
      weaving.version++
    }
  }
}

// The advice of the class a binding names, rebuilt when a reset rebuilt one of its aspects.
function namedAdvice(cls: AnyClass, entries: WeavingEntry[]): (ctx: ResolutionContext, instance: unknown) => AdviceMap {
  let cached: { aspects: MethodAspect[]; advice: AdviceMap } | undefined

  return (ctx, instance) => {
    const aspects = entries.map(e => ctx.container.get(e.aspectKey))
    if (cached === undefined || cached.aspects.some((aspect, i) => aspect !== aspects[i])) {
      const methods = buildMethodMap(instance, entries, ctx, cls)
      cached = { aspects, advice: adviceOf(methods, cls, entry => aspects[entries.indexOf(entry)]) }
    }
    return cached.advice
  }
}

function adviceOf(
  methods: ReadonlyMap<string | symbol, WeavingEntry[]>,
  cls: AnyClass,
  aspectOf: (entry: WeavingEntry) => Advice['aspect'],
): AdviceMap {
  return new Map(
    [...methods].map(([method, list]) => [method, list.map(e => ({ entry: e, cls, aspect: aspectOf(e) }))]),
  )
}

interface AddedAdvice {
  advice(container: ContainerOps): AdviceMap
  // The aspects that depend on the instance, which would call themselves through it, and those that refused its binding.
  readonly barred: ReadonlySet<WeavingEntry>
}

// The aspects the class of a supplied instance asks for, and those kept from the instance.
function aspectsFor(
  weaving: Weaving,
  descriptor: BindingDescriptor,
  cls: AnyClass,
): { selected: Set<WeavingEntry>; barred: Set<WeavingEntry> } {
  const selected = new Set(weaving.targets.get(cls))
  const barred = new Set<WeavingEntry>()
  if (typeof cls === 'function') {
    for (const { predicate, annotations, entry } of weaving.selectors) {
      if (annotations.some(annotation => isAnnotated(cls, annotation))) {
        // Refused for one binding, it is refused for the instance: another binding may supply the same one.
        const chosen = predicate(descriptor, cls) ? selected : barred
        chosen.add(entry)
      }
    }
  }

  for (const entry of selected) {
    if (weaving.loops(entry, descriptor.binding)) {
      selected.delete(entry)
      barred.add(entry)
    }
  }

  return { selected, barred }
}

// What the class of a supplied instance adds to `named`, found once per class: `null` for nothing.
function addedAdvice(
  weaving: Weaving,
  descriptor: BindingDescriptor,
  instance: object,
  proto: object | null,
  named: AdviceMap | undefined,
  byProto: WeakMap<object, AddedAdvice | null>,
): AddedAdvice | null {
  if (proto === null) {
    return null
  }
  const known = byProto.get(proto)
  if (known !== undefined) {
    return known
  }

  const cls = (proto as { constructor?: unknown }).constructor as AnyClass
  const { selected, barred } = aspectsFor(weaving, descriptor, cls)
  const methods = new Map<string | symbol, WeavingEntry[]>()
  if (selected.size > 0) {
    for (const [method, list] of buildMethodMap(instance, [...selected].sort(byOrder), descriptor, cls)) {
      const missing = list.filter(entry => !named?.get(method)?.some(advice => advice.entry === entry))
      if (missing.length > 0) {
        methods.set(method, missing)
      }
    }
  }

  let aspects = new Map<WeavingEntry, SuppliedAspect>()
  let advice: AdviceMap | undefined
  const added: AddedAdvice | null =
    methods.size === 0 && barred.size === 0
      ? null
      : {
          barred,
          advice: container => {
            if (advice === undefined || ![...aspects.values()].every(aspect => aspect.current)) {
              aspects = new Map(
                [...selected].map(e => [e, new SuppliedAspect(weaving, container, e, descriptor.binding)]),
              )
              advice = adviceOf(methods, cls, entry => aspects.get(entry)!)
            }
            return advice
          },
        }
  byProto.set(proto, added)
  return added
}

// Registers each aspect for the classes that bindings name and its pointcut selects.
function selectNamed(
  container: Container,
  selectors: readonly ClassSelector[],
  map: Map<Function, WeavingEntry[]>,
): void {
  for (const [key, binding] of container.entries()) {
    const cls = binding.type
    if (!cls) {
      continue
    }

    const descriptor: BindingDescriptor = { key, binding }

    for (const { predicate, entry } of selectors) {
      if (predicate(descriptor, cls as AnyClass)) {
        registerEntry(map, cls, entry)
      }
    }
  }
}

export function buildWeaving(container: Container, graph: WeavingGraph): Weaving {
  const map = new Map<Function, WeavingEntry[]>()
  const targets = new Map<Function, WeavingEntry[]>()
  const selectors: ClassSelector[] = []
  let seq = 0

  for (const aspect of container.getBindingsByLabel(kAspectLabel)) {
    const { key, binding } = aspect
    const pointcuts = binding.tags.get(kAspectPointcuts) as Pointcut[] | undefined
    if (!pointcuts) {
      continue
    }

    for (const pointcut of pointcuts) {
      const weavingEntry: WeavingEntry = {
        aspect: binding,
        aspectKey: key as TypedKey<MethodAspect<unknown>>,
        methods: pointcut.methods,
        order: binding.order,
        seq: seq++,
      }

      if (isClassPredicate(pointcut.target)) {
        selectors.push({ predicate: pointcut.target, annotations: pointcut.annotations ?? [], entry: weavingEntry })
      } else {
        registerEntry(map, pointcut.target, weavingEntry)
        registerEntry(targets, pointcut.target, weavingEntry)
      }
    }
  }

  if (selectors.length > 0) {
    selectNamed(container, selectors, map)
  }

  for (const list of map.values()) {
    list.sort(byOrder)
  }

  const calls: Weaving['calls'] = new Map()
  const callsOf = (own: Binding) => {
    let known = calls.get(own)
    if (known === undefined) {
      known = graph.dependenciesOf(own)
      calls.set(own, known)
    }
    return known
  }

  return {
    byClass: map,
    targets,
    selectors: selectors.filter(s => s.annotations.length > 0),
    added: new Map(),
    calls,
    version: 0,
    graph,
    loops: (aspect, binding) =>
      container.getBindings(aspect.aspectKey).some(own => {
        const reached = callsOf(own)
        // One that already calls itself, through a class the container builds, is added nowhere.
        return own === binding || reached.has(own) || reached.has(binding)
      }),
    closed: false,
  }
}

// Whether a function, a `@Provides` method or a value supplies its instances, rather than the container.
function isSupplied(binding: Binding): boolean {
  return binding.factory !== undefined || binding.source !== undefined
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
// An instance resolved again, such as a value binding, is woven once. One that takes no new property, such as a frozen
// one, is proxied instead.
const woven = new WeakSet<object>()

interface AdvisedMethod {
  readonly prop: string | symbol
  // The function the instance held under `prop`, or `undefined` for a method its class declares.
  readonly own: Function | undefined
  advice: readonly Advice[]
  // The aspects that advise it from outside, through a deferred injection, and are not added to it as well.
  outside?: ReadonlySet<WeavingEntry>
}

function weave(instance: unknown, advice: AdviceMap): unknown {
  const target = instance as Record<string | symbol, unknown>
  if (woven.has(target)) {
    return instance
  }
  // Every method is checked before any is replaced, so a refusal leaves the instance as it was.
  const methods = advisedMethods(target, advice)
  if (!Object.isExtensible(target)) {
    return proxied(target, methods)
  }
  woven.add(target)
  for (const method of methods) {
    replace(target, method)
  }
  return instance
}

// How each instance the container did not build is woven. Two bindings may supply one, each with aspects of its own.
const supplied = new WeakMap<object, Supplied>()

interface Supplied {
  // Whether a binding brought the aspects of the class it names. The first one does, for good.
  named: boolean
  readonly barred: Set<WeavingEntry>
  readonly methods: AdvisedMethod[]
}

// Adds `advice` to such an instance: `named` for the aspects of the class its binding names, else those its own class
// adds. One the container built has every aspect of its class.
function weaveSupplied(
  target: Record<string | symbol, unknown>,
  advice: AdviceMap,
  named: boolean,
  barred: ReadonlySet<WeavingEntry> = new Set(),
): void {
  const known = supplied.get(target)
  if (known === undefined ? woven.has(target) : named && known.named) {
    return
  }

  const record: Supplied = known ?? { named, barred: new Set(), methods: [] }
  barred.forEach(entry => record.barred.add(entry))
  const props = new Set(record.methods.map(({ prop }) => prop))
  const fresh = advisedMethods(target, new Map([...advice].filter(([prop]) => !props.has(prop))))
  supplied.set(target, record)
  record.named ||= named
  for (const method of record.methods) {
    const all = joined(method.advice, advice.get(method.prop) ?? [], named)
    method.advice = allowed(allowed(all, record.barred), method.outside)
  }
  for (const method of fresh) {
    method.advice = allowed(method.advice, record.barred)
    if (method.advice.length === 0) {
      continue
    }
    record.methods.push(method)
    replace(target, method)
    if (method.own !== undefined) {
      // What the function carries, such as the calls a spy recorded, is read through its wrapper.
      Object.setPrototypeOf(target[method.prop], method.own)
    }
  }
}

function replace(target: Record<string | symbol, unknown>, method: AdvisedMethod): void {
  const { prop, own } = method
  if (own === undefined) {
    // A plain read: `Reflect.get` with the instance as receiver costs about a fifth of an advised call.
    const proto = Object.getPrototypeOf(target) as Record<string | symbol, Function>
    Object.defineProperty(target, prop, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: function (this: unknown, ...args: unknown[]) {
        return executeChain(target, proto[prop], prop, args, method.advice)
      },
    })
  } else {
    Object.defineProperty(target, prop, {
      value: function (this: unknown, ...args: unknown[]) {
        return executeChain(target, own, prop, args, method.advice)
      },
    })
  }
}

// Another binding may supply an instance an aspect depends on: what bars the aspect is the instance.
function allowed(advice: readonly Advice[], barred: ReadonlySet<WeavingEntry> = new Set()): readonly Advice[] {
  return barred.size === 0
    ? advice
    : advice.filter(({ entry, aspect }) => !(aspect instanceof SuppliedAspect && barred.has(entry)))
}

// The advice of a method once `incoming` joins it. An aspect advises it once: the class a binding names speaks before
// the instance's own, and the aspects another container added give way.
function joined(current: readonly Advice[], incoming: readonly Advice[], named: boolean): readonly Advice[] {
  const kept = current.filter(
    ({ entry, aspect }) =>
      !(aspect instanceof SuppliedAspect) ||
      incoming.every(other => {
        const foreign = other.aspect instanceof SuppliedAspect && other.aspect.weaving !== aspect.weaving
        return !foreign && !(named && other.entry === entry)
      }),
  )
  const missing = incoming.filter(({ entry }) => !kept.some(other => other.entry === entry))

  return missing.length === 0 ? kept : [...kept, ...missing].sort((a, b) => byOrder(a.entry, b.entry))
}

// The members of the method map that are methods of `instance`: data properties holding a function, found by their
// nearest descriptor without reading them.
function advisedMethods(instance: object, adviceMap: AdviceMap): AdvisedMethod[] {
  const advised: AdvisedMethod[] = []
  for (const [prop, advice] of adviceMap) {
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
function proxied(instance: Record<string | symbol, unknown>, methods: readonly AdvisedMethod[]): object {
  const wrappers = new Map<string | symbol, { readonly method: Function; readonly wrapper: Function }>()
  const proxy: Record<string | symbol, unknown> = new Proxy(instance, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      const advised = methods.find(method => method.prop === prop)
      if (advised === undefined || typeof value !== 'function') {
        return value
      }

      let entry = wrappers.get(prop)
      if (entry?.method !== value) {
        const method = value
        entry = {
          method,
          wrapper: function (...args: unknown[]) {
            return executeChain(proxy, method, prop, args, advised.advice)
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
  descriptor: BindingDescriptor,
  cls: AnyClass,
): Map<string | symbol, WeavingEntry[]> {
  const map = new Map<string | symbol, WeavingEntry[]>()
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
    const selected: WeavingEntry[] = []
    for (const e of entries) {
      if (e.methods === null) {
        selected.push(e)
      } else if (typeof e.methods === 'function') {
        if (e.methods(method, descriptor, cls)) {
          selected.push(e)
        }
      } else if (e.methods.has(method)) {
        selected.push(e)
      }
    }
    if (selected.length > 0) {
      map.set(method, selected)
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

  const { cls, aspect: given } = advice[i]
  if (given instanceof SuppliedAspect) {
    return runSupplied(given, target, method, methodName, advice, i, a)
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

// A hook may call what its aspect advises, and stop on a condition of its own. One this deep does not stop.
const MAX_HOOK_DEPTH = 100

// The step of an aspect added to an instance. Its hook may reach that instance where no injection tells, and call itself
// without end. A hook that proceeds hands over to the method: what the method calls is no part of it.
function runSupplied(
  given: SuppliedAspect,
  target: any,
  method: Function,
  methodName: string | symbol,
  advice: readonly Advice[],
  i: number,
  a: unknown[],
): unknown {
  const { cls } = advice[i]
  const aspect = given.get()
  if (aspect === undefined) {
    return runStep(target, method, methodName, advice, i + 1, a)
  }
  if (given.refused || given.depth >= MAX_HOOK_DEPTH) {
    given.refused = true
    throw endlessHook(aspect, cls, methodName)
  }

  const jp: JoinPoint<any> = {
    methodName,
    target,
    ctor: cls,
    args: a,
    proceed(...n: unknown[]) {
      const { depth } = given
      given.depth = Math.max(0, depth - 1)
      try {
        return runStep(target, method, methodName, advice, i + 1, n.length ? n : jp.args)
      } finally {
        given.depth = depth
      }
    },
  }

  given.depth++
  try {
    return runAspect(aspect, jp)
  } finally {
    given.depth--
    if (given.depth === 0) {
      given.refused = false
    }
  }
}

function endlessHook(aspect: MethodAspect, cls: AnyClass, methodName: string | symbol): ErrInvalidAspect {
  const name = aspect.constructor.name
  const method = `${cls.name}.${String(methodName)}`
  return new ErrInvalidAspect(
    errMessage(
      `Cannot call "${method}": a hook of the aspect "${name}" calls it, and "${name}" advises it, without end`,
    )
      .solutions(
        `Inject "${cls.name}" in "${name}" instead of getting it from the container in the hook: an aspect does not advise what it is injected with`,
        `Leave "${method}" out of the pointcut of "${name}", or remove the annotation that selects it`,
      )
      .reference('@caffeinejs/di', ErrInvalidAspect)
      .build(),
  )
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
  return {
    ...pointcut(
      (_descriptor, cls) => isAnnotated(cls, annotation),
      (member, _descriptor, cls) =>
        reflect.effective(cls, annotation as Annotation<unknown, never>, member) !== undefined,
    ),
    annotations: [annotation],
  }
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
