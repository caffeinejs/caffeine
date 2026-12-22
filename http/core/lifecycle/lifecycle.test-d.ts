import { expectTypeOf } from 'vitest'

import type { IContext } from '../../context.js'
import type { HTTPSetupContext } from '../../plugin.js'
import type { ContextPlatform } from '../server/platform.js'
import type {
  HookFn,
  HookName,
  RequestHookMethods,
  RequestHookName,
  SendPayload,
  ServerHookMethods,
  ServerHooks,
} from './lifecycle.js'
import type { RouteDefinition } from './route_definition.js'

/** What each hook point's function is handed, and that a request hook's context is the engine's. */
expectTypeOf<Parameters<HookFn<'onSend'>>[1]>().toEqualTypeOf<SendPayload>()
expectTypeOf<Parameters<HookFn<'onBeforeValidation'>>[1]>().toEqualTypeOf<unknown>()
expectTypeOf<Parameters<HookFn<'onAfterHandler'>>[1]>().toEqualTypeOf<unknown>()
expectTypeOf<Parameters<HookFn<'onError'>>[1]>().toEqualTypeOf<Error>()
expectTypeOf<Parameters<HookFn<'onRoute'>>>().toEqualTypeOf<[RouteDefinition, HTTPSetupContext<unknown>]>()
expectTypeOf<Parameters<HookFn<'onReady'>>>().toEqualTypeOf<[HTTPSetupContext<unknown>]>()
expectTypeOf<Parameters<HookFn<'onListen'>>>().toEqualTypeOf<[HTTPSetupContext<unknown>]>()
expectTypeOf<Parameters<HookFn<'onBeforeClose'>>>().toEqualTypeOf<[HTTPSetupContext<unknown>]>()

/** `onContext` carries the application's configuration type on its context as on its kit, and returns nothing. */
interface AppConfig {
  app: { name: string }
}
expectTypeOf<Parameters<HookFn<'onContext', AppConfig>>>().toEqualTypeOf<
  [IContext<Record<never, never>, AppConfig>, HTTPSetupContext<AppConfig>]
>()
expectTypeOf<ReturnType<HookFn<'onContext'>>>().toEqualTypeOf<void>()

expectTypeOf<Parameters<HookFn<'onRequest'>>[0]['platform']>().toEqualTypeOf<ContextPlatform>()

// @ts-expect-error -- preValidation is not a hook point
type _NotAHook = HookFn<'preValidation'>

/** Every point has a method of its own name, and every point starts with "on". */
expectTypeOf<keyof RequestHookMethods>().toEqualTypeOf<RequestHookName>()
expectTypeOf<keyof ServerHookMethods>().toEqualTypeOf<keyof ServerHooks>()
expectTypeOf<HookName>().toExtend<`on${string}`>()

/** An `onRoute` hook writes the route's options and adds its hooks, and reads what the route compiled. */
declare const definition: RouteDefinition
definition.options.cors = false
definition.onRequest(() => undefined)
// @ts-expect-error -- the compiled authorization is read, never written
definition.authorization.authorizer = undefined
