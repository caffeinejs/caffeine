import type { ObjectInjectionSpec } from '@caffeinejs/di'

import type { IContext } from '../../../context.js'
import { andThen, type HookEntry } from '../../lifecycle/lifecycle.js'
import type { Simplify } from './types.js'

/** A function given to `.vars(...)`: handed the request's context, then its services, and returns what it adds. */
export type VarsFunction<V, C, D, O> = (ctx: IContext<V, C>, deps: D) => O

/** How a function's type shows that it returned the context, as the context's chained methods do. */
export type ReturnedContext = { readonly req: unknown; status: (code: number) => unknown }

/**
 * What a `.vars(...)` function returns: an object of values, the context, which ends the request, or a promise of either. Nothing else is accepted: not a function that returns nothing, a `Response` or an `Error`. An
 * instance of a class or a value typed as an interface is spread into an object.
 */
export type VarsResult = MaybePromise<Record<string, unknown> | IContext<any, any, any, any, any, any>>

type MaybePromise<T> = T | PromiseLike<T>

/** What a `.vars(...)` function returning `O` adds to `ctx.vars`: the context, which ends the request, adds nothing. */
export type AddedVars<O> = Exclude<Awaited<O>, ReturnedContext>

/** `V` with what `A` adds, an entry of `A` replacing the one `V` has under the same name. */
export type MergeVars<V, A> = [A] extends [never] ? V : Simplify<Omit<V, keyof A> & A>

/** One `.vars(...)` call, as its router or route records it. */
export interface VarsStep {
  readonly fn: VarsFunction<any, any, any, unknown>
  /** What this function alone is given. Without it, the function is given what its router or route injects. */
  readonly services?: ObjectInjectionSpec
  /** What its router or route had injected when the call was made. */
  readonly injection?: ObjectInjectionSpec
}

/** What a `.vars(...)` call was given: nothing, a function, or its services and a function. */
export type VarsArgs = [] | [fn: VarsStep['fn']] | [services: ObjectInjectionSpec, fn: VarsStep['fn']]

/** What a `.vars(...)` call records: nothing when it only declares a type. */
export function varsSteps(args: VarsArgs, injection: ObjectInjectionSpec | undefined): VarsStep[] {
  switch (args.length) {
    case 0:
      return []
    case 1:
      return [{ fn: args[0], injection }]
    case 2:
      return [{ fn: args[1], services: args[0] }]
  }
}

/** One `.vars(...)` function as a route runs it. */
export type VarsEntry = HookEntry<IContext>

/** Calls `fn` for a request and keeps what it returns on `ctx.vars`. The context, returned, ends the request. */
export function varsEntry(fn: VarsStep['fn'], deps: unknown): VarsEntry {
  return ctx =>
    andThen(ctx, fn(ctx, deps), added => {
      if (added !== ctx) {
        Object.assign(ctx.vars, added)
      } else if (!ctx.sent) {
        ctx.body()
      }
    })
}
