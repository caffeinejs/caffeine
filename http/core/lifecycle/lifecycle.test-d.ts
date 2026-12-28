import { AsyncLocalStorage } from 'node:async_hooks'

import { KiB } from '@caffeinejs/std/bytes'
import { expectTypeOf } from 'vitest'

import type { IContext } from '../../context.js'
import type { HTTPSetupContext, RouteScopeServer } from '../../plugin.js'
import type { AnyRouter } from '../routing/programmatic/programmatic.js'
import type { ContextPlatform } from '../server/platform.js'
import type {
  HookFn,
  HookName,
  RequestHookMethods,
  RequestHookName,
  RequestWrapper,
  SendPayload,
  ServerHookMethods,
  ServerHooks,
} from './lifecycle.js'
import type { RouteDefinition } from './route_definition.js'

/** What each hook point's function is handed, and that a request hook's context is the engine's. */
expectTypeOf<Parameters<HookFn<'onSend'>>[1]>().toEqualTypeOf<SendPayload>()
expectTypeOf<Parameters<HookFn<'onBeforeValidation'>>[1]>().toEqualTypeOf<unknown>()
expectTypeOf<Parameters<HookFn<'onBeforeSerialization'>>[1]>().toEqualTypeOf<unknown>()
expectTypeOf<Parameters<HookFn<'onError'>>[1]>().toEqualTypeOf<Error>()
expectTypeOf<Parameters<HookFn<'onRoute'>>>().toEqualTypeOf<
  [RouteDefinition, Omit<HTTPSetupContext<unknown>, 'server'> & { readonly server: RouteScopeServer }]
>()
expectTypeOf<Parameters<HookFn<'onReady'>>>().toEqualTypeOf<[HTTPSetupContext<unknown>]>()
expectTypeOf<Parameters<HookFn<'onListen'>>>().toEqualTypeOf<[HTTPSetupContext<unknown>]>()
expectTypeOf<Parameters<HookFn<'onBeforeClose'>>>().toEqualTypeOf<[HTTPSetupContext<unknown>]>()

/** `wrap` carries the application's configuration type on its context as on its kit, and returns what the request runs in. */
interface AppConfig {
  app: { name: string }
}
expectTypeOf<Parameters<HookFn<'wrap', AppConfig>>>().toEqualTypeOf<
  [IContext<Record<never, never>, AppConfig>, HTTPSetupContext<AppConfig>]
>()
expectTypeOf<ReturnType<HookFn<'wrap'>>>().toEqualTypeOf<RequestWrapper>()

expectTypeOf<Parameters<HookFn<'onRequest'>>[0]['platform']>().toEqualTypeOf<ContextPlatform>()

/** An `onRequest` hook may return what the rest of the request runs in, which returns what `next` did. */
const storage = new AsyncLocalStorage<number>()
export const wraps: HookFn<'onRequest'> = () => next => storage.run(1, next)
export const wrapsLater: HookFn<'onRequest'> = async () => next => storage.run(1, next)
// @ts-expect-error -- it never calls next
export const forgets: HookFn<'onRequest'> = () => () => undefined
// @ts-expect-error -- it returns a promise of what next returned
export const wrapsAsync: HookFn<'onRequest'> = () => async next => next()
// @ts-expect-error -- no later point takes one
export const elsewhere: HookFn<'onBeforeHandler'> = () => next => next()

/** A `wrap` hook always returns one, at once. */
export const wrapsAll: HookFn<'wrap'> = () => next => storage.run(1, next)
// @ts-expect-error -- it returns nothing to run the request in
export const wrapsNothing: HookFn<'wrap'> = () => undefined
// @ts-expect-error -- it returns a promise
export const wrapsAllLater: HookFn<'wrap'> = async () => next => next()
// @ts-expect-error -- what it returned never calls next
export const wrapForgets: HookFn<'wrap'> = () => () => undefined
// @ts-expect-error -- what it returned returns a promise of what next returned
export const wrapsAllAsync: HookFn<'wrap'> = () => async next => next()

// @ts-expect-error -- preValidation is not a hook point
type _NotAHook = HookFn<'preValidation'>

/** Every point has a method of its own name, and every point but `wrap` starts with "on". */
expectTypeOf<keyof RequestHookMethods>().toEqualTypeOf<RequestHookName>()
expectTypeOf<keyof ServerHookMethods>().toEqualTypeOf<keyof ServerHooks>()
expectTypeOf<HookName>().toExtend<`on${string}` | 'wrap'>()

/** An `onRoute` hook writes the route's options and adds its hooks, and reads what the route compiled. */
declare const definition: RouteDefinition
definition.options.cors = false
definition.onRequest(() => undefined)
// @ts-expect-error -- the compiled authorization is read, never written
definition.authorization.authorizer = undefined

/** An `onRoute` hook writes the fields the server reads afterwards, and none that it settled before. */
definition.bodyLimit = 1 * KiB
// @ts-expect-error -- the compiled guards are read, never written
definition.guards = []

/** An `onRoute` hook is synchronous, and may end on a route call that returns the route. */
// @ts-expect-error -- an async hook returns a promise nothing waits on
export const asyncHook: HookFn<'onRoute'> = async () => undefined
export const chained: HookFn<'onRoute'> = route => route.onSend(() => undefined)

/** An `onRoute` hook's server is its route's scope: it mounts routers, and nothing else of a plugin's server. */
declare const kit: Parameters<HookFn<'onRoute'>>[1]
declare const router: AnyRouter
expectTypeOf(kit.server.mount(router)).not.toHaveProperty('use')
expectTypeOf(kit.server).not.toHaveProperty('use')
expectTypeOf(kit.server).not.toHaveProperty('onRequest')
