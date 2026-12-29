import { runGuards, type CompiledGuard } from '@caffeinejs/application/framework'

import { httpGuardDenial, type Guard, type GuardTarget } from '../guards/guard.js'
import type { HookBatch } from '../lifecycle/batch.js'
import {
  adopt,
  callbackEntry,
  inside,
  isThenable,
  REQUEST_HOOK_NAMES,
  type ErrorEntry,
  type HookEntry,
  type RequestEntry,
  type RequestHookName,
  type SendEntry,
  type ValueEntry,
} from '../lifecycle/lifecycle.js'
import type { AuthoredHooks, HookRun, RouteDefinition } from '../lifecycle/route_definition.js'
import type { VarsEntry } from '../routing/programmatic/vars.js'
import type { IRouteGroup } from '../routing/route.js'
import type { Context } from './context.js'

/** One flat array per request point: what a route runs. */
export interface StoreHooks {
  readonly onRequest: readonly RequestEntry<Context>[]
  readonly onBeforeValidation: readonly ValueEntry<Context>[]
  readonly onBeforeHandler: readonly HookEntry<Context>[]
  readonly onBeforeSerialization: readonly ValueEntry<Context>[]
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
      push(hooks, point, batch.request[point])
    }
  }

  return hooks
}

/**
 * A route's hooks in the program's fixed order: the server's root level, each scope outermost first, the group's own
 * `onRequest`, the group's hooks, its controller's hook methods, the route's own, then what `onRoute` added, then what it
 * added at position `'last'`. What fills `ctx.vars`, then the guards, sit at `onBeforeValidation`, between the scopes and
 * the group's hooks. What `onRoute` added at `'first'` runs ahead of every other `onSend` entry. `trace` wraps each hook
 * and guard where it stands.
 */
export function composeRouteHooks(input: {
  readonly root: StoreHooks
  readonly scopes: readonly StoreHooks[]
  readonly group: IRouteGroup<Context>
  readonly vars: readonly VarsEntry[] | undefined
  readonly guards: readonly CompiledGuard<Guard>[] | undefined
  readonly target: GuardTarget
  /** The route's own hooks. */
  readonly own: AuthoredHooks | undefined
  readonly added: AuthoredHooks
  readonly first: AuthoredHooks
  readonly last: AuthoredHooks
  readonly trace?: RouteDefinition['trace']
}): StoreHooks {
  const { group, own, added, first, last, trace } = input

  // Nothing of the route's own: it runs the server's hooks, shared rather than copied.
  if (ownsNoHooks(input)) {
    return input.root
  }

  const hooks = empty()

  push(hooks, 'onSend', first.onSend, trace)

  for (const level of [input.root, ...input.scopes]) {
    for (const point of REQUEST_HOOK_NAMES) {
      push(hooks, point, level[point], trace)
    }
  }

  const groupHook = group.onRequest
  if (groupHook !== undefined) {
    hooks.onRequest.push(callbackEntry<Context>((ctx, done) => groupHook(ctx, ctx, done)))
  }

  hooks.onBeforeValidation.push(...(input.vars ?? []))

  const guards = input.guards
  if (guards !== undefined && guards.length > 0) {
    const target = input.target
    const chain = guards.map(guard => boundGuard(guard, target, trace))

    hooks.onBeforeValidation.push(
      callbackEntry<Context>((ctx, done) =>
        // A guard that settles after the route timeout expired the request hands on to no other: the stages after
        // this one stop on the expiry too.
        runGuards(chain, { kind: 'http', context: ctx, target }, httpGuardDenial, done, () => !ctx.expired),
      ),
    )
  }

  for (const point of REQUEST_HOOK_NAMES) {
    push(hooks, point, group.hooks?.[point], trace)
    // A request answered, or failed, before the group's `onRequest` reached no controller: its methods do not run.
    const methods = traced(point, group.methodHooks?.[point], trace)
    push(
      hooks,
      point,
      methods.map(run => (ctx: Context, arg: unknown) => (ctx.routeTarget === null ? undefined : run(ctx, arg))),
    )
    push(hooks, point, own?.[point], trace)
    push(hooks, point, added[point], trace)
    push(hooks, point, last[point], trace)
  }

  return hooks
}

// `guard`, called inside the request, and in `trace` when there is one: the chain, which knows no request, goes on after an
// asynchronous one outside of it. Resolved as it runs, as the chain does: a guard of the request's scope has no instance
// before.
function boundGuard(
  guard: CompiledGuard<Guard>,
  target: GuardTarget,
  trace: RouteDefinition['trace'],
): CompiledGuard<Guard> {
  const call: HookRun = ctx =>
    (guard.kind === 'instance' ? guard.instance : guard.provider.get()).guard({ kind: 'http', context: ctx, target })
  const run = trace === undefined ? call : trace('guard', guard.name || ANONYMOUS, call)
  return {
    kind: 'instance',
    name: guard.name,
    instance: {
      guard: input =>
        inside(input.context, () => {
          const result = run(input.context, undefined) as ReturnType<Guard['guard']>
          return isThenable(result) ? adopt(result) : result
        }),
    },
  }
}

const ANONYMOUS = 'anonymous'

function ownsNoHooks(input: Parameters<typeof composeRouteHooks>[0]): boolean {
  const { added, first, last } = input
  return (
    input.trace === undefined &&
    input.scopes.every(level => REQUEST_HOOK_NAMES.every(point => level[point].length === 0)) &&
    input.group.onRequest === undefined &&
    !input.vars?.length &&
    !input.guards?.length &&
    input.group.hooks === undefined &&
    input.own === undefined &&
    REQUEST_HOOK_NAMES.every(point => !added[point]?.length && !first[point]?.length && !last[point]?.length)
  )
}

type Mutable = { [K in keyof StoreHooks]: StoreHooks[K] extends readonly (infer E)[] ? E[] : never }

function empty(): Mutable {
  return {
    onRequest: [],
    onBeforeValidation: [],
    onBeforeHandler: [],
    onBeforeSerialization: [],
    onSend: [],
    onResponse: [],
    onError: [],
    onRequestAborted: [],
    onRequestEnd: [],
  }
}

type Written = readonly ((...args: never[]) => unknown)[]

// Hooks written against `IContext`, called with the engine's context.
function push(hooks: Mutable, point: RequestHookName, fns?: Written, trace?: RouteDefinition['trace']): void {
  ;(hooks[point] as unknown[]).push(...traced(point, fns, trace))
}

function traced(point: RequestHookName, fns: Written = [], trace?: RouteDefinition['trace']): readonly HookRun[] {
  const runs = fns as readonly HookRun[]
  return trace === undefined ? runs : runs.map(run => trace(point, run.name || ANONYMOUS, run))
}
