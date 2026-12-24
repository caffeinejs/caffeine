import { runGuards, type CompiledGuard } from '@caffeinejs/application/framework'

import type { IContext } from '../../context.js'
import { httpGuardDenial, type Guard, type GuardTarget } from '../guards/guard.js'
import type { HookBatch } from '../lifecycle/batch.js'
import {
  callbackEntry,
  REQUEST_HOOK_NAMES,
  type ErrorEntry,
  type HookEntry,
  type RequestHookName,
  type SendEntry,
  type ValueEntry,
} from '../lifecycle/lifecycle.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import type { VarsEntry } from '../routing/programmatic/vars.js'
import type { CompiledHooks, IRouteGroup } from '../routing/route.js'
import type { Context } from './context.js'

/** One flat array per request point: what a route runs. */
export interface StoreHooks {
  readonly onRequest: readonly HookEntry<Context>[]
  readonly onBeforeValidation: readonly ValueEntry<Context>[]
  readonly onBeforeHandler: readonly HookEntry<Context>[]
  readonly onAfterHandler: readonly ValueEntry<Context>[]
  readonly onSend: readonly SendEntry<Context>[]
  readonly onResponse: readonly HookEntry<Context>[]
  readonly onError: readonly ErrorEntry<Context>[]
  readonly onRequestAborted: readonly HookEntry<Context>[]
  readonly onRequestEnd: readonly HookEntry<Context>[]
}

/**
 * Compiles one level once, the server's root or one scope at one path: per point, each batch's hooks in the order
 * written.
 */
export function compileLevel(batches: readonly HookBatch[]): StoreHooks {
  const hooks = empty()

  for (const batch of batches) {
    for (const point of REQUEST_HOOK_NAMES) {
      const fns = batch.request[point] as readonly ((...args: never[]) => unknown)[]
      if (fns.length > 0) {
        push(hooks, point, fns)
      }
    }
  }

  return hooks
}

/**
 * A route's hooks in the program's fixed order: the server's root level, each scope outermost first, the group's own
 * `onRequest`, the route's compiled hooks, then what `onRoute` added, then what it added at position `'last'`. What fills
 * `ctx.vars`, then the guards, sit at `onBeforeValidation`, between the scopes and the compiled hooks. What `onRoute`
 * added at `'first'` runs ahead of every other `onSend` entry.
 */
export function composeRouteHooks(input: {
  readonly root: StoreHooks
  readonly scopes: readonly StoreHooks[]
  readonly group: IRouteGroup<Context>
  readonly vars: readonly VarsEntry[] | undefined
  readonly guards: readonly CompiledGuard<Guard>[] | undefined
  readonly target: GuardTarget
  readonly compiled: CompiledHooks<Context> | undefined
  readonly added: AuthoredHooks
  readonly first: AuthoredHooks
  readonly last: AuthoredHooks
}): StoreHooks {
  const { added, first, last } = input

  // Nothing of the route's own: it runs the server's hooks, shared rather than copied.
  if (ownsNoHooks(input)) {
    return input.root
  }

  const hooks = empty()

  for (const level of [input.root, ...input.scopes]) {
    for (const point of REQUEST_HOOK_NAMES) {
      ;(hooks[point] as unknown[]).push(...level[point])
    }
  }

  const groupHook = input.group.onRequest
  if (groupHook !== undefined) {
    hooks.onRequest.push(callbackEntry<Context>((ctx, done) => groupHook(ctx, ctx, done)))
  }

  hooks.onBeforeValidation.push(...(input.vars ?? []))

  const guards = input.guards
  if (guards !== undefined && guards.length > 0) {
    const target = input.target

    hooks.onBeforeValidation.push(
      callbackEntry<Context>((ctx, done) =>
        // A guard that settles after the route timeout expired the request hands on to no other: the stages after
        // this one stop on the expiry too.
        runGuards(guards, { kind: 'http', context: ctx, target }, httpGuardDenial, done, () => !ctx.expired),
      ),
    )
  }

  const compiled = input.compiled
  if (compiled !== undefined) {
    for (const point of REQUEST_HOOK_NAMES) {
      // The engine's context is also the request the route is compiled against.
      for (const entry of compiled[point] as readonly ((req: Context, ctx: IContext, arg: unknown) => unknown)[]) {
        ;(hooks[point] as unknown[]).push((ctx: Context, arg: unknown) => entry(ctx, ctx, arg))
      }
    }
  }

  for (const point of REQUEST_HOOK_NAMES) {
    push(hooks, point, (added[point] ?? []) as readonly ((...args: never[]) => unknown)[])
    push(hooks, point, (last[point] ?? []) as readonly ((...args: never[]) => unknown)[])
  }

  const placedFirst = first.onSend ?? []
  if (placedFirst.length > 0) {
    ;(hooks.onSend as unknown[]).splice(0, 0, ...placedFirst)
  }

  return hooks
}

function ownsNoHooks(input: Parameters<typeof composeRouteHooks>[0]): boolean {
  const { added, first, last } = input
  return (
    input.scopes.every(level => REQUEST_HOOK_NAMES.every(point => level[point].length === 0)) &&
    input.group.onRequest === undefined &&
    !input.vars?.length &&
    !input.guards?.length &&
    input.compiled === undefined &&
    REQUEST_HOOK_NAMES.every(point => !added[point]?.length && !first[point]?.length && !last[point]?.length)
  )
}

type Mutable = { [K in keyof StoreHooks]: StoreHooks[K] extends readonly (infer E)[] ? E[] : never }

function empty(): Mutable {
  return {
    onRequest: [],
    onBeforeValidation: [],
    onBeforeHandler: [],
    onAfterHandler: [],
    onSend: [],
    onResponse: [],
    onError: [],
    onRequestAborted: [],
    onRequestEnd: [],
  }
}

// Hooks written against `IContext`, called with the engine's context.
function push(hooks: Mutable, point: RequestHookName, fns: readonly ((...args: never[]) => unknown)[]): void {
  ;(hooks[point] as unknown[]).push(...fns)
}
