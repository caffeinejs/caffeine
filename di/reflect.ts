import { ErrInvalidDecorator } from './errors.js'
import { errMessage } from './internal/util/errutil/index.js'
import { Keys } from './symbols.js'
import type { AnyClass, ClassMember } from './types.js'

/**
 * Where an annotation applies: the class itself or one kind of class member.
 */
export type AnnotationTarget = 'class' | 'method' | 'field' | 'accessor' | 'getter' | 'setter'

declare const annotationTypes: unique symbol

/**
 * The key {@link reflect} reads an annotation by, with `V` its value and `K` where it applies. A decorator written by
 * hand becomes its own key by declaring its type as an intersection with this one.
 *
 * @example
 * ```ts
 * type AsyncMethod = (...args: any[]) => Promise<unknown>
 *
 * const Retry: ((
 *   attempts: number,
 * ) => (target: AsyncMethod, context: ClassMethodDecoratorContext<unknown, AsyncMethod>) => void) &
 *   Annotation<number, 'method'> = attempts => (_target, context) => {
 *   reflect.annotate(context, Retry, attempts)
 * }
 *
 * reflect.get(Client, Retry, 'fetch') // number | undefined
 * ```
 */
export interface Annotation<V = unknown, K extends AnnotationTarget = AnnotationTarget> {
  readonly [annotationTypes]?: { readonly value: V; readonly on: (target: K) => void }
}

// What `createAnnotation` stores on an annotation for `reflect` to enforce.
export interface AnnotationOptions {
  readonly targets?: readonly AnnotationTarget[]
  readonly inherit?: 'nearest' | 'own' | 'accumulate'
  readonly combine?: (outer: unknown, inner: unknown) => unknown
  readonly static?: boolean
  readonly private?: boolean
}

// Registered, so a second copy of this module reads what a first copy stored.
export const kAnnotationOptions = Symbol.for('@caffeinejs/di:annotation')

type AnyContext = ClassDecoratorContext | ClassMemberDecoratorContext

type MetadataKey = symbol | Annotation<unknown, never>

type TargetOf<X> = X extends ClassDecoratorContext
  ? 'class'
  : X extends ClassMethodDecoratorContext
    ? 'method'
    : X extends ClassFieldDecoratorContext
      ? 'field'
      : X extends ClassAccessorDecoratorContext
        ? 'accessor'
        : X extends ClassGetterDecoratorContext
          ? 'getter'
          : X extends ClassSetterDecoratorContext
            ? 'setter'
            : never

type OnClass<V> = Annotation<V, 'class'>

type OnMember<V> =
  | Annotation<V, 'method'>
  | Annotation<V, 'field'>
  | Annotation<V, 'accessor'>
  | Annotation<V, 'getter'>
  | Annotation<V, 'setter'>

// A class autocompletes its member names; any other target takes a name.
type MemberOf<T> = T extends AnyClass ? ClassMember<T> : string | symbol

interface Entry {
  class?: unknown
  members?: Map<string | symbol, unknown>
  statics?: Map<string | symbol, unknown>
}

type Store = Map<MetadataKey, Entry>

interface MemberOptions {
  /** Addresses the static member of that name instead of the instance member. */
  readonly static?: boolean
}

function slotOf(entry: Entry | undefined, member: PropertyKey | undefined, isStatic: boolean): unknown {
  if (entry === undefined) {
    return undefined
  }

  if (member === undefined) {
    return entry.class
  }

  return (isStatic ? entry.statics : entry.members)?.get(member as string | symbol)
}

function slotsOf(entry: Entry | undefined, isStatic: boolean): Iterable<[string | symbol, unknown]> {
  return (isStatic ? entry?.statics : entry?.members) ?? []
}

function writeMember(entry: Entry, member: string | symbol, isStatic: boolean, value: unknown): void {
  const slotsKey = isStatic ? 'statics' : 'members'
  const slots = entry[slotsKey] ?? new Map<string | symbol, unknown>()
  entry[slotsKey] = slots
  slots.set(member, value)
}

function optionsOf(key: MetadataKey): AnnotationOptions | undefined {
  if (typeof key === 'symbol') {
    return undefined
  }

  return (key as Record<symbol, AnnotationOptions | undefined>)[kAnnotationOptions]
}

function checkTarget(context: AnyContext, key: MetadataKey, memberName: string | symbol | undefined): void {
  const options = optionsOf(key)
  if (options === undefined) {
    return
  }

  const targets = options.targets
  if (targets !== undefined) {
    if (memberName === undefined) {
      if (!targets.includes(context.kind)) {
        throw new ErrInvalidDecorator(
          errMessage(
            `Cannot apply an annotation to ${context.kind} "${String(context.name)}": it only applies to ${targets.join(', ')}`,
          )
            .reference('@caffeinejs/di', ErrInvalidDecorator)
            .build(),
        )
      }
    } else if (!targets.some(target => target !== 'class')) {
      throw new ErrInvalidDecorator(
        errMessage(
          `Cannot apply an annotation to member "${String(memberName)}": it only applies to ${targets.join(', ')}`,
        )
          .reference('@caffeinejs/di', ErrInvalidDecorator)
          .build(),
      )
    }
  }

  // A write that names a member is not checked: its context belongs to the decorated member.
  if (memberName === undefined && context.kind !== 'class') {
    checkModifiers(context, options)
  }
}

function checkModifiers(context: ClassMemberDecoratorContext, options: AnnotationOptions): void {
  const kind = context.kind
  const name = String(context.name)

  if (options.static === false && context.static) {
    throw refused(`static ${kind} "${name}": it only applies to instance members`, `Move it to an instance ${kind}`)
  }

  if (options.static === true && !context.static) {
    throw refused(`instance ${kind} "${name}": it only applies to static members`, `Move it to a static ${kind}`)
  }

  if (options.private === false && context.private) {
    throw refused(`private ${kind} "${name}": it only applies to public members`, `Make it a public ${kind}, without #`)
  }

  if (options.private === true && !context.private) {
    throw refused(`public ${kind} "${name}": it only applies to private members`, `Make it a private ${kind}, with #`)
  }
}

function refused(member: string, solution: string): ErrInvalidDecorator {
  return new ErrInvalidDecorator(
    errMessage(`Cannot apply an annotation to ${member}`)
      .solutions(solution)
      .reference('@caffeinejs/di', ErrInvalidDecorator)
      .build(),
  )
}

// Every decorator context, of every kind and under every emitter in use, carries these three.
function isContext(target: object): target is AnyContext {
  const candidate = target as { kind?: unknown; addInitializer?: unknown }
  return (
    typeof target === 'object' &&
    typeof candidate.kind === 'string' &&
    'metadata' in target &&
    typeof candidate.addInitializer === 'function'
  )
}

function metadataOf(target: object): DecoratorMetadata | null | undefined {
  if (!Object.hasOwn(target, Symbol.metadata)) {
    return undefined
  }

  return (target as { [Symbol.metadata]?: DecoratorMetadata | null })[Symbol.metadata]
}

function entryIn(metadata: DecoratorMetadata | null | undefined, key: MetadataKey): Entry | undefined {
  if (metadata == null || !Object.hasOwn(metadata, Keys.kMetadata)) {
    return undefined
  }

  return (metadata[Keys.kMetadata] as Store).get(key)
}

function ownEntry(target: object, key: MetadataKey): Entry | undefined {
  return entryIn(metadataOf(target), key)
}

// The entry `key` has in `metadata`, created along with the store when missing.
function entryFor(metadata: DecoratorMetadataObject, key: MetadataKey): Entry {
  if (!Object.hasOwn(metadata, Keys.kMetadata)) {
    metadata[Keys.kMetadata] = new Map()
  }

  const store = metadata[Keys.kMetadata] as Store
  let entry = store.get(key)
  if (!entry) {
    entry = {}
    store.set(key, entry)
  }

  return entry
}

// A class walks its constructors; an object walks its prototypes. Neither reaches the built-ins.
function isLink(link: object | null): link is object {
  return link !== null && link !== Function.prototype && link !== Object.prototype
}

function chainOf(target: object): object[] {
  const chain: object[] = []
  for (let link: object | null = target; isLink(link); link = Object.getPrototypeOf(link) as object | null) {
    chain.push(link)
  }

  return chain
}

function nearest(target: object, key: MetadataKey, member: PropertyKey | undefined, isStatic: boolean): unknown {
  for (let link: object | null = target; isLink(link); link = Object.getPrototypeOf(link) as object | null) {
    const value = slotOf(ownEntry(link, key), member, isStatic)
    if (value !== undefined) {
      return value
    }
  }

  return undefined
}

// `values` runs from the target to its farthest base; folding starts at the base.
function fold(values: unknown[], combine: ((outer: unknown, inner: unknown) => unknown) | undefined): unknown {
  if (values.length === 0 || combine === undefined) {
    return values[0]
  }

  return values.reduceRight((outer, inner) => combine(outer, inner))
}

// Reads a target slot or a member slot through the annotation's `inherit` rule.
function resolve(target: object, key: MetadataKey, member: PropertyKey | undefined, isStatic: boolean): unknown {
  const options = optionsOf(key)

  switch (options?.inherit) {
    case 'own':
      return slotOf(ownEntry(target, key), member, isStatic)
    case 'accumulate': {
      const values: unknown[] = []
      for (const link of chainOf(target)) {
        const value = slotOf(ownEntry(link, key), member, isStatic)
        if (value !== undefined) {
          values.push(value)
        }
      }

      return fold(values, options.combine)
    }
    default:
      return nearest(target, key, member, isStatic)
  }
}

function read(target: object, key: MetadataKey, member: PropertyKey | undefined, isStatic: boolean): unknown {
  if (isContext(target)) {
    return slotOf(entryIn(target.metadata, key), member, isStatic)
  }

  return resolve(target, key, member, isStatic)
}

// The entries `members` reads, nearest first: a context's own, otherwise the chain under the
// annotation's `inherit` rule.
function entriesOf(target: object, key: MetadataKey, policy: AnnotationOptions | undefined): (Entry | undefined)[] {
  if (isContext(target)) {
    return [entryIn(target.metadata, key)]
  }

  return (policy?.inherit === 'own' ? [target] : chainOf(target)).map(link => ownEntry(link, key))
}

// Every value of each member name, from the nearest declaration to the farthest.
function valuesByName(entries: (Entry | undefined)[], isStatic: boolean): Map<string | symbol, unknown[]> {
  const byName = new Map<string | symbol, unknown[]>()
  for (const entry of entries) {
    for (const [name, value] of slotsOf(entry, isStatic)) {
      if (value === undefined) {
        continue
      }

      const values = byName.get(name)
      if (values === undefined) {
        byName.set(name, [value])
      } else {
        values.push(value)
      }
    }
  }

  return byName
}

/**
 * Writes `value` under `key` for the class or the member being decorated, never for a base class.
 *
 * @param memberName - Writes to that member instead.
 * @param options - With `memberName`, `{ static: true }` writes to the static member.
 * @throws {@link ErrInvalidDecorator} when the annotation does not apply to what is decorated.
 */
function annotate<X extends AnyContext, V = unknown, N extends string | symbol | undefined = undefined>(
  context: X,
  key: symbol | ([N] extends [undefined] ? Annotation<V, TargetOf<X>> : OnMember<V>),
  value: NoInfer<V>,
  memberName?: N,
  options?: MemberOptions,
): void {
  const k = key as MetadataKey
  checkTarget(context, k, memberName)

  const entry = entryFor(context.metadata, k)
  if (memberName !== undefined) {
    writeMember(entry, memberName, options?.static === true, value)
  } else if (context.kind === 'class') {
    entry.class = value
  } else {
    writeMember(entry, context.name, context.static, value)
  }
}

/**
 * Writes `value` under `key` outside a decorator, on a class or any extensible object, without checking the targets of
 * the annotation.
 */
function set<T>(target: object, key: symbol, value: T, member?: PropertyKey, options?: MemberOptions): void
function set<V>(target: object, key: OnClass<V>, value: NoInfer<V>): void
function set<V>(
  target: object,
  key: OnMember<V>,
  value: NoInfer<V>,
  member: string | symbol,
  options?: MemberOptions,
): void
function set(target: object, key: MetadataKey, value: unknown, member?: PropertyKey, options?: MemberOptions): void {
  let metadata = metadataOf(target)
  if (metadata == null) {
    metadata = Object.create(null) as DecoratorMetadataObject
    Object.defineProperty(target, Symbol.metadata, {
      value: metadata,
      configurable: true,
      enumerable: true,
      writable: true,
    })
  }

  const entry = entryFor(metadata, key)
  if (member === undefined) {
    entry.class = value
  } else {
    writeMember(entry, member as string | symbol, options?.static === true, value)
  }
}

/**
 * The value stored under a symbol for `target`, or with `member` for that member alone. An instance does not read the
 * annotations of its class: pass the class.
 */
function get<T>(target: object, key: symbol): T | undefined
function get<T>(target: object, key: symbol, member: PropertyKey, options?: MemberOptions): T | undefined
/**
 * The value of an annotation for `target`, or with `member` for that member alone. An instance does not read the
 * annotations of its class: pass the class.
 */
function get<V>(target: object, key: OnClass<V>): V | undefined
function get<TTarget extends object, V>(
  target: TTarget,
  key: OnMember<V>,
  member: MemberOf<TTarget>,
  options?: MemberOptions,
): V | undefined
function get(target: object, key: MetadataKey, member?: PropertyKey, options?: MemberOptions): unknown {
  return read(target, key, member, options?.static === true)
}

/** The value of each member that carries `key`, by member name. */
function members<T>(target: object, key: symbol, options?: MemberOptions): Map<string | symbol, T>
function members<V>(target: object, key: OnMember<V>, options?: MemberOptions): Map<string | symbol, V>
function members(target: object, key: MetadataKey, options?: MemberOptions): Map<string | symbol, unknown> {
  const policy = isContext(target) ? undefined : optionsOf(key)
  const result = new Map<string | symbol, unknown>()
  for (const [name, values] of valuesByName(entriesOf(target, key, policy), options?.static === true)) {
    result.set(name, policy?.inherit === 'accumulate' ? fold(values, policy.combine) : values[0])
  }

  return result
}

/**
 * The value in effect for `member`: its own or else the class's, joined by the annotation's `combine` rule when both
 * exist. A member value from a base class wins over a class value from a subclass.
 */
function effective<T>(target: object, key: symbol, member: PropertyKey, options?: MemberOptions): T | undefined
function effective<TTarget extends object, V>(
  target: TTarget,
  key: Annotation<V, never>,
  member: MemberOf<TTarget>,
  options?: MemberOptions,
): V | undefined
function effective(target: object, key: MetadataKey, member: PropertyKey, options?: MemberOptions): unknown {
  const inner = resolve(target, key, member, options?.static === true)
  const outer = resolve(target, key, undefined, false)
  const combine = optionsOf(key)?.combine

  if (inner !== undefined && outer !== undefined && combine !== undefined) {
    return combine(outer, inner)
  }

  return inner !== undefined ? inner : outer
}

/** The array of the class followed by the array of `member`. */
function merge<T>(target: object, key: symbol, member: PropertyKey, options?: MemberOptions): T[]
function merge<TTarget extends object, T>(
  target: TTarget,
  key: Annotation<T[], never>,
  member: MemberOf<TTarget>,
  options?: MemberOptions,
): T[]
function merge(target: object, key: MetadataKey, member: PropertyKey, options?: MemberOptions): unknown[] {
  const classValue = resolve(target, key, undefined, false) as unknown[] | undefined
  const memberValue = resolve(target, key, member, options?.static === true) as unknown[] | undefined

  return [...(classValue ?? []), ...(memberValue ?? [])]
}

// Whether `target` carries `key` at class level or on any instance or static member, under the
// annotation's `inherit` rule. Shared with the container.
export function isAnnotated(target: object, key: symbol | Annotation<unknown, never>): boolean {
  return (
    resolve(target, key, undefined, false) !== undefined ||
    members(target, key as symbol).size > 0 ||
    members(target, key as symbol, { static: true }).size > 0
  )
}

// Whether a decorator of the class being defined already wrote the slot `context` addresses, even
// with `undefined`. Shared with createAnnotation, which refuses a second application.
export function isWritten(context: AnyContext, key: symbol | Annotation<unknown, never>): boolean {
  const entry = entryIn(context.metadata, key)
  if (entry === undefined) {
    return false
  }

  if (context.kind === 'class') {
    return Object.hasOwn(entry, 'class')
  }

  return (context.static ? entry.statics : entry.members)?.has(context.name) === true
}

/**
 * Reads and writes decorator metadata, by symbol or {@link Annotation}. A subclass reads what its base classes declare,
 * and the nearest declaration wins, unless the annotation has an `inherit` rule.
 */
export const reflect = {
  annotate,
  set,
  get,
  effective,
  merge,
  members,
}
