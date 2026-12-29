import type { RouteContract, Routes } from './contract.js'
import type { FileHelpers } from './files.js'
import type { CallInit, VerbCall } from './init.js'
import type { BrewResponseOf } from './response.js'
import type { Verb } from './verbs.js'

/** A path split into its segments: `/pets/:id` becomes `['pets', ':id']`, `/` becomes `[]`. */
export type Split<P extends string> = P extends `/${infer Rest}`
  ? Split<Rest>
  : P extends `${infer Head}/${infer Tail}`
    ? [Head, ...Split<Tail>]
    : P extends ''
      ? []
      : [P]

/** A route part-way through the walk: what is left of its path, and the route itself. */
type Entry<S extends readonly string[], R extends RouteContract> = { segs: S; route: R }

/** Any entry, as the constraint every walk step carries. */
type AnyEntry = Entry<readonly string[], RouteContract>

/** Every route as an entry of the tree, but one whose last segment is empty, which `$request` reaches. */
type EntriesOf<R> = R extends RouteContract
  ? R['path'] extends '/'
    ? Entry<Split<R['path']>, R>
    : R['path'] extends `${string}/`
      ? never
      : Entry<Split<R['path']>, R>
  : never

/** The name a segment binds when it is one parameter alone, as the router reads the path, and `never` otherwise. */
type LoneName<H extends string> = H extends '*' ? '*' : H extends `:${infer S}` ? Lone<OptionalBody<S>> : never

// The router reads a trailing `?` as optional only on a segment that holds no constraint.
type OptionalBody<S extends string> = S extends `${infer Body}?`
  ? S extends `${string}${'(' | ')'}${string}`
    ? S
    : Body
  : S

// The name `S` starts with, when nothing but a constraint follows it.
type Lone<S extends string> = S extends `${ParamName<S>}${infer Rest}`
  ? Rest extends ''
    ? ParamName<S>
    : IsConstraint<Rest> extends true
      ? ParamName<S>
      : never
  : never

// A name ends at `(`, `-` or `.`, as the router ends it.
type ParamName<S extends string> = Before<Before<Before<S, '('>, '-'>, '.'>

type Before<S extends string, C extends string> = S extends `${infer Head}${C}${string}` ? Head : S

// Whether `S` is one constraint and nothing after it: its first `(` balanced by its last character, as the router
// balances parentheses, nested ones counted and a `\` escaping the character after it.
type IsConstraint<S extends string, Open extends 0[] = []> = S extends `${infer C}${infer Rest}`
  ? C extends '\\'
    ? IsConstraint<Rest extends `${string}${infer Escaped}` ? Escaped : '', Open>
    : C extends '('
      ? IsConstraint<Rest, [...Open, 0]>
      : C extends ')'
        ? Open extends [0]
          ? Rest extends ''
            ? true
            : false
          : Open extends [0, ...infer Outer extends 0[]]
            ? IsConstraint<Rest, Outer>
            : false
        : Open extends []
          ? false
          : IsConstraint<Rest, Open>
  : false

type Head<E extends AnyEntry> = E extends { segs: readonly [infer H extends string, ...string[]] } ? H : never

/**
 * One node of the client: the verbs that end here, and the named segments and the parameter that continue from here.
 */
export type Node<E extends AnyEntry, Reserved extends string = never> = Terminal<E> &
  StaticChildren<E, Reserved> &
  ParamChild<E>

/** The verbs of the routes whose path ends at this node. */
type Terminal<E extends AnyEntry> = {
  [R in Extract<E, { segs: readonly [] }>['route'] as Extract<Lowercase<R['method']>, Verb>]: VerbCall<R>
}

/** The named segments continuing from here, without those that only `$request` reaches. */
type StaticChildren<E extends AnyEntry, Reserved extends string> = {
  // The proxy never reads a verb, `then` or a reserved name as a segment, and a `:` marks a parameter or an escape.
  [K in Exclude<Extract<Head<E>, string>, `${string}:${string}` | '*' | Verb | 'then' | Reserved>]: Node<Advance<E, K>>
}

type Advance<E extends AnyEntry, K extends string> = E extends {
  segs: readonly [K, ...infer T extends readonly string[]]
  route: infer R extends RouteContract
}
  ? Entry<T, R>
  : never

/** Entries whose next segment is one parameter alone. */
type ParamEntries<E extends AnyEntry> = E extends { segs: readonly [infer H extends string, ...string[]] }
  ? [LoneName<H>] extends [never]
    ? never
    : E
  : never

/** The call that supplies the next path parameter, typed as the route's own params type it. */
type ParamChild<E extends AnyEntry> = [ParamEntries<E>] extends [never]
  ? unknown
  : (params: ParamArg<ParamEntries<E>>) => Node<AdvanceAny<ParamEntries<E>>>

type ParamArg<E extends AnyEntry> = E extends {
  segs: readonly [infer H extends string, ...string[]]
  route: infer R extends RouteContract
}
  ? Pick<R['params'], Extract<LoneName<H>, keyof R['params']>>
  : never

type AdvanceAny<E extends AnyEntry> = E extends {
  segs: readonly [string, ...infer T extends readonly string[]]
  route: infer R extends RouteContract
}
  ? Entry<T, R>
  : never

/**
 * Addresses a route by method and path, for what property access cannot reach, such as a segment named like a verb, one
 * with text beside its parameter, another method, or a path chosen at run time.
 */
export interface RawCall<R extends RouteContract> {
  $request<M extends R['method'], P extends Extract<R, { method: M }>['path']>(
    method: M,
    path: P,
    ...args: RawArgs<Extract<R, { method: M; path: P }>>
  ): Promise<BrewResponseOf<Extract<R, { method: M; path: P }>>>
}

type RawArgs<R extends RouteContract> =
  Partial<RawInit<R>> extends RawInit<R> ? [init?: RawInit<R>] : [init: RawInit<R>]

// A path whose parameters may all be left out may be addressed with no params at all. Asked of the empty object
// rather than of `Partial`, so the parameters of an optional segment stay together: all of them, or none.
type RawInit<R extends RouteContract> = CallInit<R> &
  ([keyof R['params']] extends [never]
    ? { params?: undefined }
    : Record<never, never> extends R['params']
      ? { params?: R['params'] }
      : { params: R['params'] })

/** The client: the route tree, plus the escape hatch and the file helpers, which keep their names at the root. */
export type BrewClient<T> = Node<EntriesOf<Routes<T>>, '$request' | keyof FileHelpers> &
  RawCall<Routes<T>> &
  FileHelpers
