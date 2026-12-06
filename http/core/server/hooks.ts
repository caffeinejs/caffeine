import { runGuards, type CompiledGuard } from '@caffeinejs/application/framework'

import type { IContext } from '../../context.js'
import { httpGuardDenial, type Guard, type GuardContext, type GuardTarget } from '../guards/guard.js'
import { HookBatch } from '../lifecycle/batch.js'
import {
  assertHookName,
  callbackEntry,
  REQUEST_HOOK_NAMES,
  type ErrorEntry,
  type HookEntry,
  type RequestHookName,
  type SendEntry,
} from '../lifecycle/lifecycle.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import { compileChain } from '../middleware/chain.js'
import type { ResolvedMiddleware } from '../middleware/use_list.js'
import type { CompiledHooks, IRouteGroup } from '../routing/route.js'
import type { Context } from './context.js'
import type { ResolvedServerSettings } from './settings.js'

/** One flat array per request point: what a route runs. */
export interface StoreHooks {
  readonly onRequest: readonly HookEntry<Context>[]
  readonly onBeforeHandler: readonly HookEntry<Context>[]
  readonly onSend: readonly SendEntry<Context>[]
  readonly onResponse: readonly HookEntry<Context>[]
  readonly onError: readonly ErrorEntry<Context>[]
  readonly onRequestAborted: readonly HookEntry<Context>[]
  readonly onRequestEnd: readonly HookEntry<Context>[]
}

/** What a level runs, in the order written: a batch of hooks a plugin added, or one middleware. */
export type LevelStep = HookBatch | ResolvedMiddleware

/** One level in front of routes, the server's root or one scope at one path, in the order written. */
export interface LevelInput {
  /** Each middleware's path already joined to the scope's path. */
  readonly steps: readonly LevelStep[]
  /** The batches among `steps`, in order: their `onRoute` and server hooks. */
  readonly batches: readonly HookBatch[]
}

/** The level of `steps`. */
export function levelInput(steps: readonly LevelStep[]): LevelInput {
  return { steps, batches: steps.filter(step => step instanceof HookBatch) }
}

/**
 * Compiles one level once, in the order written: per point, each batch's hooks where the batch stands, and one chain
 * per run of consecutive middleware.
 *
 * @throws ErrConfiguration for a middleware at a point that is not a request hook.
 */
export function compileLevel(level: LevelInput, settings: ResolvedServerSettings): StoreHooks {
  const hooks = empty()
  const pending = new Map<RequestHookName, ResolvedMiddleware[]>()

  const flush = (point: RequestHookName): void => {
    const list = pending.get(point)
    if (list === undefined) {
      return
    }

    const chain = compileChain<Context>(list, point)
    pending.delete(point)
    if (chain !== undefined) {
      // A chain at a later point ignores the payload or the error, and keeps the payload.
      ;(hooks[point] as unknown[]).push(
        point === 'onSend' || point === 'onError' ? (ctx: Context) => chain(ctx) : chain,
      )
    }
  }

  for (const step of level.steps) {
    if (step instanceof HookBatch) {
      for (const point of REQUEST_HOOK_NAMES) {
        const fns = step.request[point] as readonly ((...args: never[]) => unknown)[]
        if (fns.length > 0) {
          flush(point)
          push(hooks, point, fns)
        }
      }
      continue
    }

    const point = step.hook ?? 'onRequest'
    assertHookName(point, REQUEST_HOOK_NAMES, `for a middleware on the ${settings.application}`)

    let list = pending.get(point)
    if (list === undefined) {
      list = []
      pending.set(point, list)
    }
    list.push(step)
  }

  for (const point of REQUEST_HOOK_NAMES) {
    flush(point)
  }

  return hooks
}

/**
 * A route's hooks in the program's fixed order: the server's root level, each scope outermost first, the group's own
 * `onRequest` and the guards, the route's compiled hooks, then what `onRoute` added, then what it added at position
 * `'last'`. What it added at `'first'` runs ahead of all of them on `onSend`, after the root's `leading` framework
 * entries.
 */
export function composeRouteHooks(input: {
  readonly root: StoreHooks
  readonly scopes: readonly StoreHooks[]
  readonly group: IRouteGroup<Context>
  readonly guards: readonly CompiledGuard<Guard>[] | undefined
  readonly target: GuardTarget
  readonly compiled: CompiledHooks<Context> | undefined
  readonly added: AuthoredHooks
  readonly first: AuthoredHooks
  readonly last: AuthoredHooks
  /** How many entries at the head of the root's `onSend` are the framework's own, which `first` runs after. */
  readonly leading: number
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

  const guards = input.guards
  if (guards !== undefined && guards.length > 0) {
    const target = input.target

    hooks.onRequest.push(
      callbackEntry<Context>((ctx, done) =>
        // A guard that settles after the route timeout expired the request hands on to no other: the stages after
        // this one stop on the expiry too.
        runGuards(
          guards,
          { kind: 'http', context: ctx as unknown as GuardContext, target },
          httpGuardDenial,
          done,
          () => !ctx.expired,
        ),
      ),
    )
  }

  const compiled = input.compiled
  if (compiled !== undefined) {
    for (const point of REQUEST_HOOK_NAMES) {
      // The engine's context is also the request the route is compiled against.
      for (const entry of compiled[point] as readonly ((req: Context, ctx: IContext, arg: unknown) => unknown)[]) {
        ;(hooks[point] as unknown[]).push((ctx: Context, arg: unknown) => entry(ctx, asIContext(ctx), arg))
      }
    }
  }

  for (const point of REQUEST_HOOK_NAMES) {
    push(hooks, point, (added[point] ?? []) as readonly ((...args: never[]) => unknown)[])
    push(hooks, point, (last[point] ?? []) as readonly ((...args: never[]) => unknown)[])
  }

  // The root's entries come first in `onSend`: its framework entries stay ahead of what was placed first.
  const placedFirst = first.onSend ?? []
  if (placedFirst.length > 0) {
    ;(hooks.onSend as unknown[]).splice(input.leading, 0, ...placedFirst)
  }

  return hooks
}

function ownsNoHooks(input: Parameters<typeof composeRouteHooks>[0]): boolean {
  const { added, first, last } = input
  return (
    input.scopes.length === 0 &&
    input.group.onRequest === undefined &&
    !input.guards?.length &&
    input.compiled === undefined &&
    REQUEST_HOOK_NAMES.every(point => !added[point]?.length && !first[point]?.length && !last[point]?.length)
  )
}

type Mutable = { [K in keyof StoreHooks]: StoreHooks[K] extends readonly (infer E)[] ? E[] : never }

function empty(): Mutable {
  return {
    onRequest: [],
    onBeforeHandler: [],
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

// Handed to code typed on `IContext`.
function asIContext(ctx: Context): IContext {
  return ctx as unknown as IContext
}
